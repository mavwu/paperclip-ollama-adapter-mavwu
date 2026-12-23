# December 23, 2026: adapter compatibility and execution prerequisite

Baseline: `2f49ac20f527b6fbe5ca1b42020eb8482d3a382b` (2.0.0 source baseline; npm 2.0.0 is now published).

## Latest Paperclip

[Paperclip v2026.1221.0](https://github.com/paperclipai/paperclip/releases/tag/v2026.1221.0) was published December 22. The pinned [external adapter loader](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/server/src/adapters/plugin-loader.ts) still imports the package and calls `createServerAdapter()`. The [execution contract](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/packages/adapter-utils/src/types.ts) now documents execution targets, runtime tools, session and cancellation boundaries. Existing `execute`, `testEnvironment`, configuration schema and factory remain structurally compatible. This is a source review, not a full host integration claim.

On Linux Node 24.24.0, all 484 existing tests passed with `npm ci --ignore-scripts` and again with a disposable no-save install of `@paperclipai/adapter-utils@2026.1221.0` (Axios 1.23.0, TypeScript 6.0.3). No dependency lock change is required for those tests. Full scheduler, admission, real provider, execution-target isolation and delegation ownership/concurrency verification are still outstanding. Keep delegation storage disabled. Do not advertise remote execution capabilities that the adapter does not implement.

## Actual tool-calling gate

The earlier model returned tool-like text instead of a genuine tool invocation. Before adding command/file/Paperclip mutation tools, run this isolated two-turn probe with an already installed local tool-capable model on an Ollama server with cloud features disabled. It uses an unpredictable local test code to distinguish actual tool execution and consumption from guessed output. The native and OpenAI-compatible protocols are tested independently, with a fixed loopback endpoint, 3-minute budget per protocol, and a single allowlisted harmless operation. No Paperclip API calls, credentials, production data or workspace changes are involved. It rejects prose resembling a tool call, malformed arguments, unknown or extra tools, and an answer that does not demonstrate consumption of the actual tool result.

```bash
node scripts/tool-capability-smoke.mjs qwen3:4b-instruct
```

Choose an installed model appropriate for the machine rather than downloading automatically. The optional second argument is the local Ollama port. Exit status is nonzero if either protocol does not pass. A passing pair establishes the tool protocol prerequisite only, not an autonomous coding agent.

Ten new diagnostic tests passed, including the operator-facing CLI exchanging both tool results with a synthetic loopback server. All 494 tests passed with the locked and the latest temporary dependency installations.

The next milestone is a disposable OpenCode/Pi fixture with an independently verified edit and test, cancellation, bounded execution and isolated permissions. Prefer the existing upstream harness contract to duplicating an unbounded shell executor. A live host/model is not available in the current development environment; live probe and fixture execution remain pending. No changes to runtime behavior or production configuration were made.

References: [Ollama tool calling](https://docs.ollama.com/capabilities/tool-calling), [OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility).
