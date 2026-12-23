# Paperclip Ollama Adapter

External Paperclip adapter for Ollama text inference and experimental structured Paperclip agent tools.

Package: `paperclip-ollama-adapter-mavwu` · Adapter type: `ollama_local`

## Release candidate and verified scope

Version **2.1.0-rc.1** is an unpublished release candidate with experimental Paperclip agent mode. The npm registry currently has **2.0.0** as its latest published release. See [release notes and migration](CHANGELOG.md). Until publication, install this candidate from the built checkout or reviewed local tarball.

A real Mavwu → Ollama → Mavwu text-inference run passed on 6 November 2026 with `qwen2.5-coder:1.5b`, Ollama 0.32.5 and Node 24.11.1. The provider returned HTTP 200, final content `42` and 67 input / 3 output tokens; the adapter returned the same text with `success: true`, `stopReason: "response_received"` and `workflowCompleted: false`. One observed run took 5.394 seconds excluding model preload; this is a smoke-test observation, not a performance guarantee. Live cancellation and request/overall-deadline checks also passed. The [public smoke-test report](docs/phase-2-live-inference-smoke.md) records the scope and limits.

The supported Node.js line for this candidate is **24.x, minimum 24.11.1** (`>=24.11.1 <25`). The complete 484-test suite is verified on Windows Node 24.11.1. This deliberately replaces the earlier unverified `>=18.0.0` support claim. The source lockfile's older dependency graph does not itself require Node 24. A fresh npm install under the existing ranges resolved adapter-utils 2026.1023.0 and Axios 1.21.0; that adapter-utils release and its shared package require Node >=24.11.0. Node 24.11.1 satisfies the current install graph and the fully verified security/lifecycle test environment. Node 18 can import, type-check and pass limited loopback probes with the older locked dependencies, but cannot run the unchanged full suite; other Node majors and operating systems are outside this candidate's verified matrix. See [runtime compatibility](CHANGELOG.md#runtime-compatibility).

**Keep `DELEGATION_STORAGE=disabled` in production.** The tested Paperclip server has a confirmed ownership race and document-creation deadlocks. More adapter reads and blind retries do not repair those server defects. Full host scheduler/checkout/recovery integration has not been certified. The [integration findings](docs/phase-1-integration-findings-and-phase-2-poc.md) describe the exercised server build, concurrency evidence and rollout restrictions.

The two reports above are included in the npm artifact, so their relative links work without unpublished GitHub files. They are historical evidence for baseline `ae810311fc6f6eee761a5317d239ce1842a1ba13`; their earlier version numbers, package counts and local-state statements describe that investigation, not the current candidate. Earlier coding-agent POC failures do not negate the later successful text-inference smoke test. The [December compatibility and tool probe](docs/phase-3-compatibility-and-tool-probe.md) records a fresh regression run and the preflight gate for real model tool execution.

## Supported behavior

- Sends a non-streaming request to `${BASE_URL}/chat/completions`.
- Returns usable final text and basic token usage to Paperclip.
- Can inspect visible company agents and create one assigned `todo` follow-up for an explicit delegation request, using the run's Paperclip identity.
- Rejects ambiguous or ineligible assignees and records failed actions as failed execution results.

The default `inference` mode retains the one-shot behavior. The optional `paperclip_agent` mode adds a bounded model/tool loop, authenticated current-task and roster reads, host-assigned skill access and managed instruction files, and a read-only hire draft. Experimental task delegation, hiring and submit-for-review operations require an explicit verified durable-storage opt-in. It never automatically approves hires or marks tasks done. It does not run arbitrary shell commands, edit project files, execute remote targets, or persist provider-native model sessions. It can retain up to three bounded previous task-result checkpoints in Paperclip session storage. The old `Paperclip-skills/` copies are reference material only; the new skill loader reads actual host-authorized runtime sources. A generated answer or created follow-up does not establish task completion.

See the [agent mode and verification guide](docs/paperclip-agent-mode.md) for the workflow, supported tool list, approval behavior and remaining release gates.

## Model discovery and diagnostics

Paperclip's model discovery and refresh hooks query the host process's configured Ollama endpoint (`GET /v1/models`); no inference or download starts. If discovery fails, the built-in suggestions are labelled **unverified**. A successful empty inventory remains empty. Paperclip's hooks do not receive an individual agent's configuration, so use the editable model field and **Test Environment** for a different endpoint. Ollama Cloud or a compatible gateway may return a provider catalog rather than installed local weights.

For agent mode, Test Environment exchanges a randomly generated synthetic tool result with the configured model. A single pass proves one structured call/result exchange, not general autonomy. An explicit source-checkout benchmark repeats this challenge three times per selected model, sequentially, with no Paperclip requests:

```bash
npm run models:check
npm run models:check -- qwen3:4b-instruct
```

The first command lists models only. The second runs three trials for an exact listed model (up to three model names may be supplied). Use a local Ollama instance with cloud features disabled; the benchmark rejects conventional cloud names, does not download models, and exits nonzero if any trial fails. A 3/3 result is a small smoke test, not proof of reliability for arbitrary tool schemas or tasks.

Runs include structured `resultJson.runtimeDiagnostics` and a compact diagnostic log on normal completion. The report measures end-to-end duration, model/Paperclip request counts and elapsed time, categorized request failures, provider-reported token counts/completeness, and adapter-process RSS. Output tokens per model second includes network and prompt time; it is not raw decoding speed. RSS measures the adapter process, **not** model memory. An explicit successful Test Environment on a canonical loopback Ollama endpoint can additionally report that model's loaded size, GPU allocation, and context length when available via `GET /api/ps`. Unavailable counts are not estimated. Normal runs make no additional diagnostics requests, and no model prompt, tool output, credentials or raw errors are included in the new metrics.

References: [Model inventory](https://docs.ollama.com/api/openai-models), [Running models](https://docs.ollama.com/api/ps). Live host UI integration and real model capability checks remain outstanding.

## Completion and action outcomes

The adapter never automatically marks an issue `done`. `AUTO_MARK_DONE` now defaults to `false` and remains accepted as a deprecated compatibility setting. Even an existing `true` value cannot close an issue: the adapter has no verified-completion mechanism.

Results distinguish:

| `resultJson.stopReason` | Meaning |
| --- | --- |
| `response_received` | Usable model text was returned; no task-completion claim. |
| `delegated` | A follow-up receipt and issue were verified; its execution is separate. |
| `failed` | Inference or a required organizational operation could not be confirmed. |
| `cancelled` | Host cancellation stopped the run; prior action receipts remain available. |
| `timed_out` | A required request or overall budget expired; prior action receipts remain available. |

`resultJson.success` and `exitCode` describe adapter execution. `workflowCompleted` remains `false`. Failed required actions return `success: false`, a nonzero exit code, an error code and action details. Optional enrichment can fail while valid inference succeeds; that lookup is still recorded with `success: false` and `required: false`. Empty, truncated, refused, reasoning-only and unsupported tool-call responses fail instead of being treated as finished work.

Paperclip or a capable agent workflow must own final disposition, review and continuation. Hosts that require a disposition may schedule recovery when an issue remains open; automatic closure is not used to suppress that recovery.

## Configuration

Provide values through Paperclip adapter config or the environment. In a source checkout, `.env.example` is available for local development; npm artifacts omit environment files. Package users can supply this conservative inference-only configuration directly:

```env
BASE_URL=http://localhost:11434/v1
MODEL=qwen2.5-coder:1.5b
TEMPERATURE=0.7
MAX_TOKENS=2048
AUTO_MARK_DONE=false
ENABLE_PAPERCLIP_ACTIONS=false
DELEGATION_STORAGE=disabled
```

The actual default for `ENABLE_PAPERCLIP_ACTIONS` remains `true`; the example explicitly disables company actions. Generic text inference needs no Paperclip token. Delegation writes additionally require trusted `DELEGATION_STORAGE=paperclip_documents_v1` on a verified compatible host. The default is `disabled`; ordinary inference and company reads remain available. The adapter verifies current issue/run ownership, then reserves one durable delegation slot on the source issue before creating a follow-up. Confirmed receipts can be reconciled by reads across runs; unresolved records block further creation. Verify the host contract and reconcile previous attempts before enabling this on existing tasks. See [durable delegation and ownership](CONFIGURATION.md#durable-delegation-and-ownership-phase-1-batch-3) for the storage, migration and recovery restrictions.

`SYSTEM_PROMPT` is optional. Config supports uppercase and camelCase aliases, such as `MODEL`/`model`. Explicit config wins over host-resolved `config.env`, then process environment, then defaults. Task options can override only temperature and token limits. See [CONFIGURATION.md](CONFIGURATION.md) for the exact contract, alias policy, result semantics and limitations.

Omit `API_KEY` to use Ollama's public `ollama` placeholder without redacting normal occurrences of that word. Every explicitly supplied key is treated as a secret, including an explicit `API_KEY=ollama`. Credentials must contain only visible ASCII without whitespace; invalid values fail before any request rather than being trimmed or rewritten. An explicit empty key disables model authorization.

Model requests default to a 120-second deadline, Paperclip requests to 30 seconds, and the overall run budget to 300 seconds. Configure `MODEL_REQUEST_TIMEOUT_MS`, `PAPERCLIP_REQUEST_TIMEOUT_MS`, and `EXECUTION_TIMEOUT_MS` through trusted configuration/environment; task options cannot override them. Positive trusted `timeoutSec` additionally caps the overall budget. All milliseconds settings must be positive integers at most 86400000; zero cannot disable a deadline. See [CONFIGURATION.md](CONFIGURATION.md) for aliases, lifecycle ordering and outcome semantics.

Omit `PAPERCLIP_BASE_URL` to use the host runtime URL; set it explicitly only for a trusted destination override. Both service URLs are validated before inference or company lookup. HTTP is allowed only for loopback (`localhost`, `127.0.0.0/8`, `[::1]`); remote services require HTTPS. Embedded credentials, query strings, fragments and malformed values fail configuration with zero outbound requests. All redirects, including same-origin redirects, are rejected. The clients do not inherit Axios credentials, headers, interceptors or proxies; proxy environment variables are intentionally not used. Configure a direct HTTPS endpoint or trusted gateway where needed.

The model list is a convenience list, not a capability certification. In agent mode, Test Environment now requires a genuine structured tool round trip; a passing text-only model is insufficient.

`ENABLE_PAPERCLIP_ACTIONS=true` permits company lookup; follow-up creation additionally requires the experimental storage opt-in and every ownership/receipt check described above. Keep that storage disabled in production. In a controlled test on a verified compatible host, “tell CTO to review this” can create a task if CTO resolves to one eligible visible agent and Paperclip authorizes the assignment. It does not transfer the original issue. “Hire a CTO” does not create an agent: hiring and approval handling are unimplemented.

Generic prompts such as “Explain how a JavaScript agent works” do not request company data and work without a Paperclip token. Advice such as “Suggest a workflow for our team” may use optional enrichment; a missing token or failed lookup cannot block its general answer. Explicit reads such as “Who are our agents?” and delegation require authenticated company context and fail if it is unavailable or actions are disabled. Detection remains a limited phrase-based heuristic, not a general natural-language authorization system.

## Installation and external adapter contract

Use Paperclip's **external adapter** installer with a published package name/version, or a built local checkout. For this unpublished candidate, use the built checkout or install its reviewed tarball in an isolated consumer with `npm install --ignore-scripts /absolute/path/paperclip-ollama-adapter-mavwu-2.1.0-rc.1.tgz`; this npm command checks package consumption and does not itself register an adapter in Paperclip. The built checkout path remains the documented local host-installer route. Its loader imports the package root and calls `createServerAdapter()`.

Root exports remain:

- `type`, `label`, `models`, `agentConfigurationDoc`
- `createServerAdapter`

The factory returns `execute`, `testEnvironment`, `getConfigSchema`, metadata and `supportsLocalAgentJwt: true`.

The investigation's reference host revision, [879140c](https://github.com/paperclipai/paperclip/blob/879140cbbde40d228104adb062bd020f4ba3a139/server/src/routes/adapters.ts#L332), uses `POST /api/adapters/install` with `packageName` and optional `isLocalPath`. For a local checkout, build first and use an absolute path. Adapter management requires the host's configured administrative access and external-code policy. Check your installed host revision before using its API.

This package is not a general Paperclip plugin. It no longer advertises `paperclipPlugin.manifest`; the old `./manifest` metadata export is retained only for existing importers. Installing through the general plugin/upload workflow is not supported by that legacy manifest. Both npm and local external-adapter loading use the root factory.

Older Windows hosts may fail with `Received protocol 'c:'` when importing a local path. The reference upstream adapter loader uses `pathToFileURL()`; upgrade affected older hosts. This is not a reason to use the general plugin installer.

## Development and verification

```bash
npm ci --ignore-scripts
npm test
npm run build
```

`npm test` builds and runs deterministic regression tests with Node's test runner. Alongside mocked Axios tests, network-boundary tests exercise real Axios serialization with intercepted Node transports. Child processes exercise native HTTP/HTTPS agent selection under Node environment proxy settings (including `--use-env-proxy` where supported), intercepting socket creation before DNS or TLS connection. Tests do not contact Ollama or Paperclip and cannot modify company data.

From a source checkout, a real inference smoke test is separately opt-in:

```bash
npm run test:integration
```

It requires a running Ollama endpoint and the configured model. It supplies no Paperclip token or issue ID and explicitly disables company actions. It validates inference, not persisted delegation or autonomous execution.

Build before inspecting distribution without publishing (the dry-run does not run the build):

```bash
npm run build
npm pack --dry-run --ignore-scripts
node -e "import('./dist/index.js').then(m => console.log(Object.keys(m)))"
```

No new runtime dependencies are needed for the regression suite.

## Remaining limitations

Regex intent detection and JSON delegation planning remain limited; they are not an authorization model. Only exact normalized names/titles/roles are matched. A unique exact name takes precedence; otherwise multiple role/title matches are rejected. Eligible states are `idle`, `active` and `running`; self-assignment, missing/unknown states and other statuses are rejected. Paperclip remains responsible for final permissions and scheduling.

There is no automatic replay of uncertain task creation, full skill/session integration or autonomous execution loop. Configured durable delegation prevents a second creation from an existing safety reservation; unknown writes require review even after server idempotency keys expire. Cooperative host cancellation is supported only when the host supplies the official optional lifecycle fields; the installed adapter-utils types predate those fields. HTTP cancellation aborts local requests but does not prove remote model computation stopped or an issue creation was rolled back. Receipts remain available after cancellation or timeout. Do not delete safety records or blindly repeat an uncertain action without checking Paperclip state.

Deadlines bound HTTP work and prevent subsequent requests. They are cooperative: host callbacks and transports are awaited until they settle, and JavaScript blocking the event loop cannot be forcibly preempted. The adapter does not claim remote-stop verification, run independent checkout, or opt uncertain writes into recovery/replay. Explicit ask/planning/skill-test or unknown work modes block delegation writes. Delegation now also requires authoritative standard work mode and current issue-scoped ownership from authenticated server reads; older hosts without those fields remain inference/read-only.

## Troubleshooting

- Verify Ollama is running and `BASE_URL` includes its OpenAI-compatible `/v1` path.
- Verify the configured model is available, for example with `ollama list`.
- For a delegation failure, inspect returned action details and Paperclip permissions.
- For truncated responses, raise the output limit or reduce the request; no completion write occurred.
- In inference mode tool calls are rejected by design. In agent mode a model must return valid structured tool calls; JSON-like prose and unsupported tools fail.
- Provider errors retain safe message details and HTTP status. Diagnostic messages are capped at 512 characters; known secrets, sensitive headers/fields and URLs are redacted, and unsafe/oversized content is omitted. Credential classification explicitly separates authentication fields from public sampling settings, so token limits such as `2048` or `1` retain normal output and metadata. Known credential values are also redacted from ordinary logs and invocation metadata, including object keys. Raw response objects and stacks are never used as error messages.
- Malformed optional issue identifiers are omitted while retaining a valid receipt ID. Required IDs and supplied assignment echoes are validated before reporting delegation; arbitrary provider objects never enter action metadata. See the configuration reference for receipt validation and credential/ID collision handling.
- For the confirmed server-side ownership/deadlock limitations and current execution-prototype result, see [Phase 1 integration findings and the Phase 2 execution prototype](docs/phase-1-integration-findings-and-phase-2-poc.md).

## License

MIT
