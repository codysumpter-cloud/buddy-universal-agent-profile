import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { AgentProfileRuntime } from "../../buap-agent-profile/src/index.mjs";
import { createHandoff } from "../../buap-mission-control/src/index.mjs";
import { BUAP_A2A_EXTENSION, createA2ABridge, createA2AClient, handoffMessage, readA2AResult } from "../src/index.mjs";
import { FileA2AReplayStore } from "../src/replay-store.mjs";

function runtime(behavior = "allow", bind = true) {
  const instance = new AgentProfileRuntime({
    schema: "prismtek-agent-profile-v1", id: "verifier", display_name: "Verifier", relationship_role: "buddy", kind: "specialist",
    mission: "Verify one authorized input", goals: ["Evidence"], responsibilities: ["Verify"], identity: { name_source: "user" },
    model: { strategy: "host_default" }, memory: { namespace: "agents/verifier", shared_context: [], write_scopes: [], proactive_learning: false },
    execution: { preferred_targets: ["local_computer"], background_allowed: false, max_concurrent_tasks: 1 },
    capabilities: { required: [], optional: ["files"], denied: [] },
    autonomy: { proactive_research: false, create_tasks: false, schedule_tasks: false },
    action_rules: [{ match: "file.verify", behavior }], channels: ["cli"], schedules: [],
  });
  if (bind) instance.bindCapability("files", { evidence_ref: "test:fixture-available" });
  return instance;
}
function envelope(id = "one") {
  const manifest = { id: "test-plan", title: "Verify fixture", budget: { max_tokens: 0, max_cost_cents: 0, max_parallel: 1 },
    steps: [{ id: "check", title: "Check fixture", action: "file.verify", capabilities: ["files"], checks: ["bytes"], depends_on: [],
      estimated_tokens: 0, estimated_cost_cents: 0 }] };
  return { manifest, handoff: createHandoff(runtime(), manifest, "check", { scope: "fixture", requestId: id, sources: ["fixture:known"] }) };
}
function evidence() {
  return { result_ref: "sha256:fixture-digest", checks: [{ name: "bytes", status: "pass", evidence_ref: "sha256:fixture-digest" }],
    usage: { tokens: 0, cost_cents: 0 }, sources: ["fixture:known"], output: { checked: true } };
}
async function setup(t, options = {}) {
  const receiver = options.runtime ?? runtime();
  const token = randomBytes(32).toString("hex");
  let calls = 0;
  const bridge = createA2ABridge({ runtime: receiver, token, principalId: "test-host",
    authorize: ({ principal, handoff }) => principal.id === "test-host" && handoff.scope === "fixture",
    handlers: { "file.verify": async () => { calls++; return evidence(); } }, ...options });
  const { url } = await bridge.listen();
  t.after(() => bridge.close());
  const client = await createA2AClient({ url, token });
  return { receiver, token, bridge, client, url, calls: () => calls };
}
const streamOptions = { serviceParameters: { "A2A-Extensions": BUAP_A2A_EXTENSION } };

test("official SDK discovers, executes, receives evidence, and reads persisted task over HTTP", async t => {
  const s = await setup(t);
  assert.equal(s.client.sdk.protocolVersion, "1.0");
  assert.ok(s.client.card.capabilities.extensions.some(x => x.uri === BUAP_A2A_EXTENSION));
  const result = await s.client.send(envelope());
  assert.equal(result.status, "completed");
  assert.deepEqual(result.receipt.checks, evidence().checks);
  assert.deepEqual(result.output, { checked: true });
  assert.equal(s.calls(), 1);
  assert.equal(s.receiver.snapshot().tasks[0].status, "completed");
  assert.equal(readA2AResult(await s.client.get(result.taskId)).status, "completed");
});


test("durable replay survives a bridge restart and never reruns the external handler", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "buap-a2a-bridge-restart-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, "replay.json");
  const first = await setup(t, { replayStore: new FileA2AReplayStore(filename) });
  const data = envelope("durable-restart");
  const original = await first.client.send(data);
  assert.equal(original.status, "completed");
  assert.equal(first.calls(), 1);
  assert.equal(first.bridge.status().durable_replay, true);
  await first.bridge.close();

  const restoredRuntime = new AgentProfileRuntime(first.receiver.profile, first.receiver.snapshot());
  const second = await setup(t, {
    runtime: restoredRuntime,
    replayStore: new FileA2AReplayStore(filename),
    handlers: { "file.verify": async () => { throw new Error("must not execute after replay"); } },
  });
  const replay = await second.client.send(data);
  assert.equal(replay.status, "completed");
  assert.equal(replay.replayed, true);
  assert.equal(replay.execution_id, original.execution_id);
  assert.deepEqual(replay.receipt.checks, original.receipt.checks);
  assert.equal(second.calls(), 0);
});


test("crash-left in-progress requests require reconciliation and are never automatically retried", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "buap-a2a-crash-reconcile-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, "replay.json");
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const first = await setup(t, {
    replayStore: new FileA2AReplayStore(filename),
    taskTimeoutMs: 60_000,
    handlers: { "file.verify": async () => { entered(); await new Promise(() => {}); } },
  });
  const data = envelope("crashed-request");
  const pending = first.client.send(data).catch(() => null);
  await started;
  const checkpoint = await first.bridge.inspectPersistedRequest("crashed-request");
  assert.equal(checkpoint.mission.mission_id.startsWith("a2a-"), true);
  assert.equal(checkpoint.runtime.tasks[0].status, "in_progress");
  await first.bridge.close();
  await pending;

  const restoredRuntime = new AgentProfileRuntime(first.receiver.profile, first.receiver.snapshot());
  const second = await setup(t, {
    runtime: restoredRuntime,
    replayStore: new FileA2AReplayStore(filename),
    handlers: { "file.verify": async () => { throw new Error("must not retry uncertain side effect"); } },
  });
  const result = await second.client.send(data);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "receiver_execution_reconciliation_required");
  assert.equal(result.reconciliation_required, true);
  assert.equal(second.calls(), 0);
});

test("real SDK streaming sends submitted, working, artifact and terminal status", async t => {
  const s = await setup(t);
  const events = [];
  for await (const event of s.client.sdk.sendMessageStream(handoffMessage(envelope()), streamOptions)) events.push(event.payload);
  assert.equal(events[0].$case, "task");
  assert.ok(events.some(x => x.$case === "artifactUpdate"));
  assert.equal(events.at(-1).$case, "statusUpdate");
  assert.equal(s.calls(), 1);
});

test("bad bearer credentials cannot discover or execute", async t => {
  const s = await setup(t);
  assert.equal((await fetch(`${s.url}.well-known/agent-card.json`)).status, 401);
  assert.equal((await fetch(s.url, { method: "POST", headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" }, body: "{}" })).status, 401);
  await assert.rejects(createA2AClient({ url: s.url, token: "z".repeat(32) }), /401/);
  assert.equal(s.calls(), 0);
});

for (const [name, options, reason] of [
  ["deny", { runtime: runtime("deny") }, "receiver_deny"],
  ["ask", { runtime: runtime("ask") }, "receiver_ask"],
  ["preapproval missing", { runtime: runtime("preapproved") }, "receiver_ask"],
  ["capability unbound", { runtime: runtime("allow", false) }, "receiver_missing_capabilities"],
  ["host scope denied", { authorize: () => false }, "receiver_scope_denied"],
]) {
  test(`${name}: sender allow never grants receiver authority`, async t => {
    const s = await setup(t, options);
    const data = envelope();
    data.handoff.authorization = { action: "file.verify", decision: "allow", preapproved: true };
    const result = await s.client.send(data);
    assert.equal(result.status, "rejected");
    assert.equal(result.reason, reason);
    assert.equal(s.calls(), 0);
  });
}

test("manifest hash or selected step tampering cannot reach the host", async t => {
  const s = await setup(t);
  for (const change of [data => { data.manifest.title = "tampered"; }, data => { data.handoff.action = "file.delete"; }, data => { data.handoff.required_checks = []; }]) {
    const data = envelope(); change(data);
    const result = await s.client.send(data);
    assert.equal(result.status, "rejected");
    assert.equal(result.reason, "invalid_handoff_or_context");
  }
  assert.equal(s.calls(), 0);
});

test("missing passing checks fails instead of manufacturing a completed receipt", async t => {
  const s = await setup(t, { handlers: { "file.verify": async () => ({ ...evidence(), checks: [] }) } });
  const result = await s.client.send(envelope());
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "handler_or_evidence_failed");
  assert.equal(s.receiver.snapshot().tasks[0].status, "failed");
});

test("concurrent retries execute once; changed payload under the same key fails closed", async t => {
  let calls = 0;
  const s = await setup(t, { handlers: { "file.verify": async () => { calls++; await new Promise(r => setTimeout(r, 25)); return evidence(); } } });
  const data = envelope();
  const [a, b] = await Promise.all([s.client.send(data), s.client.send(data)]);
  assert.equal(a.status, "completed"); assert.equal(b.status, "completed");
  assert.equal(calls, 1);
  assert.equal(a.execution_id, b.execution_id);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  const changed = envelope(); changed.handoff.scope = "different-scope";
  const rejected = await s.client.send(changed);
  assert.equal(rejected.reason, "request_id_conflict");
  assert.equal(calls, 1);
});

test("replay capacity fails closed without forgetting earlier request identities", async t => {
  const s = await setup(t, { maxRequests: 1 });
  assert.equal((await s.client.send(envelope("one"))).status, "completed");
  assert.equal((await s.client.send(envelope("two"))).reason, "replay_capacity_reached");
  assert.equal((await s.client.send(envelope("one"))).replayed, true);
  assert.equal(s.calls(), 1);
});

test("cancellation is confirmed only after a cooperative host handler settles", async t => {
  let entered;
  const started = new Promise(r => { entered = r; });
  const s = await setup(t, { handlers: { "file.verify": async ({ signal }) => {
    entered();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return evidence();
  } } });
  const stream = s.client.sdk.sendMessageStream(handoffMessage(envelope()), streamOptions);
  const first = await stream.next();
  const taskId = first.value.payload.value.id;
  await started;
  const cancel = s.client.cancel(taskId);
  const events = [];
  for await (const event of stream) events.push(event.payload);
  const canceled = await cancel;
  assert.equal(readA2AResult(canceled).status, "canceled");
  assert.equal(s.bridge.status().pending_execution_ids.length, 0);
  assert.notEqual(s.receiver.snapshot().tasks[0].status, "completed");
});

test("a host ignoring abort is not reported stopped and keeps its receiver claim", async t => {
  let release, entered;
  const started = new Promise(r => { entered = r; });
  const s = await setup(t, { cancelGraceMs: 15, taskTimeoutMs: 500,
    handlers: { "file.verify": async () => { entered(); await new Promise(r => { release = r; }); return evidence(); } } });
  const stream = s.client.sdk.sendMessageStream(handoffMessage(envelope()), streamOptions);
  const first = await stream.next();
  const taskId = first.value.payload.value.id;
  await started;
  await assert.rejects(s.client.cancel(taskId), /unconfirmed|cancel/i);
  assert.equal(s.receiver.snapshot().tasks[0].status, "in_progress");
  assert.deepEqual(s.bridge.status().pending_execution_ids, [taskId]);
  release();
  for await (const _event of stream) { /* Drain the terminal event. */ }
  assert.equal(readA2AResult(await s.client.get(taskId)).status, "canceled");
});

test("deadline reports stop_unconfirmed while execution remains outstanding", async t => {
  let release;
  const s = await setup(t, { taskTimeoutMs: 20, cancelGraceMs: 10,
    handlers: { "file.verify": async () => { await new Promise(r => { release = r; }); return evidence(); } } });
  const result = await s.client.send(envelope());
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "execution_stop_unconfirmed");
  assert.equal(result.reconciliation_required, true);
  assert.equal(s.receiver.snapshot().tasks[0].status, "in_progress");
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.bridge.status().pending_execution_ids.length, 0);
});

test("client rejects insecure destinations and card-directed credential forwarding", async t => {
  const s = await setup(t);
  for (const url of ["http://example.com/", "https://user:pass@example.com/", "https://example.com/?token=x"]) {
    await assert.rejects(createA2AClient({ url, token: s.token }), /requires HTTPS/);
  }
  const card = await (await fetch(`${s.url}.well-known/agent-card.json`, { headers: { Authorization: `Bearer ${s.token}` } })).json();
  card.supportedInterfaces[0].url = "https://evil.example/";
  let requests = 0;
  await assert.rejects(createA2AClient({ url: s.url, token: s.token, fetchImpl: async () => {
    requests++; return new Response(JSON.stringify(card), { headers: { "Content-Type": "application/json" } });
  } }), /outside the configured origin/);
  assert.equal(requests, 1);
});

test("HTTP redirects never receive forwarded credentials", async t => {
  let destinationHits = 0;
  const destination = createServer((_req, res) => { destinationHits++; res.end("unexpected"); });
  const redirect = createServer((_req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${destination.address().port}/` }); res.end(); });
  await new Promise(r => destination.listen(0, "127.0.0.1", r));
  await new Promise(r => redirect.listen(0, "127.0.0.1", r));
  t.after(() => { destination.closeAllConnections(); destination.close(); redirect.closeAllConnections(); redirect.close(); });
  await assert.rejects(createA2AClient({ url: `http://127.0.0.1:${redirect.address().port}/`, token: randomBytes(32).toString("hex") }));
  assert.equal(destinationHits, 0);
});

test("client timeout stops waiting without automatically retrying execution", async t => {
  let release, calls = 0;
  const s = await setup(t, { handlers: { "file.verify": async () => { calls++; await new Promise(r => { release = r; }); return evidence(); } } });
  const client = await createA2AClient({ url: s.url, token: s.token, timeoutMs: 25 });
  await assert.rejects(client.send(envelope()), /timeout|abort/i);
  assert.equal(calls, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
});

test("client refuses a forged completion, mismatched handoff and missing checks", async t => {
  const s = await setup(t);
  const data = envelope();
  const result = await s.client.send(data);
  const original = await s.client.get(result.taskId);
  const corruptions = [
    task => { task.status.state = 5; },
    task => { task.artifacts[0].parts[0].content.value.request_id = "someone-else"; },
    task => { task.artifacts[0].parts[0].content.value.mission_sha256 = "0".repeat(64); },
    task => { task.artifacts[0].parts[0].content.value.receipt.checks = []; },
    task => { task.artifacts[0].parts[0].content.value.receipt.checks[0].evidence_ref = ""; },
    task => { task.artifacts.push(structuredClone(task.artifacts[0])); },
  ];
  for (const change of corruptions) {
    const task = structuredClone(original); change(task);
    assert.throws(() => readA2AResult(task, data), /outcome|handoff|evidence|status/);
  }
});

test("response limit bounds streamed bytes even when content-length is absent", async () => {
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(600))); },
    cancel() { canceled = true; },
  });
  await assert.rejects(createA2AClient({ url: "https://example.com/", token: "x".repeat(32), maxResponseBytes: 1024,
    fetchImpl: async () => new Response(body, { headers: { "Content-Type": "application/json" } }) }), /byte limit/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(canceled, true);
});

test("task storage capacity is claimed before the handler can execute", async t => {
  const s = await setup(t, { maxTaskRecords: 1 });
  assert.equal((await s.client.send(envelope("one"))).status, "completed");
  await assert.rejects(s.client.send(envelope("two")), /capacity|error/i);
  assert.equal(s.calls(), 1);
});

test("receiver bookkeeping errors resolve without leaking host errors or hanging", async t => {
  const receiver = runtime();
  receiver.failTask = () => { throw new Error("secret-host-credential"); };
  const s = await setup(t, { runtime: receiver, handlers: { "file.verify": async () => { throw new Error("secret-handler-credential"); } } });
  const result = await s.client.send(envelope());
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "receiver_state_reconciliation_required");
  assert.ok(!JSON.stringify(result).includes("secret"));
});

test("shutdown clears watchdogs and reports a still-running handler accurately", async t => {
  let entered;
  const started = new Promise(r => { entered = r; });
  const s = await setup(t, { taskTimeoutMs: 60_000, handlers: { "file.verify": async () => { entered(); await new Promise(() => {}); } } });
  const pending = s.client.send(envelope()).catch(() => null);
  await started;
  const status = await s.bridge.close();
  assert.equal(status.pending_execution_ids.length, 1);
  await pending;
  assert.equal(s.receiver.snapshot().tasks[0].status, "in_progress");
});

test("failed evidence retains measured usage and exposes only a copied receiver ledger", async t => {
  const usage = { tokens: 17, cost_cents: 3 };
  const s = await setup(t, { handlers: { "file.verify": async () => ({ ...evidence(), checks: [], usage }) } });
  const result = await s.client.send(envelope());
  assert.equal(result.status, "failed");
  assert.equal(result.reconciliation_required, false);
  const inspected = s.bridge.inspectRequest("one");
  assert.equal(inspected.runtime_task.status, "failed");
  assert.deepEqual(inspected.mission.spent, usage);
  assert.deepEqual(inspected.mission.pending_usage, {});
  assert.deepEqual(inspected.mission.failures.check.usage, usage);
  inspected.mission.spent.tokens = 999;
  inspected.manifest.steps[0].action = "account.delete";
  assert.deepEqual(s.bridge.inspectRequest("one").mission.spent, usage);
  assert.equal(s.bridge.inspectRequest("one").manifest.steps[0].action, "file.verify");
  assert.equal(s.bridge.inspectRequest("absent"), null);
  assert.throws(() => s.bridge.reconcileFailureUsage("one", { usage, evidence_ref: "meter:already-accounted" }), /not pending/);
});

test("host explicitly reconciles unknown failure usage with evidence without retrying", async t => {
  let calls = 0;
  const s = await setup(t, { handlers: { "file.verify": async () => { calls++; return { ...evidence(), checks: [], usage: { tokens: -1, cost_cents: 0 } }; } } });
  const result = await s.client.send(envelope());
  assert.equal(result.status, "failed");
  assert.equal(result.reconciliation_required, true);
  const before = s.bridge.inspectRequest("one");
  assert.equal(before.mission.failures.check.usage, null);
  assert.ok(Object.hasOwn(before.mission.pending_usage, "check"));
  assert.throws(() => s.bridge.reconcileFailureUsage("one", { usage: { tokens: 21, cost_cents: 4 } }), /evidence/);
  const after = s.bridge.reconcileFailureUsage("one", { usage: { tokens: 21, cost_cents: 4 }, evidence_ref: "provider-meter:run-1" });
  assert.deepEqual(after.mission.spent, { tokens: 21, cost_cents: 4 });
  assert.deepEqual(after.mission.pending_usage, {});
  assert.equal(after.mission.failures.check.evidence_ref, "provider-meter:run-1");
  assert.equal(after.runtime_task.status, "failed");
  const replay = await s.client.send(envelope());
  assert.equal(replay.status, "failed");
  assert.equal(replay.replayed, true);
  assert.equal(calls, 1);
});
