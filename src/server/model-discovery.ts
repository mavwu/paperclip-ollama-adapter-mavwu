import "dotenv/config";
import type { AdapterEnvironmentCheck, AdapterModel } from "@paperclipai/adapter-utils";
import { models } from "../metadata.js";
import { readOllamaConfig, type OllamaConfig } from "./config.js";
import { collectDiagnosticSecrets, redactKnownSecrets, describeError } from "./diagnostics.js";
import { createServiceClients, inspectLocalRunningModels } from "./http.js";
import { ExecutionControl } from "./lifecycle.js";

const MAX_MODELS = 256;
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function safeModelId(value: unknown, secrets: readonly string[]): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value) &&
    !value.includes("://") && !/(?:^|\/)\.\.(?:\/|$)/.test(value) &&
    !/^(?:sk-|ghp_|github_pat_|npm_|eyJ)/.test(value) && redactKnownSecrets(value,secrets) === value;
}
export function parseModelCatalog(data: unknown, secrets: readonly string[]): AdapterModel[] {
  const rows = object(data).data;
  if (!Array.isArray(rows) || rows.length > 4096) throw new Error("Invalid or oversized model catalog.");
  const ids = new Set<string>();
  for (const row of rows) {
    const id = object(row).id;
    if (safeModelId(id,secrets)) ids.add(id);
    if (ids.size === MAX_MODELS) break;
  }
  if (rows.length && !ids.size) throw new Error("Model catalog contained no valid model identifiers.");
  return [...ids].sort((a,b)=>a.localeCompare(b)).map(id=>({id,label:id}));
}
export async function discoverConfiguredModels(config: OllamaConfig, control: ExecutionControl, secrets: readonly string[]) {
  const response = await createServiceClients(config,undefined,5000,control).listModels();
  return parseModelCatalog(response.data,secrets);
}

// Paperclip's listModels/refreshModels hooks have no agent or config argument.
// Use only trusted process defaults, not prior agent config or cross-company caches.
export async function listModels(): Promise<AdapterModel[]> {
  let control: ExecutionControl | undefined;
  try {
    const config = readOllamaConfig();
    control = new ExecutionControl({},Math.min(5000,config.executionTimeoutMs));
    return await discoverConfiguredModels(config,control,collectDiagnosticSecrets(process.env));
  } catch {
    // Suggestions must not be confused with an actual provider inventory.
    return models.map(model=>({...model,label:`${model.label} (unverified suggestion)`}));
  } finally { control?.dispose(); }
}

const n = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
export function readModelMemory(data: unknown, model: string) {
  const rows = object(data).models;
  if (!Array.isArray(rows) || rows.length > 4096) throw new Error("Invalid running-model response.");
  const names = new Set([model, ...(!model.includes(":") ? [model+":latest"] : [])]);
  const matches = rows.map(object).filter(row=>names.has(String(row.model??row.name??"")));
  if (matches.length !== 1) return undefined;
  const row = matches[0];
  const size = n(row.size), vram = n(row.size_vram), contextLength = n(row.context_length);
  if (size === undefined || vram === undefined || vram > size) return undefined;
  return {sizeBytes:size, vramBytes:vram, ...(contextLength===undefined?{}:{contextLength})};
}

export async function appendModelDiagnostics(config: OllamaConfig, control: ExecutionControl, secrets: readonly string[], checks: AdapterEnvironmentCheck[]) {
  // This runs only after an explicitly requested environment probe succeeds.
  // Optional inventory/resource reads never invalidate a successful model test.
  try {
    const catalog=await discoverConfiguredModels(config,control,secrets);
    const present = catalog.some(entry=>entry.id===config.model || (!config.model.includes(":")&&entry.id===config.model+":latest"));
    checks.push({code:"ollama_model_catalog",level:"info",message:`${catalog.length} model(s) returned by this endpoint. Configured model ${present?"listed":"not listed (probe nevertheless succeeded)"}.`,detail:catalog.slice(0,20).map(m=>m.id).join(", ")||"Empty catalog."});
  } catch (error) {
    checks.push({code:"ollama_model_catalog",level:"info",message:"Model inventory unavailable; the selected model probe result is unchanged.",detail:describeError(error,secrets)});
  }
  try {
    const response=await inspectLocalRunningModels(config,control);
    if (!response) return; // No speculative native API call to remote gateways.
    const memory=readModelMemory(response.data,config.model);
    checks.push({code:"ollama_model_memory",level:"info",message:memory?"Ollama reported loaded model size and GPU allocation.":"Configured model not observed in the running-model inventory.",...(memory?{detail:JSON.stringify(memory)}:{})});
  } catch (error) {
    checks.push({code:"ollama_model_memory",level:"info",message:"Loaded model memory information unavailable.",detail:describeError(error,secrets)});
  }
}
