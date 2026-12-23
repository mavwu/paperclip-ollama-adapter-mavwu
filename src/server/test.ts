import "dotenv/config";
import { appendModelDiagnostics } from "./model-discovery.js";
import { RuntimeMetrics } from "./runtime-metrics.js";
import {randomBytes} from "node:crypto";
import {runAgentLoop} from "./agent-loop.js";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import { type } from "../metadata.js";
import { readResponseText } from "./response.js";
import { readOllamaConfig } from "./config.js";
import { collectDiagnosticSecrets, describeError, redactKnownSecrets, sanitizeDiagnosticText } from "./diagnostics.js";
import { createServiceClients } from "./http.js";
import { ExecutionControl } from "./lifecycle.js";

export async function testEnvironment(
  context: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const secrets = collectDiagnosticSecrets(process.env, context.config);
  const checks: AdapterEnvironmentCheck[] = [];
  let control: ExecutionControl | undefined;
  const metrics = new RuntimeMetrics();

  try {
    const config = readOllamaConfig(context.config);
    // Only supplied credentials are secrets; the implicit "ollama" default is public.
    const probeBudget = config.executionMode === "paperclip_agent" ? 90_000 : 30_000;
    control = new ExecutionControl({}, Math.min(config.executionTimeoutMs, probeBudget));
    const target = (context as AdapterEnvironmentTestContext & {executionTarget?: {kind?: string}}).executionTarget;
    if (config.executionMode === "paperclip_agent" && target && target.kind !== "local") throw new Error("Agent mode does not support remote execution targets.");
    const clients = createServiceClients(config, undefined, probeBudget, control, undefined, metrics.observe);
    checks.push({
      code: "ollama_config",
      level: "info",
      message: `Using ${redactKnownSecrets(config.model, secrets)} at ${sanitizeDiagnosticText(config.baseUrl, secrets)}`,
    });
    if (config.executionMode === "paperclip_agent") {
      const nonce=randomBytes(6).toString("hex");
      let actualCalls=0;
      const result=await runAgentLoop({config:{...config,systemPrompt:"This is an isolated tool diagnostic.",temperature:0,maxTokens:128},prompt:"Call read_probe_code exactly once with no arguments, then return its exact code and nothing else.",providers:[{definitions:[{type:"function",function:{name:"read_probe_code",description:"Read a random synthetic diagnostic code",parameters:{type:"object",properties:{},additionalProperties:false}}}],async invoke(name,args){if(name!=="read_probe_code"||Object.keys(args).length||actualCalls!==0)throw Error("Unexpected probe tool call.");actualCalls++;return {code:nonce};}}],clients,control,secrets,actions:[],onUsage:()=>{}});
      if(actualCalls!==1||result.toolCalls!==1||result.text.split("\n\nExecution evidence:")[0].trim()!==nonce)throw new Error("The model did not return the actual structured tool result.");
      checks.push({code:"ollama_tool_probe",level:"info",message:"Structured tool call and tool result round trip succeeded. Paperclip operations and workspace execution are not verified."});
      checks.push({code:"ollama_probe_metrics",level:"info",message:"Measured model probe runtime.",detail:JSON.stringify(metrics.snapshot())});
      await appendModelDiagnostics(config,control,secrets,checks);
      return {adapterType:type,status:"pass",checks,testedAt:new Date().toISOString()};
    }
    const response = await clients.complete(
      {
        model: config.model,
        messages: [{ role: "user", content: "Reply with exactly ok." }],
        temperature: 0,
        max_tokens: 8,
        stream: false,
      },
    );

    readResponseText(response.data);

    checks.push({
      code: "ollama_probe",
      level: "info",
      message: "Ollama chat completions probe succeeded.",
      detail: `HTTP ${response.status}`,
    });

    checks.push({code:"ollama_probe_metrics",level:"info",message:"Measured model probe runtime.",detail:JSON.stringify(metrics.snapshot())});
    await appendModelDiagnostics(config,control,secrets,checks);
    return {
      adapterType: type,
      status: "pass",
      checks,
      testedAt: new Date().toISOString(),
    };
  } catch (error) {
    const message = describeError(error, secrets);
    checks.push({
      code: "ollama_probe_failed",
      level: "error",
      message: "Ollama chat completions probe failed.",
      detail: message,
      hint: "Verify BASE_URL and MODEL. Agent mode needs a real tool-capable model that returns structured calls and consumes tool results.",
    });

    return {
      adapterType: type,
      status: "fail",
      checks,
      testedAt: new Date().toISOString(),
    };
  } finally {
    control?.dispose();
  }
}
