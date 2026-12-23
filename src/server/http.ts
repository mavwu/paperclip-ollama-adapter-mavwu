import axios from "axios";
import { performance } from "node:perf_hooks";
import type { RequestObserver } from "./runtime-metrics.js";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { AxiosResponse } from "axios";
import { ConfigurationError, validateBearerCredential, validateEndpoint } from "./config.js";
import type { OllamaConfig } from "./config.js";
import { ExecutionControl, executionError, requestControl } from "./lifecycle.js";
import type { ExecutionError } from "./lifecycle.js";
import { errorHttpStatus } from "./diagnostics.js";

type ServiceResponse = AxiosResponse & { interruption?: ExecutionError };

class HttpResponseError extends Error {
  readonly response: { status: number; data: unknown };
  constructor(status: number, data: unknown) {
    super(`Request failed with status code ${status}`);
    this.response = { status, data };
  }
}

function own(value: unknown, key: string): unknown {
  try { return value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined; } catch { return undefined; }
}

export class WriteRequestError extends Error {
  readonly response?: { status: number; data: unknown };
  readonly persistence: "not_attempted" | "rejected" | "unknown";
  constructor(error: unknown, readonly attempted: boolean, readonly interruption?: ExecutionError) {
    const message = own(error, "message");
    super(interruption?.message ?? (typeof message === "string" ? message : "Paperclip write failed; inspect state before retrying."));
    const status = errorHttpStatus(error);
    if (status !== undefined) this.response = { status, data: own(own(error, "response"), "data") };
    // A timeout, 5xx or redirect is not evidence that the origin did not commit.
    this.persistence = !attempted ? "not_attempted" : status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 499 ? "rejected" : "unknown";
  }
}

function parseData(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try { return JSON.parse(data); } catch { return data; }
}

// Each instance owns its origin and credential. Callers cannot supply arbitrary
// URLs, headers, auth, proxies, or transport options through a task/model body.
function service(base: string, token: string | undefined, timeout: number, timeoutCode: "MODEL_REQUEST_TIMEOUT" | "PAPERCLIP_REQUEST_TIMEOUT", control?: ExecutionControl, runId?: string, observer?: RequestObserver) {
  // Construct from explicit defaults instead of inheriting ambient Axios auth,
  // headers, params, interceptors or proxy configuration. Keep the mock transport
  // seam used by deterministic tests; production always uses Node's HTTP adapter.
  const transport = axios.getAdapter(typeof axios.defaults.adapter === "function" ? axios.defaults.adapter : "http");
  const client = new axios.Axios({
    adapter: transport,
    headers: {},
    proxy: false,
    // Node's global HTTP agent may itself honor --use-env-proxy, independently
    // of Axios's proxy option. Both protocols need private direct agents.
    httpAgent: new HttpAgent(),
    httpsAgent: new HttpsAgent({ rejectUnauthorized: true }),
    maxRedirects: 0,
    validateStatus: () => true,
    transformRequest: [data => data === undefined ? undefined : JSON.stringify(data)],
    transformResponse: [parseData],
  });
  return async (method: "GET" | "POST" | "PUT" | "PATCH", route: string, body?: unknown, write = false): Promise<ServiceResponse> => {
    const url = `${base}${route}`;
    // Fixed adapter-owned routes must never resolve outside the configured origin.
    if (!route.startsWith("/") || route.startsWith("//") || new URL(url).origin !== new URL(base).origin) throw new ConfigurationError("request destination");
    const request = requestControl(timeout, timeoutCode, control);
    let attempted = false;
    let received: AxiosResponse | undefined;
    let observedError: unknown;
    let succeeded = false;
    const startedAt = performance.now();
    const checked = (response: AxiosResponse) => {
      if (response.status >= 300 && response.status < 400) throw new HttpResponseError(response.status, { message: "Redirects are disabled for authenticated service requests." });
      if (response.status < 200 || response.status >= 300) throw new HttpResponseError(response.status, response.data);
      return response;
    };
    const observedWrite = (response: AxiosResponse): ServiceResponse => {
      const accepted = checked(response);
      const interruption = executionError(request.failure(undefined));
      return interruption ? { ...accepted, interruption } : accepted;
    };
    try {
      control?.dispatch();
      request.check();
      attempted = true;
      const response = await client.request({
        method, url, data: body, ...(method === "GET" && (route === "/models" || route === "/api/ps") ? { maxContentLength: 1024 * 1024 } : {}), timeout: request.timeoutMs, signal: request.signal,
        // Capture observed write responses before Axios checks cancellation again.
        // A later stop must not erase an already received authoritative receipt.
        adapter: async config => { const response = await transport(config); received = response; return response; },
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(runId ? { "X-Paperclip-Run-Id": runId } : {}) },
      });
      if (write) { const result = observedWrite(response); succeeded = true; return result; }
      request.check();
      const result = checked(response); succeeded = true; return result;
    } catch (error) {
      if (write && received) {
        try { const result = observedWrite({ ...received, data: parseData(received.data) }); succeeded = true; return result; } catch (writeError) { error = writeError; }
      }
      const failure = request.failure(error);
      observedError = failure;
      if (write) throw new WriteRequestError(error, attempted, executionError(failure));
      throw failure;
    } finally {
      request.dispose();
      if (attempted && observer) {
        try { observer({service: timeoutCode === "MODEL_REQUEST_TIMEOUT" ? "model" : "paperclip", elapsedMs: performance.now()-startedAt, success:succeeded, data: succeeded ? parseData(received?.data) : undefined, error: observedError}); } catch { /* Observability cannot alter an execution or write receipt. */ }
      }
    }
  };
}

export function createServiceClients(config: OllamaConfig, authToken?: string, probeTimeout?: number, control?: ExecutionControl, runId?: string, observer?: RequestObserver) {
  // Validate both destinations and credentials before constructing any request.
  const modelBase = validateEndpoint(config.baseUrl, "BASE_URL");
  const paperclipBase = validateEndpoint(config.paperclipBaseUrl, "PAPERCLIP_BASE_URL");
  const modelKey = validateBearerCredential(config.apiKey, "API_KEY");
  const runToken = validateBearerCredential(authToken, "run authentication");
  const model = service(modelBase, modelKey, Math.min(config.modelRequestTimeoutMs, probeTimeout ?? config.modelRequestTimeoutMs), "MODEL_REQUEST_TIMEOUT", control, undefined, observer);
  const paperclip = service(paperclipBase, runToken, config.paperclipRequestTimeoutMs, "PAPERCLIP_REQUEST_TIMEOUT", control, validateBearerCredential(runId, "run identity"), observer);
  function requireRunToken() {
    if (!runToken) throw new Error("missing_auth_token");
  }
  return {
    complete(body: unknown) { return model("POST", "/chat/completions", body); },
    listModels() { return model("GET", "/models"); },
    listAgents(companyId: string) { requireRunToken(); return paperclip("GET", `/api/companies/${encodeURIComponent(companyId)}/agents`); },
    createIssue(companyId: string, body: unknown) { requireRunToken(); return paperclip("POST", `/api/companies/${encodeURIComponent(companyId)}/issues`, body, true); },
    requestHire(companyId: string, body: unknown) { requireRunToken(); return paperclip("POST", `/api/companies/${encodeURIComponent(companyId)}/agent-hires`, body, true); },
    getIssue(issueId: string) { requireRunToken(); return paperclip("GET", `/api/issues/${encodeURIComponent(issueId)}`); },
    patchIssue(issueId: string, body: unknown) { requireRunToken(); return paperclip("PATCH", `/api/issues/${encodeURIComponent(issueId)}`, body, true); },
    getSelf() { requireRunToken(); return paperclip("GET", "/api/agents/me"); },
    getInboxLite() { requireRunToken(); return paperclip("GET", "/api/agents/me/inbox-lite"); },
    getRun(runId: string) { requireRunToken(); return paperclip("GET", `/api/heartbeat-runs/${encodeURIComponent(runId)}`); },
    getDocument(issueId: string, key: string) { requireRunToken(); return paperclip("GET", `/api/issues/${encodeURIComponent(issueId)}/documents/${encodeURIComponent(key)}`); },
    createDocument(issueId: string, key: string, body: string) {
      requireRunToken();
      return paperclip("PUT", `/api/issues/${encodeURIComponent(issueId)}/documents/${encodeURIComponent(key)}`, {
        format: "markdown", title: "Ollama delegation safety record", body, baseRevisionId: null,
      }, true);
    },
  };
}

export type ServiceClients = ReturnType<typeof createServiceClients>;

// Native memory inspection is restricted to canonical local Ollama endpoints.
// It never guesses a sibling URL on an arbitrary gateway or passes a Paperclip JWT.
export async function inspectLocalRunningModels(config: OllamaConfig, control: ExecutionControl) {
  const url = new URL(validateEndpoint(config.baseUrl, "BASE_URL"));
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (!loopback || url.pathname !== "/v1") return undefined;
  return service(url.origin, validateBearerCredential(config.apiKey,"API_KEY"), Math.min(3000, config.modelRequestTimeoutMs), "MODEL_REQUEST_TIMEOUT", control)("GET","/api/ps");
}
