import { performance } from "node:perf_hooks";
import { errorHttpStatus } from "./diagnostics.js";
import { executionError } from "./lifecycle.js";

type Service = "model" | "paperclip";
type Sample = { service: Service; elapsedMs: number; success: boolean; data?: unknown; error?: unknown };
export type RequestObserver = (sample: Sample) => void;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function family(error: unknown): string {
  const stop = executionError(error);
  if (stop) return stop.code;
  const status = errorHttpStatus(error);
  if (status !== undefined) return `HTTP_${status}`;
  const code = object(error).code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "DNS";
  if (code === "ECONNREFUSED") return "CONNECTION_REFUSED";
  if (code === "ECONNRESET") return "CONNECTION_RESET";
  if (code === "ETIMEDOUT" || code === "ECONNABORTED") return "TIMEOUT";
  return "REQUEST_FAILED";
}

export class RuntimeMetrics {
  private readonly start = performance.now();
  private readonly services = {
    model: { requests: 0, responses: 0, failures: 0, elapsedMs: 0, lastFailure: null as string | null },
    paperclip: { requests: 0, responses: 0, failures: 0, elapsedMs: 0, lastFailure: null as string | null },
  };
  private input = 0;
  private output = 0;
  private usageResponses = 0;
  readonly observe: RequestObserver = sample => {
    const stats = this.services[sample.service];
    stats.requests++;
    stats.elapsedMs += Math.max(0, sample.elapsedMs);
    if (!sample.success) { stats.failures++; stats.lastFailure = family(sample.error); return; }
    stats.responses++;
    if (sample.service !== "model") return;
    const usage = object(object(sample.data).usage);
    const input = count(usage.prompt_tokens ?? usage.input_tokens);
    const output = count(usage.completion_tokens ?? usage.output_tokens);
    if (input === null || output === null || !Number.isSafeInteger(this.input+input) || !Number.isSafeInteger(this.output+output)) return;
    this.input += input; this.output += output; this.usageResponses++;
  };
  snapshot(errorCode?: string | null) {
    const model = this.services.model;
    const usageComplete = this.usageResponses > 0 && this.usageResponses === model.responses && !model.failures;
    const serviceStats = (service: Service) => ({...this.services[service], elapsedMs: Math.round(this.services[service].elapsedMs)});
    return {
      schemaVersion: 1, durationMs: Math.round(performance.now() - this.start),
      model: serviceStats("model"), paperclip: serviceStats("paperclip"),
      reportedTokens: this.usageResponses ? {input: this.input, output: this.output, complete: usageComplete} : null,
      // End-to-end rate includes queueing, prompt processing, and network time.
      outputTokensPerModelSecond: usageComplete && model.elapsedMs > 0 ? Math.round(this.output / (model.elapsedMs / 1000) * 100) / 100 : null,
      adapterProcessRssBytes: process.memoryUsage.rss(),
      errorCode: errorCode ?? null,
    };
  }
}
