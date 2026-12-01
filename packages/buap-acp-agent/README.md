# @prismtek/buap-acp-agent

Local stdio Agent Client Protocol server for loading BUAP into Xcode or any ACP-compatible editor/client.

This package now implements the next ACP permissioned actions upgrade on top of the guarded Buddy runtime layer: ACP session lifecycle, BUAP loading, Buddy/Lil Buddy personalization, workspace-safe file reads, patch proposals, permission-gated editor-mediated writes, permission-gated terminal runs, read-only Git helpers, permission-gated MCP discovery and tool invocation, slash command advertisement after `session/new`, and an optional OpenAI-compatible model backend.

## Hermes runtime backend

This ACP agent now supports **`BUAP_MODEL_BACKEND=hermes`** (authenticated API server) and **`BUAP_MODEL_BACKEND=hermes-cli`** (local CLI one-shot, with explicit per-turn ACP permission) to delegate a conversational turn to an already running Hermes API server. It sends BUAP identity context, keeps up to 20 non-durable prior user/assistant turns in memory per ACP session, and supports ordinary natural-language chat after personalization. It does **not** install Hermes, start its gateway, sync its external sessions, or directly manage Hermes tools and cron jobs.

Set `BUAP_HERMES_BASE_URL=http://127.0.0.1:8642/v1`, `BUAP_HERMES_API_KEY` (matching Hermes `API_SERVER_KEY`) and `BUAP_HERMES_MODEL_NAME=hermes-agent`. Then `/buap hermes status` for a no-network configuration inventory and `/buap hermes probe` for read-only authenticated model detection. For host capability coverage, risks and setup, see [../../docs/hermes-parity-and-runtime.md](../../docs/hermes-parity-and-runtime.md).

The Apple helper can be imported and built on every supported platform. Its action methods still reject non-macOS hosts before invoking Apple automation.

## Start here

For a fresh Mac or first Xcode/ACP setup, use:

```text
packages/buap-acp-agent/docs/local-install-and-xcode-smoke.md
```

For environment variables, start from:

```text
packages/buap-acp-agent/examples/xcode-acp-env.example
```

For a local launch smoke test after building, run:

```bash
npm run smoke:launch
```

Repo-level doctor/bootstrap helpers:

```bash
node ../../tools/buap-doctor.mjs
node ../../tools/buap-doctor.mjs --full
node ../../tools/buap-local-bootstrap.mjs
```

Guide:

```text
../../docs/local-buap-doctor-and-bootstrap.md
```

KnowledgeVault search:

```text
../../docs/knowledge-vault-search.md
```

Codex pet hatching:

```text
../../docs/hatch-pet-integration.md
```

## What it supports

- newline-delimited JSON-RPC over stdio
- `initialize`
- `session/new` (emits `session/update` `available_commands_update` advertising every `/buap ...` command)
- `session/prompt`
- `session/cancel`
- `session/close`
- `buap/status` diagnostic method
- BUAP file loading
- BMO council profile loading
- first-run personalization for:
  - `user_display_name`
  - `buddy_display_name`
  - `buddy_name_source` (`user` or `self`)
  - `lil_buddy_display_name`
  - `lil_buddy_name_source` (`user` or `self`)
  - `buddy_profile_id`
  - `lil_buddy_profile_id`
- guarded runtime commands:
  - `/buap help`
  - `/buap profiles`
  - `/buap personalize user="..." buddy="Atlas" buddy_source=user lil_buddy_source=self buddy_profile=bmo lil_buddy_profile=finn`
  - omit `buddy=` or `lil_buddy=` when the matching `*_source=self`; the ACP agent will choose and persist a name
  - `/buap read path=README.md`
  - `/buap patch path=README.md find="old" replace="new"`
  - `/buap apply path=README.md find="old" replace="new"` (permission-gated, editor-mediated `fs/write_text_file`)
  - `/buap ask prompt="..."`
  - `/buap run cmd="npm" args="test"` (permission-gated, ACP `terminal/create` + `terminal/wait_for_exit` + `terminal/output` + `terminal/release`)
  - `/buap git status`
  - `/buap git diff path=README.md`
  - `/buap search-vault query="meeting"`
  - `/buap notes [limit=20]` (macOS only) — list Apple Notes
  - `/buap add-note title="Idea" body="details"` (macOS only, permission-gated) — create an Apple Note
  - `/buap reminders` (macOS only) — list pending Apple Reminders
  - `/buap add-reminder title="Call Cody" dueDate="2026-07-01"` (macOS only, permission-gated) — create an Apple Reminder
  - `/buap hatch-pet profile="buddy" name="Buddy"` — prepare a Codex-host hatch-pet handoff from the active Buddy profile
  - `/buap hatch-pet profile="lil-buddy" name="Lil Buddy"` — prepare a Codex-host hatch-pet handoff from the active Lil Buddy worker profile
  - `/buap hatch-pet verify name="Buddy"` — verify generated pet files after the host skill runs
  - `/buap mcp`
  - `/buap mcp tools server="..."` (permission-gated live tool discovery)
  - `/buap mcp invoke server="..." tool="..." payload='{"key":"value"}'` (permission-gated real tool call)

## ACP surfaces wired by the upgrade

- `session/update` `tool_call` / `tool_call_update` for file, terminal and MCP operations.
- `session/request_permission` before every file write, terminal command, MCP connection or tool call.
- `fs/read_text_file` (when advertised by the client) for `/buap read` and `/buap patch`.
- `fs/write_text_file` (when advertised by the client) for `/buap apply`. Workspace file writes never use Node `fs.writeFile`.
- `terminal/create`, `terminal/wait_for_exit`, `terminal/output`, `terminal/release` (when advertised by the client) for `/buap run`. Uses `command` + `args[]`, never `sh -c`.
- `available_commands_update` broadcast right after every `session/new`.

## Capability handling

`/buap apply` refuses unless `clientCapabilities.fs.writeTextFile === true`. `/buap run` refuses unless `clientCapabilities.terminal === true`. Both still appear in `available_commands_update` so editors can advertise them, but the command handlers return a clearly worded blocked response when the capability is missing and point to `/buap patch` (for apply) or the current git/smoke commands (for run) as safe fallbacks.

## MCP tools: real execution

The client uses the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.4.0), pinned to `@modelcontextprotocol/client@2.4.0` (Apache-2.0, Node 20+). SDK code is a dependency, not vendored. Stdio and Streamable HTTP are supported; the ordinary 2025 handshake preserves compatibility with the existing BUAP GitHub server and other 2025 MCP servers. Modern-only 2026 transports, legacy SSE, interactive OAuth, server-requested sampling and elicitation are not enabled.

The ACP client registers servers in `session/new.mcpServers`. Stdio entries use an **absolute executable path**, an argument array and an `env` name/value array. HTTP entries use `type: "http"`, a URL and a `headers` name/value array. Credentials belong in that client-owned configuration. Prompts can select registered names; they cannot supply new endpoints, commands, environment values or headers.

```json
{
  "name": "buap-github",
  "command": "/absolute/path/to/node",
  "args": ["/absolute/path/to/buddy-universal-agent-profile/plugins/buap/mcp/github/server.mjs"],
  "env": [{ "name": "BUAP_GITHUB_REPOS", "value": "codysumpter-cloud/buddy-universal-agent-profile" }]
}
```

```text
/buap mcp
/buap mcp tools server="buap-github"
/buap mcp invoke server="buap-github" tool="buap_github_health" payload='{}'
/buap mcp invoke server="buap-github" tool="buap_github_repo" payload='{"repo":"codysumpter-cloud/buddy-universal-agent-profile"}'
```

Use single quotes around JSON payloads, or escape inner JSON quotes when using double quotes. The `buap_github_repo` call performs a public network read; the health call reads configuration without contacting GitHub.

Each discovery/invocation asks for **allow once** before any process starts or network connection is opened. After approval, the client connects, discovers the real tool catalog, and invokes the exact named tool once. Tool annotations never bypass permission. No automatic tool retry, OAuth prompt, subprocess shell or general host environment inheritance occurs. The SDK inherits its small base environment plus explicitly registered variables. Remote URLs require HTTPS; loopback HTTP supports local servers. Redirects are rejected, so configured credentials stay at the registered endpoint.

`/buap mcp` shows names, transport, executable path or origin, argument count and environment/header **names**, without connecting or printing credential values. Returned data and permission previews scrub recognizable configured credentials, including Bearer token fragments and sensitive URL parameters, while preserving ordinary config values such as repository names. This is defense in depth, not a sandbox or protection against an approved malicious server encoding secrets; the host must trust the server program it approves.

Results are JSON with `status`, `server`, `operation`, optional `tool`, the MCP `result`, and a BUAP `tool_confirmation` receipt. `isError: true`, empty tool results, transport errors and invalid responses produce `failed`, never a success claim. The receipt confirms the observed server response; downstream external state still needs independent verification when relevant.

The operation deadline defaults to 30 seconds (`BUAP_MCP_TIMEOUT_MS`, 1–120000 ms). Payloads are limited to 64 KiB, received messages to 1 MiB, and discovery to eight pages / 512 tools. Transports close after every operation, with bounded cleanup. `session/cancel` and `session/close` abort active MCP work and pending permission requests. A late permission response cannot start work after cancellation. Concurrent prompts within the same ACP session are rejected. Cancellation or a timeout after dispatch reports `execution_unknown: true`: a remote side effect may already have happened and must be reconciled before retrying.

The lower-level exports in `dist/mcp.js` are useful to host adapters: `resolveMcpServer`, `parseMcpCommand`, `describeMcpServer`, and `executeMcpOperation`. The transport primitive does not authorize; normal callers should use `handleRuntimeCommand` so ACP permission remains enforced.

## Local setup

From this package folder:

```bash
npm ci --ignore-scripts
npm test
npm run smoke
npm run smoke:launch
```

The build compiles the three source-owned local TypeScript helpers with the locked ACP toolchain. `npm ci --ignore-scripts` works on Linux and macOS; importing the Apple helper does not execute Apple automation. The private helpers have no `prepare` install hooks: npm 10 runs those hooks for linked `file:` dependencies even with `--ignore-scripts`, before the ACP compiler is available. Build them explicitly after installation through `npm run build` here, or with each helper's documented standalone build command.

Run the agent directly:

```bash
node dist/index.js
```

For development without building:

```bash
npm run dev
```

## Xcode / ACP local command

Until the package is published, point the ACP client at the built local command:

```bash
node /absolute/path/to/buddy-universal-agent-profile/packages/buap-acp-agent/dist/index.js
```

Optional environment:

```bash
BUAP_REPO_ROOT=/absolute/path/to/buddy-universal-agent-profile
BUAP_WORKSPACE_ROOT=/absolute/path/to/workspace
BUAP_PERSONALIZATION_FILE=/absolute/path/to/.buap/personalization.json
BUAP_MAX_READ_BYTES=20000
BUAP_GIT_TIMEOUT_MS=10000
BUAP_TERMINAL_OUTPUT_LIMIT=1048576
BUAP_CLIENT_REQUEST_TIMEOUT_MS=300000
BUAP_MCP_TIMEOUT_MS=30000
KNOWLEDGE_VAULT_PATH=/absolute/path/to/knowledge-vault
```

`BUAP_REPO_ROOT` is useful when the command is launched from outside this repo. `BUAP_WORKSPACE_ROOT` provides a fallback workspace if the ACP session does not include `cwd`. `BUAP_PERSONALIZATION_FILE` enables local personalization persistence. Without it, personalization is held in memory for the current agent process. `BUAP_TERMINAL_OUTPUT_LIMIT` controls the byte cap passed to `terminal/create`.
`BUAP_CLIENT_REQUEST_TIMEOUT_MS` controls how long the agent waits for editor responses to ACP client requests such as `session/request_permission`, `fs/write_text_file`, and terminal calls.
`KNOWLEDGE_VAULT_PATH` points `/buap search-vault` at a local KnowledgeVault checkout. It defaults to `~/Prismtek/knowledge-vault`.

## Optional model backend

The local runtime works without a model. To route `/buap ask` to an OpenAI-compatible `/chat/completions` endpoint, set:

```bash
BUAP_MODEL_BACKEND=openai-compatible
BUAP_MODEL_BASE_URL=https://api.openai.com/v1
BUAP_MODEL_NAME=gpt-4.1-mini
BUAP_MODEL_API_KEY=...
BUAP_MODEL_TEMPERATURE=0.2
```

The backend can also point at a local or private OpenAI-compatible gateway.

## First-run command

When the agent asks for setup, reply:

```text
/buap personalize user="Cody" buddy="Buddy" lil_buddy="Finn" buddy_profile=bmo lil_buddy_profile=finn
```

Use `/buap profiles` to list available BMO council profiles.

## Safety behavior

- File reads are workspace-confined and block path traversal.
- `/buap patch` generates a diff proposal only; it does not write to disk.
- `/buap apply` calls `session/request_permission` and writes only via `fs/write_text_file` after the user allows.
- `/buap run` calls `session/request_permission` and uses `command` + `args[]` through ACP `terminal/create` (no shell string interpolation).
- `/buap search-vault` is read-only and searches local KnowledgeVault titles/excerpts.
- `/buap notes` and `/buap reminders` are **macOS only** (driven by `osascript`) and read-only.
- `/buap add-note` and `/buap add-reminder` are **macOS only** and call `session/request_permission` before creating anything; without an ACP permission channel they refuse. See `../../docs/apple-notes-reminders.md`.
- `/buap hatch-pet` does not generate pets directly. It requires confirmed BUAP personalization, returns a Codex-host `$hatch-pet` prompt, and provides `/buap hatch-pet verify name="..."` for artifact checks. See `../../docs/hatch-pet-integration.md`.
- Git helpers are read-only `status` and `diff` commands.
- MCP execution is restricted to session registrations and per-operation ACP permission; status reports never include raw server credentials.


## Verification

`npm test` builds the package and runs real local SDK servers over stdio and HTTP. Tests verify checksum computation, allow-once and deny behavior, zero connections before permission, response limits, credentials, redirects, timeout/cancellation, child cleanup, and compatibility with the repository's existing GitHub MCP server. Separate tests launch the actual ACP executable and exercise command advertisement, invocation, concurrent-prompt rejection, cancellation and session-close behavior. No model, paid API, external MCP account or Apple account is needed.
