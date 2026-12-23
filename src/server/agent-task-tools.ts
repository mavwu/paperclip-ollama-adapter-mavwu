import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import type { ServiceClients } from "./http.js";
import { collectDiagnosticSecrets, redactKnownSecrets, sanitizeDiagnosticText } from "./diagnostics.js";
import { executionError } from "./lifecycle.js";

type JsonObject = Record<string, unknown>;
export type ToolDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};
const makeDefinition = (name: string, description: string): ToolDefinition => ({
  type: "function", function: { name, description, parameters: { type: "object", properties: {}, additionalProperties: false } },
});
const MAX_ITEMS = 40;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function own(value: unknown, key: string): unknown {
  try { return value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined; }
  catch { return undefined; }
}
function uuid(value: unknown, secrets: readonly string[]): string | null {
  return typeof value === "string" && UUID.test(value) && redactKnownSecrets(value, secrets) === value ? value : null;
}
function safeText(value: unknown, secrets: readonly string[]): string | null {
  return typeof value === "string" && value.trim() ? sanitizeDiagnosticText(value, secrets) : null;
}
function projectAgent(value: unknown, secrets: readonly string[]) {
  const id = uuid(own(value, "id"), secrets);
  if (!id) return null;
  return { id, name: safeText(own(value, "name"), secrets), role: safeText(own(value, "role"), secrets), title: safeText(own(value, "title"), secrets), status: safeText(own(value, "status"), secrets), reportsTo: uuid(own(value, "reportsTo"), secrets) };
}
function projectIssue(value: unknown, secrets: readonly string[], details = false) {
  const id = uuid(own(value, "id"), secrets);
  if (!id) return null;
  return {
    id, identifier: safeText(own(value, "identifier"), secrets), title: safeText(own(value, "title"), secrets), status: safeText(own(value, "status"), secrets),
    priority: safeText(own(value, "priority"), secrets), parentId: uuid(own(value, "parentId"), secrets),
    ...(details ? { description: safeText(own(value, "description"), secrets), workMode: safeText(own(value, "workMode"), secrets), assigneeAgentId: uuid(own(value, "assigneeAgentId"), secrets) } : {}),
    ...(typeof own(value, "dependencyReady") === "boolean" ? { dependencyReady: own(value, "dependencyReady") } : {}),
    ...(typeof own(value, "unresolvedBlockerCount") === "number" && Number.isSafeInteger(own(value, "unresolvedBlockerCount")) ? { unresolvedBlockerCount: own(value, "unresolvedBlockerCount") } : {}),
  };
}
function validateEmpty(args: JsonObject) {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0) throw new Error("Invalid tool arguments; this tool accepts no arguments.");
}

// Model input cannot choose company, agent, run, task, credentials, or URL.
// Server reads are the authorization boundary; caller context is an identity
// claim to verify rather than proof, even for an internal adapter.
export function createTaskTools(ctx: AdapterExecutionContext, clients: ServiceClients) {
  const definitions = [
    makeDefinition("get_agent_identity", "Read your authenticated Paperclip agent identity. Takes no arguments."),
    makeDefinition("get_task_context", "Read the task currently bound to your active run. Takes no arguments. This does not acquire checkout or mutate work."),
    makeDefinition("list_my_tasks", "Read a bounded summary of your own assigned Paperclip tasks. Takes no arguments. Does not checkout or mutate work."),
    makeDefinition("list_agents", "Read a bounded summary of agents visible in your own company. Takes no arguments. Does not hire or assign agents."),
  ];
  const secrets = collectDiagnosticSecrets(process.env, ctx.config, { authToken: ctx.authToken });
  const agent = uuid(own(ctx.agent, "id"), secrets), company = uuid(own(ctx.agent, "companyId"), secrets), runId = uuid(ctx.runId, secrets);
  const taskValue = own(own(ctx.context, "paperclipIssue"), "id");
  const contextValue = own(ctx.context, "issueId");
  const currentIssueId = uuid(taskValue ?? contextValue, secrets);
  const conflictingIssue = taskValue != null && contextValue != null && taskValue !== contextValue;
  async function verifyIdentity() {
    if (!ctx.authToken || !agent || !company || !runId) throw new Error("Paperclip run identity is unavailable.");
    const self = (await clients.getSelf()).data;
    if (own(self, "id") !== agent || own(self, "companyId") !== company || own(self, "keyScope") != null || own(self, "trustPreset") === "low_trust_review" || !["idle", "active", "running"].includes(String(own(self, "status")))) throw new Error("Paperclip authenticated identity is not eligible for this tool.");
    const run = (await clients.getRun(runId)).data;
    if (own(run, "id") !== runId || own(run, "companyId") !== company || own(run, "agentId") !== agent || own(run, "status") !== "running") throw new Error("Paperclip active run identity did not match.");
    return { self, run };
  }
  return { definitions, async invoke(name: string, args: JsonObject): Promise<unknown> {
    validateEmpty(args);
    if (!definitions.some(def => def.function.name === name)) throw new Error("Unknown Paperclip task tool.");
    try {
      const { self, run } = await verifyIdentity();
      if (name === "get_agent_identity") return { agent: projectAgent(self, secrets), companyId: company, readOnly: true };
      if (name === "get_task_context") {
        if (!currentIssueId || conflictingIssue || own(run, "scopeKind") !== "issue" || own(run, "issueId") !== currentIssueId) throw new Error("No verified current task for this Paperclip run.");
        const issue = (await clients.getIssue(currentIssueId)).data;
        if (own(issue, "id") !== currentIssueId || own(issue, "companyId") !== company) throw new Error("Paperclip task identity did not match.");
        return { task: projectIssue(issue, secrets, true), readOnly: true };
      }
      if (name === "list_my_tasks") {
        const data = (await clients.getInboxLite()).data;
        if (!Array.isArray(data)) throw new Error("Unexpected Paperclip inbox response.");
        return { tasks: data.slice(0, MAX_ITEMS).map(x => projectIssue(x,secrets)).filter(Boolean), truncated: data.length > MAX_ITEMS, readOnly: true };
      }
      const data = (await clients.listAgents(company!)).data;
      if (!Array.isArray(data)) throw new Error("Unexpected Paperclip agent response.");
      return { agents: data.slice(0, MAX_ITEMS).filter(x => own(x,"companyId") === company).map(x => projectAgent(x, secrets)).filter(Boolean), truncated: data.length > MAX_ITEMS, readOnly: true };
    } catch (error) {
      if (executionError(error)) throw error;
      // Do not expose raw service errors or their provider-controlled content.
      throw new Error("Paperclip read-only tool failed. Check run identity, current task scope, or server permissions.");
    }
  }};
}
