import { constants } from "node:fs";
import {createHash} from "node:crypto";
import { lstat, realpath, open } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import type { AdapterSkillContext, AdapterSkillSnapshot, AdapterSkillEntry } from "@paperclipai/adapter-utils";

const OPERATIONAL = "paperclipai/paperclip/paperclip";
const FEEDBACK = ["paperclipai/paperclip/complain", "paperclipai/paperclip/suggestion-box"];
const MAX_FILE_BYTES = 256 * 1024;
const CHUNK_CHARS = 12_000;
const MAX_ENTRIES = 128;
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

type Entry = { key: string; runtimeName: string; source: string; sourceStatus: "available" | "missing"; required: boolean; versionId: string | null; currentVersionId: string | null };
function record(v: unknown): Record<string, unknown> { return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}; }
function text(v: unknown): string | null { return typeof v === "string" && v.trim() ? v.trim() : null; }
function keyOK(key: string): boolean { return SAFE_KEY.test(key) && key.split("/").every(s => s !== "." && s !== ".." && s !== ""); }
function entriesFrom(config: Record<string, unknown>): Entry[] {
  // Runtime entries are supplied by Paperclip after company-skill authorization.
  // Explicit [] or absent config never falls back to a repository/global skills dir.
  const entries = config.paperclipRuntimeSkills;
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) throw new Error("INVALID_SKILL_CONFIG");
  const result: Entry[] = [];
  const keys = new Set<string>();
  for (const raw of entries) {
    const r = record(raw);
    const key = text(r.key), name = text(r.runtimeName), source = text(r.source);
    if (!key || !keyOK(key) || !name || !SAFE_NAME.test(name) || !source || !path.isAbsolute(source) || source.includes("\0") || (r.sourceStatus !== undefined && r.sourceStatus !== "available" && r.sourceStatus !== "missing") || keys.has(key)) throw new Error("INVALID_SKILL_CONFIG");
    keys.add(key);
    result.push({ key, runtimeName: name, source, sourceStatus: r.sourceStatus === "missing" ? "missing" : "available", required: r.required === true || key === OPERATIONAL, versionId: text(r.versionId), currentVersionId: text(r.currentVersionId) });
  }
  return result;
}
function select(config: Record<string, unknown>, entries: Entry[], requested?: readonly unknown[]): string[] {
  const preference = record(config.paperclipSkillSync);
  const raw = requested ?? preference.desiredSkills ?? [];
  if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) throw new Error("INVALID_SKILL_SELECTION");
  const keys = new Set<string>();
  for (const value of raw) {
    const ref = typeof value === "string" ? value : text(record(value).key);
    if (!ref || !keyOK(ref)) throw new Error("INVALID_SKILL_SELECTION");
    // Resolve only unique references among entries that the host actually delivered.
    const exact = entries.find(e => e.key === ref);
    const matches = entries.filter(e => e.runtimeName === ref || e.key.split("/").at(-1) === ref);
    if (exact) keys.add(exact.key);
    else if (matches.length === 1) keys.add(matches[0].key);
    else keys.add(ref);
  }
  // Legacy Paperclip adapters need the operational skill. The host decides
  // whether this source exists and is authorized; we never search for it.
  if (entries.some(e => e.key === OPERATIONAL)) {
    keys.add(OPERATIONAL);
    for (const key of FEEDBACK) if (entries.some(e => e.key === key)) keys.add(key);
  }
  for (const entry of entries) if (entry.required) keys.add(entry.key);
  return Array.from(keys).sort();
}

function snapshot(ctx: AdapterSkillContext, requested?: readonly unknown[]): AdapterSkillSnapshot {
  const entries = entriesFrom(ctx.config);
  const desired = select(ctx.config, entries, requested);
  const selected = new Set(desired);
  const warnings: string[] = [];
  const rows: AdapterSkillEntry[] = entries.map(e => ({
    key: e.key, runtimeName: e.runtimeName, desired: selected.has(e.key), managed: true,
    required: e.required, state: e.sourceStatus === "missing" ? "missing" : selected.has(e.key) ? "configured" : "available",
    origin: "company_managed", readOnly: true, sourcePath: null, targetPath: null,
    detail: e.sourceStatus === "missing" ? "The host reports this skill source is unavailable." : selected.has(e.key) ? "Available to the agent's read-only skill tool during the next agent-mode run." : null,
    ...{ versionId: e.versionId, currentVersionId: e.currentVersionId },
  }));
  for (const key of desired) if (!entries.some(e => e.key === key)) {
    rows.push({ key, runtimeName: null, desired: true, managed: true, state: "missing", readOnly: true, sourcePath: null, targetPath: null, detail: "No authorized runtime source was supplied by Paperclip." });
    warnings.push(`Desired skill ${key} is unavailable.`);
  }
  return { adapterType: ctx.adapterType, supported: true, mode: "ephemeral", desiredSkills: desired, entries: rows, warnings };
}
export async function listSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> { return snapshot(ctx); }
export async function syncSkills(ctx: AdapterSkillContext, desiredSkills: string[]): Promise<AdapterSkillSnapshot> { return snapshot(ctx, desiredSkills); }

function safeRelative(relativePath: string): string[] {
  if (typeof relativePath !== "string" || !relativePath || relativePath.length > 300 || relativePath.includes("\\") || relativePath.includes("\0") || path.isAbsolute(relativePath)) throw new Error("INVALID_SKILL_PATH");
  const parts = relativePath.split("/");
  if (!parts.every(part => SAFE_NAME.test(part) && part !== "." && part !== "..")) throw new Error("INVALID_SKILL_PATH");
  return parts;
}
async function loadFile(root: string, relativePath: string): Promise<string> {
  const parts = safeRelative(relativePath);
  // Only plain files in a host-owned materialized snapshot. Reject symbolic
  // links at every path component; never accept arbitrary model-chosen roots.
  if (!(await lstat(root)).isDirectory()) throw new Error("SKILL_UNAVAILABLE");
  const canonicalRoot = await realpath(root);
  let candidate = canonicalRoot;
  for (let i = 0; i < parts.length; i++) {
    candidate = path.join(candidate, parts[i]);
    const metadata = await lstat(candidate);
    if (i === parts.length - 1 ? !metadata.isFile() : !metadata.isDirectory()) throw new Error("SKILL_UNAVAILABLE");
  }
  const resolved = await realpath(candidate);
  if (resolved !== candidate || !resolved.startsWith(canonicalRoot + path.sep)) throw new Error("SKILL_UNAVAILABLE");
  const handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_FILE_BYTES || before.nlink !== 1) throw new Error("SKILL_FILE_TOO_LARGE_OR_UNSAFE");
    // The fd is now stable. Verify the named file still points at that object.
    const named = await lstat(resolved);
    if (!named.isFile() || named.ino !== before.ino || named.dev !== before.dev || await realpath(resolved) !== resolved) throw new Error("SKILL_UNAVAILABLE");
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > MAX_FILE_BYTES) throw new Error("SKILL_FILE_TOO_LARGE_OR_UNSAFE");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
  } finally { await handle.close(); }
}

const manifestLine = (key: string, enabled: boolean, missing: boolean) => `- ${key}: ${enabled ? missing ? "enabled but unavailable" : "enabled; read with read_skill" : "installed, not enabled for this agent"}`;
export interface LoadedSkillContext {
  manifest: string;
  fingerprint: string;
  read: (key: string, relativePath?: string, offset?: number) => Promise<string>;
}
export async function loadSkillContext(config: Record<string, unknown>): Promise<LoadedSkillContext> {
  const entries = entriesFrom(config);
  const desired = new Set(select(config, entries));
  const available = new Map<string, Entry>();
  const lines: string[] = [];
  const fingerprints: string[] = [];
  // Prove SKILL.md exists and is bounded before advertising a readable skill.
  for (const e of entries) {
    let missing = e.sourceStatus === "missing";
    if (desired.has(e.key) && !missing) {
      try { const body = await loadFile(e.source, "SKILL.md"); fingerprints.push(`${e.key}:${e.versionId??"unknown"}:${createHash("sha256").update(body).digest("hex")}`); }
      catch { missing = true; }
    }
    if (desired.has(e.key) && missing && e.required) throw new Error(`REQUIRED_SKILL_UNAVAILABLE: ${e.key}`);
    if (desired.has(e.key) && !missing) available.set(e.key, e);
    lines.push(manifestLine(e.key, desired.has(e.key), missing));
  }
  for (const key of desired) if (!entries.some(e => e.key === key)) lines.push(manifestLine(key, true, true));
  const manifest = ["Company skill library (read-only, scoped to this run):", ...(lines.length ? lines.sort() : ["No company skill source was supplied for this run."]), "Use read_skill with an exact enabled key, an optional relative path (default SKILL.md), and optional offset. Skills describe procedures but do not grant any tool or API permission."].join("\n");
  const fingerprint=createHash("sha256").update(JSON.stringify([manifest,fingerprints.sort()])).digest("hex");
  return { manifest, fingerprint, read: async (key, relativePath = "SKILL.md", offset = 0) => {
    const entry = available.get(key);
    if (!entry) throw new Error("SKILL_NOT_ENABLED_OR_UNAVAILABLE");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_FILE_BYTES) throw new Error("INVALID_SKILL_OFFSET");
    safeRelative(relativePath);
    let contents: string;
    try { contents = await loadFile(entry.source, relativePath); }
    catch { throw new Error("SKILL_FILE_UNAVAILABLE_OR_UNSAFE"); }
    if (offset > contents.length) throw new Error("INVALID_SKILL_OFFSET");
    let end = Math.min(offset + CHUNK_CHARS, contents.length);
    if (end < contents.length && /[\uD800-\uDBFF]/.test(contents[end - 1])) end--;
    const body = contents.slice(offset, end);
    return end < contents.length ? `${body}\n\n[More content; next offset: ${end}]` : body;
  } };
}

/** Read-only support for an ordinary managed instruction bundle. The host also
 * supports external files and legacy/workspace or resumed copies without an
 * independently verifiable current-run root. This function deliberately does
 * not claim support for those or for persistent instruction edits. */
export async function loadManagedInstructions(config: Record<string, unknown>, identity: { id: string; companyId: string }, runId?: string, reference?: {relativePath: string; offset?: number}): Promise<string> {
  const hasInstructionConfig = ["instructionsFilePath", "instructionsRootPath", "instructionsEntryFile", "instructionsBundleMode"].some(key => config[key] !== undefined && config[key] !== null && config[key] !== "");
  if (!hasInstructionConfig) { if(reference)throw new Error("MANAGED_INSTRUCTIONS_UNAVAILABLE");return ""; }
  const fail = () => new Error("MANAGED_INSTRUCTIONS_UNAVAILABLE");
  if (config.instructionsBundleMode !== "managed") throw fail();
  const segment = /^[A-Za-z0-9_-]+$/;
  const instance = process.env.PAPERCLIP_INSTANCE_ID?.trim() || "default";
  if (!segment.test(identity.id) || !segment.test(identity.companyId) || !segment.test(instance)) throw fail();
  let home = process.env.PAPERCLIP_HOME?.trim() || path.join(homedir(), ".paperclip");
  if (home === "~") home = homedir();
  else if (home.startsWith("~/")) home = path.resolve(homedir(), home.slice(2));
  const instanceRoot = path.resolve(home, "instances", instance);
  const managed = path.resolve(instanceRoot, "companies", identity.companyId, "agents", identity.id, "instructions");
  const declaredRoot = text(config.instructionsRootPath), declaredFile = text(config.instructionsFilePath), entry = text(config.instructionsEntryFile) ?? "AGENTS.md";
  if (!declaredRoot || !declaredFile || !path.isAbsolute(declaredRoot) || !path.isAbsolute(declaredFile) || path.normalize(declaredRoot) !== managed) throw fail();
  let parts: string[];
  try { parts = safeRelative(entry); } catch { throw fail(); }
  const relativeTree = ["companies", identity.companyId, "agents", identity.id];
  const canonicalFile = path.join(managed, ...parts);
  // Current official host's fresh agent-directory working copy (including chat).
  // A warm handoff may have a different origin run, which is not independently
  // verifiable by this adapter. Do not follow a host path into a prior run.
  const currentRunValid = typeof runId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(runId);
  const workingTree = currentRunValid ? ["file-sync", "runs", runId, "live"] : null;
  const workingFile = workingTree ? path.join(path.dirname(managed), ...workingTree, ...parts) : null;
  let tree: string[];
  if (path.normalize(declaredFile) === canonicalFile) tree = [...relativeTree, "instructions"];
  else if (workingTree && path.normalize(declaredFile) === workingFile) tree = [...relativeTree, ...workingTree];
  else throw fail();
  try {
    // Anchor the managed tree to the server process's instance root, never an
    // agent supplied path. A symlink in the company/agent tree is not allowed.
    if (!(await lstat(instanceRoot)).isDirectory()) throw fail();
    let current = await realpath(instanceRoot);
    for (const part of tree) {
      current = path.join(current, part);
      if (!(await lstat(current)).isDirectory()) throw fail();
    }
    const content = await loadFile(current, reference?.relativePath ?? entry);
    if(reference){
      const offset=reference.offset??0;
      if(!Number.isSafeInteger(offset)||offset<0||offset>content.length)throw fail();
      let end=Math.min(offset+CHUNK_CHARS,content.length);
      if(end<content.length&&/[\uD800-\uDBFF]/.test(content[end-1]))end--;
      return content.slice(offset,end)+(end<content.length?`\n\n[More content; next offset: ${end}]`:"");
    }
    // Oversize instructions fail rather than become a silently incomplete prompt.
    if (content.length > CHUNK_CHARS) throw fail();
    return content;
  } catch { throw fail(); }
}
