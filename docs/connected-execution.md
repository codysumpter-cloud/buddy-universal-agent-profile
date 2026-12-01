# BUAP connected execution

BUAP now has executable paths for permissioned MCP tools, authenticated A2A
handoffs and atomic local mission persistence. These are optional host packages;
the portable instruction profile and core policy runtime stay small.

## Repository choices

The integration uses the protocol owners' released SDKs, with exact package
versions and lockfiles. It does not vendor a competing agent framework.

| Repository | Choice | Reason |
|---|---|---|
| [`modelcontextprotocol/typescript-sdk`](https://github.com/modelcontextprotocol/typescript-sdk) | `@modelcontextprotocol/client` 2.4.0 in the ACP agent | Real tool discovery, protocol negotiation, stdio and Streamable HTTP; extends the existing editor permission boundary |
| [`a2aproject/a2a-js`](https://github.com/a2aproject/a2a-js) | `@a2a-js/sdk` 1.3.0 in the A2A bridge | Official Agent Card, task, JSON-RPC and streaming implementation in BUAP's existing JavaScript runtime |
| [`hybroai/a2a-adapter`](https://github.com/hybroai/a2a-adapter) | Interoperability reference | Useful Python adapters for other agent hosts; a separate Python sidecar is unnecessary for this JavaScript implementation |
| [`harbor-framework/harbor`](https://github.com/harbor-framework/harbor) | Separate evaluation infrastructure | A full model/agent benchmark requires its own runtime, task environment and model configuration; transport tests here do not claim benchmark scores |

The new SDK packages use Apache-2.0 licensing. Express is the A2A HTTP binding's
MIT-licensed dependency. Their dependencies remain in the optional packages.
No third-party runtime source was copied into BUAP.

## Run the connected check

Use Node.js 20.3 or newer from the repository root:

```bash
npm ci --prefix packages/buap-acp-agent --ignore-scripts
npm run build --prefix packages/buap-acp-agent
npm ci --prefix packages/buap-a2a-bridge --ignore-scripts
node scripts/buap-connected-smoke.mjs
```

The script performs actual work across the package boundaries:

1. Starts the existing bundled GitHub MCP server as a child process and gets a
   real response through the official MCP client and ACP permission handler.
2. Binds the demonstrated capability, claims a mission step and saves the paired
   Agent Profile/Mission Control checkpoint before dispatch.
3. Discovers and calls an authenticated loopback A2A endpoint. The receiving
   agent checks the exact peer, scope, action, manifest and its own policy.
4. Invokes the registered MCP tool through ACP again inside the receiving
   handler. A receipt hashes the returned data and satisfies the named check.
5. Completes the sender's mission, atomically saves a new revision, reloads it
   into a fresh runtime and verifies the completion evidence. Restored capability
   bindings are disconnected until the new host probes them again.
6. Sends the identical A2A request again and asserts that the receiving handler
   has executed once.

The default tool is `buap_github_health`. It proves local transport and
configuration handling. It does **not** prove GitHub access. The temporary peer
credential is generated for the run, never printed, and the local checkpoint and
server are cleaned up afterward.

To exercise an actual public GitHub API read through the same chain:

```bash
node scripts/buap-connected-smoke.mjs --live-github
```

That mode explicitly allows only
`codysumpter-cloud/buddy-universal-agent-profile`, uses the bundled
`buap_github_repo` tool, and verifies the returned repository identity. It does not
use the chat connector's credentials or make repository writes. An HTTP error or
unavailable network fails the check; the script never substitutes a fake result.
CI uses the local mode so validation does not depend on GitHub API rate limits.
The live example explicitly passes only the host's existing HTTP(S) proxy,
no-proxy and Node trust-store settings into its registered child process when
present. It does not inherit the full environment or any GitHub credential.

## Use MCP tools from an ACP host

The editor supplies its MCP server registrations in the ACP session. A prompt
can select one of those registrations but cannot inject a new executable,
endpoint, credential or environment variable.

```text
/buap mcp
/buap mcp tools server='github'
/buap mcp invoke server='github' tool='buap_github_repo' payload='{"repo":"codysumpter-cloud/buddy-universal-agent-profile"}'
```

Status shows safe configuration metadata. Discovery and invocation request
permission **before** connecting to a remote server or starting a process.
Invocation returns the actual MCP result and a separate confirmation receipt.
The receipt confirms a server response; the caller must validate any claimed
downstream effect before using it as mission evidence.

See [ACP setup and transport limits](../packages/buap-acp-agent/README.md) for the
registration format and cancellation behavior.

## Use A2A from a host

The [A2A package](../packages/buap-a2a-bridge/README.md) exposes a client and
server. Supply a receiver `AgentProfileRuntime`, its independently verified
capabilities, an authenticated principal, explicit peer/scope authorization and
handlers for the actions that host can actually execute.

An incoming `authorization: allow` field never grants permissions. The receiver
must independently allow the requested action, and its handler must return the
named passing checks, evidence references and measured usage required by the
handoff. The official SDK manages protocol discovery and task transport.

The included `npm run example --prefix packages/buap-a2a-bridge` hashes a real
local source file through an authenticated A2A task and verifies duplicate
suppression. It needs no model account.

## Recover a mission

`FileMissionStore` is an opt-in local filesystem adapter around the existing
paired checkpoint format. The core mission object still performs no IO.

```js
import { FileMissionStore } from "../packages/buap-mission-control/src/file-store.mjs";

const store = new FileMissionStore("/absolute/private/path/mission.json");
const first = await store.save(mission, { expectedRevision: null });
// Perform an explicitly authorized step, validate it and update the mission.
await store.save(mission, { expectedRevision: first.revision });
const restored = await store.restore(freshMission, { minimumRevision: 1 });
```

Writes use an exclusive lock, revision comparison, a synced temporary file and
atomic replacement. Competing or stale writers fail rather than overwrite each
other. A crash lock requires inspection; it is not automatically stolen. In-flight
tasks remain in-flight after loading and require external reconciliation. Loading
a checkpoint does not execute or retry them.

Failed steps account for measured usage. When usage is unknown, its reservation
stays pending and new work waits for `reconcileFailureUsage` with measured values
and evidence. Budget estimates remain separate from a model provider's actual
billing controls.

## What the checks establish

The [2026-12-01 validation receipt](verification/connected-execution-2026-12-01.json)
records 123 passing local tests, the built ACP launch, the local connected run,
the actual public GitHub read, and the conformance/lint/privacy checks. It records
commands, exit codes, timestamps and output hashes. GitHub Actions independently
runs the protocol and connected checks on Node 20, 22 and 24.

The tests exercise real loopback HTTP servers, real stdio child processes, actual
tool handlers and filesystem writes. They also test denied permission, malformed
requests, transport failure, bounded cancellation, corrupted state and revision
conflicts. The connected check verifies that those independently tested pieces
work together.

These checks do not establish autonomous model quality or compatibility with
every external A2A/MCP implementation. They perform no model inference or
production deployment.
A2A duplicate suppression lasts for the running server; durable mission recovery
does not turn an arbitrary external action into an exactly-once transaction.
