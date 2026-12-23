# Experimental Paperclip agent mode

## Architecture

The model reasons and emits structured OpenAI-compatible function requests. The adapter validates the calls, dispatches only allowlisted operations with the current run JWT, feeds verified tool results back to the model, and returns execution evidence. Paperclip's server remains the authority for task ownership, skills, hiring permissions, approval, assignment, and review. Skills are procedural guidance, not executable authority.

Paperclip v2026.1221.0's Codex/Claude/OpenCode/Pi harnesses supply prompts, managed instructions, authorized skills, scoped credentials, actual execution tools and lifecycle events. The external loader still calls `createServerAdapter()`. See the [current external loader](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/server/src/adapters/plugin-loader.ts), [runtime types](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/packages/adapter-utils/src/types.ts), [OpenCode runtime](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/packages/adapters/opencode-local/src/server/execute.ts), and [Pi runtime](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/packages/adapters/pi-local/src/server/execute.ts). The adapter pins adapter-utils 2026.1221.0 for the current official wake and assignment renderer. This implementation deliberately does not call an unrestricted Codex/Claude-style process or claim SDK-level sandbox isolation.

## Enable safely

In the Paperclip agent configuration UI, choose **Execution mode → Paperclip agent tools (experimental)**. Set an already installed, genuinely tool-capable Ollama model and the trusted normal Ollama base URL. The ordinary text mode remains the default. Test Environment checks an unpredictable synthetic code returned by a real structured tool call and consumed by the model; it does not contact Paperclip or prove workspace execution.

Keep `DELEGATION_STORAGE=disabled` in production. The enabled setting is ONLY for a verified disposable host, after its ownership/concurrency and receipt/replay contract is demonstrated. Prior server ownership races and document deadlocks have not been certified fixed in this release. No production settings, agents or tasks are changed by installing or compiling this candidate.

## Supported tools

| Tool | What actually happens |
| --- | --- |
| `get_agent_identity`, `get_task_context`, `list_my_tasks`, `list_agents` | Authenticated, bounded reads scoped to the verified run and company. No arbitrary model-supplied URLs or task IDs. |
| `read_skill` | Reads a selected company skill's actual host-provided `SKILL.md` or a bounded relative reference chunk. Exact key, optional path and offset; no traversal, arbitrary paths or symlinks. |
| `read_instruction` | Reads a bounded reference within the current, verified managed instruction bundle; never arbitrary workspace files. |
| `paperclip_draft_hire` | Validates a named role, title, responsibilities and reporting manager against authenticated context/permissions. No agent is created. |
| `paperclip_delegate_task` (experimental writes only) | Explicit delegation, one source-owned durable reservation and trusted issue creation through the existing journal. |
| `paperclip_request_hire` (experimental writes only) | Explicit affirmative hire task; current ownership and actual `canCreateAgents` permission checked, immutable source reservation before official `POST /api/companies/:companyId/agent-hires`. Returned pending approval is not an active agent; no auto-approval. |
| `paperclip_submit_task_result` (experimental writes only) | Current owned task result via official `PATCH /api/issues/:id` with review status and evidence comment. One durable reservation per issue, no repeated POST/PATCH on uncertain outcome. |

The new hire payload uses the validated role and responsibilities, chosen same-company manager, same Ollama endpoint/model, `EXECUTION_MODE=paperclip_agent`, server-managed `AGENTS.md`, disabled recurring heartbeats and restrictive hiring/skill creation permissions. No parent credentials or privileges are copied. The server controls approval and default role skill selection; existing agents may need the proper company skills assigned through Paperclip's Skills UI. A creation receipt does not establish the child can run a model. A separate approved operator test is required.

The adapter now exposes official skill list/sync and managed-instruction capabilities. Agent mode loads the managed entry file from the matching company/agent root or fresh current-run file-sync live copy, not an arbitrary file path. Other agents' sources, external paths and earlier/unverifiable working copies fail closed. Core Paperclip, board, create-agent, plan-to-tasks and para-memory-files texts and references can be read when host-authorized; this does **not** implement every operation they describe. E.g. board approval, generic command execution, filesystem edits, arbitrary filesystem memory and broad connector/MCP tools are not supported. Bounded task checkpoints are supported separately. A valid skill read is not an actual skill-driven successful task.

## Boundaries and verification

One run gets at most eight model requests and twelve tool calls. Malformed/unknown calls, duplicate call IDs, secret-bearing arguments, unsupported paths, oversized results and uncertain writes stop the run; no automatic successful completion, arbitrary URLs or unbounded shell access. A read-only result or validated draft is not a write. Preserved IDs and pending/confirmed/unknown receipts distinguish results from model prose. Model latency and ability are unverified here; a live Ollama model should pass the diagnostic before using agent mode. The existing 2.0.0 inference path remains unchanged.

The tests use synthetic HTTP responses via the actual exported adapter entry point. They exercise task identity, assigned skill read and authentication separation, pending hire receipt + review submission, negative authorization and replay tests, and the live-model readiness check with a fake model. Separately, an explicitly pinned upstream fixture read the real five core skill texts and two references byte-for-byte. No live Paperclip or Ollama calls, or real agents or tasks, were created by these tests.

Next: run a real model against the test environment; boot a disposable current Paperclip host and test one agent, one authorized skill and one pending hire through the actual server/UI; validate transactional ownership, restart/replay and cancellation. Only then consider enabling writes. For coding tasks with filesystem, tests, commands and provider-native durable sessions, use an isolated upstream OpenCode/Pi harness as the next milestone instead of adding unrestricted shell tools to the server process. The earlier local models failed to produce actual structured tools, and the 32K model attempt exceeded available memory; retest on hardware with sufficient context and no cloud fallback.

### December 23 verification result

- Linux Node 24.24.0; clean `npm ci --ignore-scripts` from the refreshed lock.
- **536/536** existing and new deterministic tests passed, including full `createServerAdapter().execute()` synthetic hire→pending approval→task review.
- Independent pinned upstream skill fixture passed (five core skills and two references).
- Packed archive installed successfully into an isolated consumer; root factory, execution mode selection, skill hooks and managed instruction capability were verified.
- Still unverified: actual live Ollama model, hosted Paperclip installation and live server authorization, actual child execution, transactional race/recovery behavior and arbitrary coding/workspace execution. Do not promote the experimental write configuration to production based on these tests.

## Bounded task session continuity

Agent mode uses the official `sessionCodec` and `sessionManagement` hooks. Ollama itself still receives fresh stateless requests. After a successful issue-scoped run, the adapter stores up to three bounded user-facing result summaries (1,600 characters each) and allowlisted confirmed action receipt IDs in Paperclip-owned session state. It does not store raw tool bodies, original user prompts, reasoning, authentication tokens or unmanaged files. This is deliberately not a general chat history, persistent filesystem memory or proof of the model's past claims.

On a subsequent heartbeat the host supplies the checkpoint. The adapter verifies the current run identity via authenticated reads and binds the state to the company, agent, issue and host task key, model endpoint/model, managed instructions and selected skill fingerprint (including the assigned entry file hash and version). A changed scope/model/settings, malformed checkpoint, same-run replay or expiry starts fresh. Previous summaries are untrusted background only; scope checks, current wake and explicit write approval/reservation rules remain authoritative. No action is automatically replayed.

The default cap is 20 runs or 72 hours (or earlier host compaction). `SESSION_MEMORY_ENABLED=false` opts out and clears session state on the next agent-mode run. Inference mode is unchanged and does not produce these checkpoints. Tasks without a verified issue-scoped run do not persist memory. A failure, cancellation or uncertain tool write does not replace a verified previous checkpoint with new unverified content. Live server session persistence remains unverified until the disposable-host acceptance test.
