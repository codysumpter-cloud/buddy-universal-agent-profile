import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentProfileRuntime } from "../../buap-agent-profile/src/index.mjs";
import { MissionControl } from "../src/index.mjs";
import { FileMissionStore } from "../src/file-store.mjs";

const profile = {
  schema: "prismtek-agent-profile-v1", id: "persistent-agent", display_name: "Persistent Agent",
  relationship_role: "buddy", kind: "primary", mission: "Verify changes",
  goals: ["Ship"], responsibilities: ["Review"], identity: { name_source: "user" },
  memory: { namespace: "agents/persistent", shared_context: [], write_scopes: [] },
  execution: { preferred_targets: ["local"], background_allowed: false, max_concurrent_tasks: 1 },
  capabilities: { required: [], optional: ["local-test"], denied: [] },
  autonomy: { proactive_research: false, create_tasks: false, schedule_tasks: false },
  action_rules: [{ match: "test.run", behavior: "allow" }], channels: ["local"], schedules: [],
};
const manifest = {
  id: "disk-recovery", title: "Persist real work", budget: { max_tokens: 1000, max_cost_cents: 10, max_parallel: 1 },
  steps: [{ id: "verify", title: "Run tests", action: "test.run", depends_on: [], capabilities: ["local-test"],
    checks: ["tests"], estimated_tokens: 100, estimated_cost_cents: 1 }],
};
function make() {
  const agent = new AgentProfileRuntime(profile);
  agent.bindCapability("local-test", { evidence_ref: "test:host-probe" });
  return new MissionControl(agent, manifest);
}
async function disk(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "buap-checkpoint-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "mission.json"), store: new FileMissionStore(path.join(dir, "mission.json")) };
}

test("paired state survives a real disk roundtrip, with active work requiring reconciliation", async t => {
  const { file, store } = await disk(t);
  assert.equal(await store.read(), null);
  const mission = make();
  mission.begin("verify");
  const saved = await store.save(mission, { expectedRevision: null });
  assert.equal(saved.revision, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), saved);
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const resumed = make();
  const restored = await new FileMissionStore(file).restore(resumed);
  assert.equal(resumed.status("verify"), "in_progress");
  assert.deepEqual(restored.diagnosis.requires_reconciliation, ["verify"]);
  assert.deepEqual(restored.disconnected_capabilities, ["local-test"]);
  assert.deepEqual(resumed.runtime.capabilityReport().connected, []);
  assert.equal(resumed.begin("verify").decision, "already_claimed");
  assert.equal(resumed.report().receipts.length, 0);
});

test("completed evidence and measured usage reload without reopening the task", async t => {
  const { store } = await disk(t);
  const mission = make();
  await store.save(mission, { expectedRevision: null });
  mission.begin("verify");
  mission.complete("verify", { result_ref: "test:run:123", checks: [{ name: "tests", status: "pass", evidence_ref: "artifact:log:123" }],
    usage: { tokens: 40, cost_cents: 1 }, sources: ["git:source:123"] });
  await store.save(mission, { expectedRevision: 0 });
  const resumed = make();
  const result = await store.restore(resumed, { minimumRevision: 1 });
  assert.equal(result.revision, 1);
  assert.equal(result.diagnosis.health, "completed");
  assert.deepEqual(resumed.snapshot().receipts.verify, mission.snapshot().receipts.verify);
  assert.deepEqual(resumed.report().spent, { tokens: 40, cost_cents: 1 });
  assert.equal(resumed.begin("verify").decision, "already_claimed");
  await assert.rejects(store.read({ minimumRevision: 2 }), /revision/);
});

test("independent concurrent writers cannot overwrite the same expected revision", async t => {
  const { file, store } = await disk(t);
  const mission = make();
  await store.save(mission, { expectedRevision: null });
  const results = await Promise.allSettled([
    new FileMissionStore(file).save(mission, { expectedRevision: 0 }),
    new FileMissionStore(file).save(mission, { expectedRevision: 0 }),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.filter(r => r.status === "rejected").length, 1);
  assert.match(results.find(r => r.status === "rejected").reason.message, /locked|revision conflict/);
  assert.equal((await store.read()).revision, 1);
  await assert.rejects(store.save(mission, { expectedRevision: 0 }), /revision conflict/);
  await assert.rejects(store.save(mission, { expectedRevision: null }), /revision conflict/);
  await assert.rejects(store.save(mission), /requires expectedRevision/);
});

test("failed writes preserve the last checkpoint and release their own lock", async t => {
  const { dir, file, store } = await disk(t);
  const mission = make();
  await store.save(mission, { expectedRevision: null });
  const before = await fs.readFile(file, "utf8");
  const limited = new FileMissionStore(file, { maxBytes: Buffer.byteLength(before) + 20 });
  mission.begin("verify");
  await assert.rejects(limited.save(mission, { expectedRevision: 0 }), /size limit/);
  assert.equal(await fs.readFile(file, "utf8"), before);
  assert.deepEqual(await fs.readdir(dir), ["mission.json"]);
  const saved = await store.save(mission, { expectedRevision: 0 });
  assert.equal(saved.revision, 1);
});

test("a crashed writer lock is preserved for explicit operator reconciliation", async t => {
  const { file, store } = await disk(t);
  const mission = make();
  await store.save(mission, { expectedRevision: null });
  const marker = JSON.stringify({ pid: -1, created_at: "2000-01-01T00:00:00Z" });
  await fs.writeFile(file + ".lock", marker);
  await assert.rejects(store.save(mission, { expectedRevision: 0 }), /locked/);
  assert.equal(await fs.readFile(file + ".lock", "utf8"), marker);
  assert.equal((await store.read()).revision, 0);
});

test("corrupt checkpoints are rejected without changing a live mission", async t => {
  const { file, store } = await disk(t);
  const mission = make();
  await store.save(mission, { expectedRevision: null });
  const original = JSON.stringify([mission.runtime.snapshot(), mission.snapshot()]);
  const tampered = await store.read();
  tampered.agent.agent_id = "different-agent";
  await fs.writeFile(file, JSON.stringify(tampered));
  await assert.rejects(store.restore(mission), /checksum/);
  assert.equal(JSON.stringify([mission.runtime.snapshot(), mission.snapshot()]), original);
  await fs.writeFile(file, '{"truncated":');
  await assert.rejects(store.read(), SyntaxError);
  assert.equal(JSON.stringify([mission.runtime.snapshot(), mission.snapshot()]), original);
});

test("unknown failed usage remains reserved across process-state restoration", async t => {
  const { store } = await disk(t);
  const mission = make();
  mission.begin("verify");
  mission.fail("verify", { reason: "provider_disconnected" });
  await store.save(mission, { expectedRevision: null });
  const resumed = make();
  const { diagnosis } = await store.restore(resumed);
  assert.deepEqual(diagnosis.requires_usage_reconciliation, ["verify"]);
  assert.equal(diagnosis.health, "needs_attention");
  assert.deepEqual(resumed.remainingBudget(), { tokens: 900, cost_cents: 9 });
  resumed.reconcileFailureUsage("verify", { usage: { tokens: 75, cost_cents: 1 }, evidence_ref: "provider:billing:42" });
  await store.save(resumed, { expectedRevision: 0 });
  const reread = make();
  await store.restore(reread);
  assert.deepEqual(reread.report().spent, { tokens: 75, cost_cents: 1 });
  assert.deepEqual(reread.report().pending_usage, {});
});

import { advanceMission } from "../src/advance.mjs";

test("configured route priority and compact handoff are independent of executor model", async t => {
  for (const [executor, tokens] of [["structured-fixture", 12], ["text-fixture", 27]]) {
    const { store } = await disk(t);
    const mission = make();
    const route = { action: "test.run", capability: "local-test", available: true, sideEffect: false };
    let calls = 0;
    const routes = [
      { ...route, available: false, execute: () => assert.fail("unavailable executor") },
      { ...route, sideEffect: true, execute: () => assert.fail("external write") },
      { ...route, untrustedSource: true, execute: () => assert.fail("untrusted source") },
      { ...route, capability: "unverified", execute: () => assert.fail("unverified tool") },
      { ...route, async execute(handoff) {
        calls++;
        assert.equal((await store.read()).agent.tasks[0].status, "in_progress");
        assert.equal(handoff.from_agent, profile.id);
        assert.deepEqual(handoff.source_refs, ["source:selected"]);
        assert.deepEqual(handoff.required_checks, ["tests"]);
        assert.equal(handoff.limits.tokens, 100);
        assert.equal(handoff.steps, undefined);
        return {
          result_ref: `fixture:${executor}`,
          checks: [{ name: "tests", status: "pass", evidence_ref: "fixture:verified" }],
          usage: { tokens, cost_cents: 0 },
        };
      } },
      { ...route, execute: () => assert.fail("must not switch executors") },
    ];
    const input = { store, routes, scope: "Verify one test", sources: ["source:selected"] };
    const advanced = await advanceMission(mission, { ...input, expectedRevision: null });
    assert.equal(advanced.status, "advanced");
    assert.equal(advanced.receipt.usage.tokens, tokens);

    const resumed = make();
    const { revision } = await store.restore(resumed);
    assert.equal((await advanceMission(resumed, { ...input, expectedRevision: revision })).status, "completed");
    assert.equal(calls, 1);
  }
});

test("approval-gated and denied actions never call the executor", async t => {
  for (const behavior of ["ask", "deny"]) {
    const { store } = await disk(t);
    const runtime = new AgentProfileRuntime({
      ...profile, action_rules: [{ match: "test.run", behavior }],
    });
    runtime.bindCapability("local-test", { evidence_ref: "test:host-probe" });
    const mission = new MissionControl(runtime, manifest);
    const result = await advanceMission(mission, {
      store, expectedRevision: null, scope: "Verify", routes: [{
        action: "test.run", capability: "local-test", available: true, sideEffect: false,
        execute: () => assert.fail("authorization was bypassed"),
      }],
    });
    assert.equal(result.status, "blocked");
    assert.equal(await store.read(), null);
  }
});

test("a success claim without evidence persists a failure and never tries another route", async t => {
  const { store } = await disk(t);
  const mission = make();
  const route = { action: "test.run", capability: "local-test", available: true, sideEffect: false };
  const input = { store, scope: "Verify", routes: [
    { ...route, execute: () => ({ result_ref: "looks-done" }) },
    { ...route, execute: () => assert.fail("executor switched after failure") },
  ] };
  const result = await advanceMission(mission, { ...input, expectedRevision: null });
  assert.equal(result.failure, "invalid_execution_evidence");
  const resumed = make();
  const { revision } = await store.restore(resumed);
  assert.equal((await advanceMission(resumed, { ...input, expectedRevision: revision })).status, "reconcile");
  assert.deepEqual(resumed.snapshot().receipts, {});
});

test("an interrupted claim is reconciled and stale writers cannot dispatch", async t => {
  const { store } = await disk(t);
  const mission = make();
  mission.begin("verify");
  await store.save(mission, { expectedRevision: null });
  const resumed = make();
  const { revision } = await store.restore(resumed);
  const input = { store, scope: "Verify", routes: [{
    action: "test.run", capability: "local-test", available: true, sideEffect: false,
    execute: () => assert.fail("interrupted action was replayed"),
  }] };
  await assert.rejects(advanceMission(make(), { ...input, expectedRevision: null }), /checkpoint conflict/);
  await assert.rejects(advanceMission(make(), { ...input, expectedRevision: revision }), /checkpoint conflict/);
  assert.equal((await advanceMission(resumed, { ...input, expectedRevision: revision })).status, "reconcile");
});

const twoStepProfile = {
  ...profile,
  capabilities: { required: [], optional: ["local-test", "repo-read"], denied: [] },
  action_rules: [{ match: "test.run", behavior: "allow" }, { match: "repo.read", behavior: "allow" }],
};
const twoStepManifest = {
  id: "two-ready", title: "Two independent steps", budget: { max_tokens: 1000, max_cost_cents: 10, max_parallel: 1 },
  steps: [
    { id: "verify", title: "Run tests", action: "test.run", depends_on: [], capabilities: ["local-test"],
      checks: ["tests"], estimated_tokens: 100, estimated_cost_cents: 1 },
    { id: "read", title: "Read repo", action: "repo.read", depends_on: [], capabilities: ["repo-read"],
      checks: ["read"], estimated_tokens: 100, estimated_cost_cents: 1 },
  ],
};
function makeTwoStep() {
  const agent = new AgentProfileRuntime(twoStepProfile);
  agent.bindCapability("local-test", { evidence_ref: "test:probe" });
  agent.bindCapability("repo-read", { evidence_ref: "test:probe2" });
  return new MissionControl(agent, twoStepManifest);
}
const pass = name => ({ result_ref: `fixture:${name}`, checks: [{ name, status: "pass", evidence_ref: "fixture:ok" }],
  usage: { tokens: 1, cost_cents: 0 } });

test("static scope and sources never reach a different ready step", async t => {
  const { store } = await disk(t);
  const result = await advanceMission(makeTwoStep(), {
    store, expectedRevision: null, scope: "Run the checkout tests", sources: ["git:tests-only"],
    routes: [
      { action: "test.run", capability: "local-test", available: false, sideEffect: false, execute: () => ({}) },
      { action: "repo.read", capability: "repo-read", available: true, sideEffect: false,
        execute: () => assert.fail("another step's context was dispatched") },
    ],
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "ambiguous_context");
  assert.equal(await store.read(), null);
});

test("stepId and per-step context dispatch only the matching step's sources", async t => {
  const routes = seen => [
    { action: "test.run", capability: "local-test", available: false, sideEffect: false, execute: () => ({}) },
    { action: "repo.read", capability: "repo-read", available: true, sideEffect: false,
      execute(handoff) { seen.push(handoff); return pass("read"); } },
  ];
  {
    const { store } = await disk(t);
    const seen = [];
    const result = await advanceMission(makeTwoStep(), {
      store, expectedRevision: null, stepId: "verify", scope: "Run the checkout tests", sources: ["git:tests-only"],
      routes: routes(seen),
    });
    assert.equal(result.status, "blocked");
    assert.deepEqual(result.unrouted_steps, ["verify"]);
    assert.equal(seen.length, 0);
  }
  {
    const { store } = await disk(t);
    const seen = [];
    const result = await advanceMission(makeTwoStep(), {
      store, expectedRevision: null, routes: routes(seen),
      context: step => ({ scope: `Do ${step.id}`, sources: [`git:${step.id}-only`] }),
    });
    assert.equal(result.status, "advanced");
    assert.equal(result.step, "read");
    assert.equal(seen[0].scope, "Do read");
    assert.deepEqual(seen[0].source_refs, ["git:read-only"]);
  }
});

test("missing routes block instead of throwing", async t => {
  const { store } = await disk(t);
  const result = await advanceMission(make(), { store, expectedRevision: null, scope: "Verify" });
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.unrouted_steps, ["verify"]);
});

test("executor errors keep a sanitized name and hung executors time out", async t => {
  const route = { action: "test.run", capability: "local-test", available: true, sideEffect: false };
  {
    const { store } = await disk(t);
    const result = await advanceMission(make(), { store, expectedRevision: null, scope: "Verify", routes: [
      { ...route, execute: () => { throw new RangeError("secret path /home/x"); } },
    ] });
    assert.equal(result.failure, "executor_error");
    assert.equal(result.error_name, "RangeError");
    assert(!JSON.stringify(await store.read()).includes("secret path"));
  }
  {
    const { store } = await disk(t);
    let aborted = false;
    const result = await advanceMission(make(), { store, expectedRevision: null, scope: "Verify", timeoutMs: 20,
      routes: [{ ...route, execute: (_handoff, { signal }) => new Promise(() => {
        signal.addEventListener("abort", () => { aborted = true; });
      }) }] });
    assert.equal(result.status, "failed");
    assert.equal(result.failure, "executor_timeout");
    assert.equal(aborted, true);
    const resumed = make();
    await store.restore(resumed);
    assert.equal(resumed.status("verify"), "failed");
  }
});
