# @prismtek/buap-mission-control

**Persistent, evidence-gated mission plans for BUAP agents** — a dependency-free orchestration *policy* layer around the existing `@prismtek/buap-agent-profile` runtime.

Mission Control **does not** spawn workers, install agents, operate an LLM, talk to MCP/A2A, execute tools, write a database or authorize previously denied actions. A real host (Hermes, Codex, Work, Claude, local runner, etc.) supplies and separately verifies those capabilities.

The core stays in memory. The optional `./file-store` export now saves and restores the existing paired checkpoint on a local filesystem. It does not start or retry work.

## What it adds

| Capability | What actually happens |
|---|---|
| Dependency DAG | Steps only become ready when every prerequisite is completed |
| Verified tools | Required capabilities must be declared and **connected** in AgentProfileRuntime |
| Least privilege | First-match profile action policy controls each step; `ask` and `deny` do not become `allow` |
| Safe side effects | `inspectToolAction` asks before mutating actions or operations involving untrusted content |
| Token / cost budget | Each started step reserves tokens and integer cents from a mission-wide budget |
| Parallelism | Mission limits active reservations independently of host task concurrency |
| Evidence gate | Completion requires a result reference and every required check with evidence |
| Hash-bound restore | Snapshots bind to the exact mission and Agent Profile; audit records have SHA-256 chaining, and receipts, reservations and measured totals must agree with runtime tasks |
| Failed-work accounting | Measured usage is charged even when work fails; unknown usage remains reserved until reconciled |
| Optional disk recovery | Atomic paired checkpoints, revision compare-and-swap and exclusive writer locks prevent partial saves and lost concurrent writes |
| Handoffs | Typed portable envelopes carry mission hash, scope, sources, checks and limits |

**Limitations:** estimates cannot actually cap spending at the model provider; hosts must enforce provider quotas. SHA-256 event chaining detects accidental mutations but is not a signature or secure append-only log; protect persisted snapshots with filesystem/database permissions or signed receipts. A handoff is BUAP-native and is **not** an A2A protocol implementation.

## Minimal usage

```js
import { AgentProfileRuntime } from "@prismtek/buap-agent-profile";
import { MissionControl } from "@prismtek/buap-mission-control";

const runtime = new AgentProfileRuntime(compiledProfile);
// The real host must first prove the connector works, then bind it.
runtime.bindCapability("github", { evidence_ref: "connector:github:probed" });

const plan = {
  id: "fix-bug",
  title: "Fix and validate",
  budget: { max_tokens: 20000, max_cost_cents: 100, max_parallel: 1 },
  steps: [
    { id: "inspect", title: "Inspect the bug", action: "repo.read",
      capabilities: ["github"], depends_on: [], checks: ["root-cause"],
      estimated_tokens: 4000, estimated_cost_cents: 10 },
    { id: "verify", title: "Run independent validation", action: "repo.read",
      capabilities: ["github"], depends_on: ["inspect"], checks: ["tests"],
      estimated_tokens: 8000, estimated_cost_cents: 25 }
  ]
};

const mission = new MissionControl(runtime, plan);
const claim = mission.begin("inspect"); // Only claims; NO tools run here.
if (claim.started) {
  // Real executor performs work in an approved sandbox.
  mission.complete("inspect", {
    result_ref: "github:commit-sha",
    checks: [{ name: "root-cause", status: "pass", evidence_ref: "report:123" }],
    usage: { tokens: 1800, cost_cents: 4 },
    sources: ["github:file:src/bug.ts"]
  });
}
console.log(mission.report());
// Persist runtime.snapshot() AND mission.snapshot() together,
// restore both before starting new work.
```

**Important:** An approval-gated `ask` rule stays blocked until the actual host handles approval; Mission Control does not invent an approval bypass. Use `preapproved` only for existing `preapproved` action rules after verifying the scope of explicit user consent.

## Recovery and idempotency

A step is claimed once, bounded by the mission and agent concurrency limits, and `begin()` rejects a second claim for an in-progress task. On restart, restore the **exact corresponding** Agent Profile snapshot first, then the Mission Control snapshot. The state check rejects mismatched profile/plan hashes, task statuses, missing completion evidence, missing reservations, inconsistent usage totals and audit alterations. Persist both together through the host's transactional storage or the optional file store below. Before retrying any external action after a crash, reconcile the remote system using idempotency keys or read-only status checks; no automatic retry is performed.

If an estimate exceeds the budget, the step stays unstarted. Actual usage may exceed reserved estimates; that overrun is reported in `spent` and constrains subsequent steps. A provider-level quota is still required for a hard spending limit.

### Failed work still consumes resources

`fail(id, { reason, usage })` records measured usage just as successful completion does. If the host cannot obtain actual usage, omit `usage`: the step becomes failed, its estimate remains in `pending_usage`, and new starts return `usage_reconciliation_required`. `spent` continues to contain only measured totals. After checking the provider or executor, call:

```js
mission.reconcileFailureUsage("inspect", {
  usage: { tokens: 800, cost_cents: 4 },
  evidence_ref: "provider:request:42"
});
```

Explicit zero usage is valid when the host verifies no billable work happened. Old v1 snapshots with failed tasks and no usage records remain readable; those failures require reconciliation instead of being treated as free. This intentionally changes the earlier behavior that silently refunded every failed attempt.

### Durable local checkpoints

```js
import path from "node:path";
import { FileMissionStore } from "@prismtek/buap-mission-control/file-store";

const store = new FileMissionStore(path.resolve("state/mission.json"));
let checkpoint = await store.save(mission, { expectedRevision: null }); // Create only; revision 0.

const claim = mission.begin("inspect");
if (claim.started) {
  checkpoint = await store.save(mission, { expectedRevision: checkpoint.revision });
  // Only now run the authorized host action. Persist the actual result and
  // measured usage with mission.complete()/fail(), then save the next revision.
}
```

For recovery, construct a fresh MissionControl with the same profile and plan, then call `await store.restore(mission, { minimumRevision })`. The result includes `revision`, `diagnosis` and `disconnected_capabilities`. Active tasks remain in progress and appear in `diagnosis.requires_reconciliation`; they are never rerun by the store. All restored capability bindings are disconnected because saved evidence does not prove current connectivity. Probe the actual host tools before rebinding them and starting new work. Completed tasks retain their receipts and remain terminal.

`read({ minimumRevision, profileHash, missionHash })` returns the verified checkpoint, or `null` if absent, for hosts with their own restoration flow. `save()` requires `expectedRevision: null` for first creation or the exact current integer revision for an update. A concurrent or stale writer fails without overwriting the current file. The store uses a private temporary file, file sync, atomic rename, and directory sync where supported; checkpoints are created with mode `0600` on POSIX systems. It rejects oversized or corrupt checkpoints.

Use a trusted local directory, one file per runtime/mission pair, and a filesystem supporting exclusive creation and atomic rename. Hosts sharing one AgentProfileRuntime across several missions need a transaction encompassing all their mission state. This is not a distributed locking service. A lock left after a process crash is preserved: first establish that the writer has stopped and inspect the checkpoint, then explicitly remove the stale `.lock`. If a save fails after rename, read the checkpoint before retrying; the write may already have committed. Revisions and checksums do not protect against a malicious operator rolling storage back; keep an external minimum revision if that threat matters.

## Tests

```sh
node --test packages/buap-mission-control/test/*.test.mjs
node --test packages/buap-agent-profile/test/*.test.mjs
```

See [the agentic runbook](../../runbooks/agentic-mission-control.md) and [typed handoff contract](../../contracts/prismtek-agent-handoff-v1.md).

## Advance one authorized read-only step

Use `advanceMission` from `@prismtek/buap-mission-control/advance` with the
existing `MissionControl` instance and `FileMissionStore`.

```js
const next = await advanceMission(mission, {
  store,
  expectedRevision: checkpoint?.revision ?? null,
  scope: "Verify the current checkout",
  sources: ["git:source:123"],
  routes: [{
    action: "test.run", capability: "local-test", available: true, sideEffect: false,
    execute: runAndVerifyTests, // Host callback returning result_ref, checks, usage and optional sources.
  }],
});
```

Static `scope` and `sources` describe one step, so they are used only when exactly
one step is ready or `stepId` names the step to advance; otherwise the call returns
`blocked` with reason `ambiguous_context`. To let the call pick among several ready
steps, pass `context: step => ({ scope, sources })` instead. Optional `timeoutMs`
fails a hung executor as `executor_timeout` and aborts the `signal` passed as the
callback's second argument. A thrown executor error persists as `executor_error`
and the result reports only its `error_name`.

Register routes and establish availability through the host. Within each ready
step, the first available, permitted read-only route wins. Keep the model provider
pinned in the host configuration. The callback receives the existing typed
handoff with only the step's source references, required checks and budget.
Select references within the existing knowledge namespace before dispatch.
If a model is involved, use its response as input to host execution and verification.
Only the host callback supplies completion evidence and measured usage.

An `advanced` result includes the persisted receipt and checkpoint revision.
The host can call again using that revision until it receives `completed`,
`blocked`, `failed` or `reconcile`. Restore before continuing after interruption
and re-probe capabilities. When a checkpoint write throws, read the store and
reconcile before calling again. A failed handler never selects a different route.
Keep approval-gated actions and writes on their existing host execution path.

The [connected smoke test](../../docs/connected-execution.md) uses this path with
authenticated A2A and a verified MCP tool. It requires no model.
