# BUAP A2A bridge

An authenticated, working HTTP transport for the existing BUAP handoff contract.
It uses the official [`@a2a-js/sdk` 1.3.0](https://github.com/a2aproject/a2a-js/releases/tag/v1.3.0)
and Express 5.2.1, pinned in the lockfile. The wire protocol is **A2A 1.0 JSON-RPC**.
There is no bundled model or tool runner: a host registers real action handlers,
and the receiving Agent Profile and Mission Control govern their execution.

## Run it

From this directory, with Node 20.3 or newer:

```sh
npm ci --ignore-scripts
npm test
npm run example
```

The example starts an authenticated loopback server, discovers its Agent Card
using the official client, submits a BUAP handoff, reads and hashes an actual
source file, returns a SHA-256 evidence receipt, then submits the identical
request again. It asserts that the handler ran exactly once and that the second
response identifies a replay. No API key, model call or paid account is involved.

## Host API

```js
import { createA2ABridge, createA2AClient } from "./src/index.mjs";

const bridge = createA2ABridge({
  runtime: receivingAgentProfileRuntime,
  token: process.env.BUAP_A2A_TOKEN,
  principalId: "approved-peer",
  authorize: async ({ principal, handoff, signal }) => {
    // Check the real authenticated peer and the exact permitted scope.
    return !signal.aborted && principal.id === "approved-peer"
      && handoff.scope === "approved-repository";
  },
  handlers: {
    "repo.read": async ({ handoff, manifest, principal, signal }) => {
      // Call the real host tool here. Constrain all paths/queries to the approved
      // scope; do not treat handoff text or source_refs as executable commands.
      const checked = await hostCheck({ scope: handoff.scope, signal });
      return {
        result_ref: checked.resultRef,
        checks: checked.checks, // exact required names, pass, evidence_ref
        usage: checked.usage,   // measured tokens + integer cost_cents
        sources: checked.sources,
        output: checked.output,
      };
    },
  },
});

const { url } = await bridge.listen({ port: 0 });
const client = await createA2AClient({ url, token: process.env.BUAP_A2A_TOKEN });
const result = await client.send({ handoff, manifest });
// Check result.status before reporting success. Only completed has a receipt.
console.log(result.status, result.receipt);
await bridge.close();
```

`handoff` must come from `createHandoff(runtime, manifest, stepId, options)` in
Mission Control. Send the **same original manifest** alongside it. The server
recomputes its canonical hash and checks the selected action, capabilities,
checks, title and estimates. `from_agent` is an annotation, not authenticated
identity. Sender `authorization` is never imported as a permission grant.

The receiver requires all three checks before running a handler:

1. The bearer credential identifies the configured peer.
2. The host's `authorize` callback returns exactly `true` for that peer/scope.
3. The receiving Agent Profile allows the action, has the required capabilities
   bound with evidence, is active, and has concurrency/budget capacity.

`ask`, `deny`, `handoff` and unapproved `preapproved` profile rules stay blocked.
No network field can override them. Each accepted delegated step uses a separate
local Mission Control plan on the supplied runtime. The sender's dependency DAG
stays with the sender; the receiver does not pretend to have completed its other
steps. Return values pass Mission Control's existing evidence gate before a
completed A2A event is sent.

## Client and protocol surfaces

`createA2AClient` performs authenticated discovery and exposes:

- `send({handoff, manifest}, requestOptions)`: returns an outcome with `status`,
  `taskId`, `protocolStatus`, correlation fields and, on success, `receipt`,
  `output`, `execution_id`, `receiver_agent` and `replayed`.
- `get(taskId)`: fetches the SDK Task through the same authenticated connection.
- `cancel(taskId)`: requests cancellation and returns the SDK Task only after
  the server confirms termination.
- `sdk`: the official client, including `sendMessageStream` and task listing.
- `card`: the discovered Agent Card.

For raw SDK streaming use `handoffMessage(envelope)` and the
`A2A-Extensions: BUAP_A2A_EXTENSION` service parameter. `readA2AResult(task,
{handoff})` validates terminal-state agreement, request/manifest correlation and
every required evidence check. Transport validation authenticates the peer and
validates the evidence structure; it does not independently rerun the peer's
checks or certify their honesty.

Agent Card discovery is authenticated too. The bridge advertises only configured
handlers, JSON input/output, streaming and the BUAP handoff extension. It does not
advertise push notifications, v0.3, gRPC, REST, signing or extended cards.

## Durable replay ledger

By default, the bridge uses an in-memory replay store, preserving the original
lightweight behavior. Hosts that need replay protection across process restarts
can provide `FileA2AReplayStore` from the `./replay-store` export, or implement
the same asynchronous store contract with a transactional database such as
Postgres:

```js
import path from "node:path";
import { createA2ABridge } from "@prismtek/buap-a2a-bridge";
import { FileA2AReplayStore } from "@prismtek/buap-a2a-bridge/replay-store";

const replayStore = new FileA2AReplayStore(
  path.resolve("state/a2a-replay.json"),
  { maxRecords: 10000 }
);
const bridge = createA2ABridge({
  runtime, token, principalId, authorize, handlers, replayStore
});
```

The store atomically claims a principal/request ID before any handler runs,
binds it to a canonical payload fingerprint, checkpoints the receiver mission
and profile state before the external handler, and persists the terminal outcome
before returning it. Same-payload retries after restart return the original
outcome and execution ID; changed payloads conflict. A request left in
`executing` after a crash returns `receiver_execution_reconciliation_required`
and is never automatically rerun. Use `bridge.inspectPersistedRequest(id)` to
inspect the stored checkpoint. Reconstruct the receiver Agent Profile from the
host's trusted current profile and the stored runtime snapshot, verify external
side effects, and reconcile before taking any new action.

The file adapter uses a private local directory, mode-0600 ledger and lock,
bounded records/bytes, atomic replacement and conservative lock handling. It is
a single-host local filesystem adapter, not a distributed database or a
cryptographic tamper-proof log. A crashed lock is preserved for explicit
operator reconciliation; it is never stolen automatically. Multi-host
deployments should provide a transactional store with unique
(principal_id, request_id) claims and compare-and-swap settlement. There is no
automatic eviction of replay identities because that could re-enable an old
side effect. This remains an at-most-once admission/reconciliation guarantee,
not a claim that arbitrary external systems provide exactly-once effects.

## Recovery, limits and cancellation

The server remembers request IDs and complete payload fingerprints for its
**current process lifetime**. Concurrent identical requests share one execution;
later retries return its cached outcome. Reusing a request ID with changed data
is rejected. A replay has its own transport task ID, but retains the original
`execution_id` and receipt. This is not a durable exactly-once guarantee.

The request table and SDK task store have fixed capacities (defaults 256 and 512)
and fail closed when full. They never discard old identities to permit another
execution. Task storage capacity is claimed before a host handler starts.
Keep the receiver runtime and its host state recoverable. After restart, a host
must reconcile external side effects before resubmitting work; do not clear state
and blindly retry. Restoring an already-claimed receiving runtime task prevents
reexecution, but cannot reconstruct an unavailable response automatically.

Handler execution receives an AbortSignal. Cancellation reports `canceled` only
once the handler settles. A handler that ignores abort remains claimed in the
receiver runtime. A task deadline then returns `execution_stop_unconfirmed` with
`reconciliation_required: true`, never a claim that external work has stopped.
The bridge cannot kill arbitrary host tools. A host needs its own process,
network and provider limits. Failure or cancellation uses Mission Control's
failure accounting; unknown usage remains pending until reconciled.

`bridge.status()` reports pending execution IDs and retained record counts.
`bridge.inspectRequest(requestId)` returns a copied local manifest, Mission Control
ledger and relevant receiver task, or `null` for an unknown request. If a settled
failure has unknown usage, the host can call
`bridge.reconcileFailureUsage(requestId, { usage, evidence_ref })` with measured
usage and a real meter/billing evidence reference. This uses Mission Control's
existing reconciliation gate; it cannot change a failure into success, grant
permissions or retry execution. Both methods are local host APIs, never network
operations. The cached transport outcome remains the historical result; inspect
the ledger for current accounting. These records are still process-local and do
not create a durable receiver store.

`close()` signals abort, clears watchdogs, closes HTTP connections and returns
that status; pending execution IDs still mean the host must check what happened.
Client request timeout stops waiting and never automatically retries or cancels
the remote side effect.

Defaults are a 30-second server task timeout, 500-millisecond cancellation grace,
35-second client timeout, 256-KiB request/result bounds and a 1-MiB client response
bound, including chunked and streamed responses. Estimated token/cost limits are
admission controls, not provider billing caps. Configure them through
`taskTimeoutMs`, `cancelGraceMs`, `maxRequests`, `maxTaskRecords`, `maxResultBytes`,
`maxTokens`, `maxCostCents`, and client `timeoutMs` / `maxResponseBytes`.

The client permits HTTPS and loopback HTTP only. Credentials are restricted to
the configured origin; foreign Agent Card endpoints and HTTP redirects are
rejected. The server binds to loopback by default. An explicit non-loopback bind
requires an HTTPS `publicUrl` behind a host-managed TLS reverse proxy. No public
deployment or account configuration happens when importing this package.

## Why this dependency

BUAP's active runtime is JavaScript, so the official JS SDK avoids introducing
a Python process simply to carry a handoff. The
[`hybroai/a2a-adapter`](https://github.com/hybroai/a2a-adapter) project remains a
useful optional Python interoperability peer; it is not vendored or silently
installed. Both projects declare Apache-2.0 licenses. This adapter uses public
SDK APIs; it does not copy either project's runtime implementation.

The package is private and currently runs from the BUAP checkout because it
composes the sibling Agent Profile/Mission Control source. It is not published
to npm. The test suite uses real loopback HTTP and the installed official SDK;
it requires no external model or platform credentials.
