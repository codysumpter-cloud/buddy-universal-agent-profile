
import { createHash } from "node:crypto";

/**
 * BUAP Mission Control: durable, host-portable planning around AgentProfileRuntime.
 * This does not execute tools, spawn workers, persist files or approve actions.
 */
const STEP_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ZERO = "0".repeat(64);
const VERDICT = new Set(["pass", "fail", "unverified"]);

function clone(v) { return structuredClone(v); }
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
function hash(v) { return createHash("sha256").update(canonical(v)).digest("hex"); }
function nonempty(v) { return typeof v === "string" && v.trim().length > 0 && v.length <= 2048; }
function nat(v) { return Number.isSafeInteger(v) && v >= 0; }
function arrayUnique(v) { return Array.isArray(v) && new Set(v).size === v.length; }
function taskOf(runtime, id) { return runtime.snapshot().tasks.find(t => t.id === id) ?? null; }
function recordObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function ownValue(value, key) { return Object.hasOwn(value, key) ? value[key] : undefined; }
function validUsage(value) { return recordObject(value) && nat(value.tokens) && nat(value.cost_cents); }
function validateTimestamp(now) { if (Number.isNaN(new Date(now).getTime())) throw new Error("invalid mission timestamp"); }
function validReceipt(receipt, step) {
  return recordObject(receipt) && receipt.task_id === step.id && nonempty(receipt.result_ref) &&
    Array.isArray(receipt.checks) && receipt.checks.length === step.checks.length &&
    new Set(receipt.checks.map(c => c?.name)).size === step.checks.length &&
    receipt.checks.every(c => step.checks.includes(c?.name) && c.status === "pass" && nonempty(c.evidence_ref)) &&
    validUsage(receipt.usage) && arrayUnique(receipt.source_refs) && receipt.source_refs.length <= 32 &&
    receipt.source_refs.every(nonempty);
}

export function validateMission(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || !STEP_ID.test(manifest.id || "")) {
    throw new Error("mission requires kebab-case id");
  }
  if (!nonempty(manifest.title) || !Array.isArray(manifest.steps) ||
    manifest.steps.length === 0 || manifest.steps.length > 128) throw new Error("mission requires 1..128 steps and title");
  const budget = manifest.budget;
  if (!budget || !nat(budget.max_tokens) || !nat(budget.max_cost_cents) ||
    !Number.isInteger(budget.max_parallel) || budget.max_parallel < 1 || budget.max_parallel > 32) {
    throw new Error("mission requires bounded token, cents and concurrency budgets");
  }
  const byId = new Map();
  for (const step of manifest.steps) {
    if (!step || !STEP_ID.test(step.id || "") || !nonempty(step.title) || !nonempty(step.action) ||
      !arrayUnique(step.depends_on) || !arrayUnique(step.capabilities) ||
      step.capabilities.some(c => !nonempty(c)) || !nat(step.estimated_tokens) ||
      !nat(step.estimated_cost_cents) || !arrayUnique(step.checks) ||
      step.checks.some(c => !nonempty(c)) || step.checks.length === 0) {
      throw new Error("invalid mission step shape");
    }
    if (byId.has(step.id)) throw new Error("duplicate mission step id");
    byId.set(step.id, step);
  }
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error("mission dependency cycle");
    if (visited.has(id)) return;
    const step = byId.get(id);
    if (!step) throw new Error("unknown mission dependency");
    visiting.add(id);
    for (const dep of step.depends_on) {
      if (dep === id) throw new Error("mission self-dependency");
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of byId.keys()) visit(id);
  return true;
}

/** Evaluate an external tool invocation before offering it to the host. */
export function inspectToolAction(runtime, { action, capability, sideEffect = false, untrustedSource = false, preapproved = false } = {}) {
  if (!nonempty(action) || !nonempty(capability)) throw new Error("tool action and capability are required");
  const report = runtime.capabilityReport();
  if (report.denied.includes(capability)) return { decision: "deny", reason: "capability_denied" };
  if (!report.connected.includes(capability)) return { decision: "deny", reason: "capability_not_verified" };
  const policy = runtime.authorizeAction(action, { preapproved });
  if (policy.decision !== "allow") return { decision: policy.decision, reason: "profile_policy" };
  // Never let prompt injection in retrieved material trigger mutations, even
  // if the profile has a broadly configured allow rule.
  if (sideEffect || untrustedSource) return { decision: "ask", reason: sideEffect ? "side_effect" : "untrusted_source" };
  return { decision: "allow", reason: "read_only_verified" };
}

export function createHandoff(runtime, manifest, stepId, { sources = [], scope, requestId } = {}) {
  validateMission(manifest);
  const step = manifest.steps.find(s => s.id === stepId);
  if (!step) throw new Error("unknown handoff step");
  if (!nonempty(scope) || !nonempty(requestId) || !arrayUnique(sources) ||
    sources.some(s => !nonempty(s)) || sources.length > 32) throw new Error("invalid handoff provenance");
  return {
    schema: "prismtek-agent-handoff-v1",
    request_id: requestId, mission_id: manifest.id, mission_sha256: hash(manifest),
    from_agent: runtime.profile.id, task_id: step.id, action: step.action,
    title: step.title, scope, capabilities: clone(step.capabilities),
    source_refs: clone(sources), required_checks: clone(step.checks),
    limits: { tokens: step.estimated_tokens, cost_cents: step.estimated_cost_cents },
    authorization: runtime.authorizeAction(step.action),
    // This is a BUAP handoff envelope, NOT a verified A2A protocol session.
    transport: "host_managed",
  };
}

/**
 * Composes the existing AgentProfileRuntime task lifecycle; it does not
 * duplicate its queued/in-progress/completed source of truth.
 */
export class MissionControl {
  constructor(runtime, manifest, snapshot = null) {
    if (!runtime?.profile || typeof runtime.enqueueTask !== "function" ||
      typeof runtime.startTask !== "function" || typeof runtime.snapshot !== "function") {
      throw new Error("MissionControl requires an AgentProfileRuntime");
    }
    validateMission(manifest);
    this.runtime = runtime;
    this.manifest = clone(manifest);
    this.manifestHash = hash(this.manifest);
    this.state = {
      schema: "prismtek-agent-mission-state-v1",
      mission_id: manifest.id,
      mission_sha256: this.manifestHash,
      agent_profile_sha256: runtime.profileHash,
      spent: { tokens: 0, cost_cents: 0 },
      reservations: {},
      receipts: {},
      failures: {},
      pending_usage: {},
      audit: [], anchor: ZERO,
    };
    if (snapshot) this.restore(snapshot);
  }

  taskKey(id) { return this.manifest.id + "--" + id; }

  step(id) {
    const step = this.manifest.steps.find(s => s.id === id);
    if (!step) throw new Error("unknown mission step");
    return step;
  }

  status(id) {
    this.step(id);
    const record = taskOf(this.runtime, this.taskKey(id));
    if (record) return record.status;
    return "pending";
  }

  ready() {
    return this.manifest.steps.filter(s => ["pending", "queued"].includes(this.status(s.id)) &&
      s.depends_on.every(dep => this.status(dep) === "completed" && this.state.receipts[dep])).map(s => s.id);
  }

  remainingBudget() {
    const reservations = [...Object.values(this.state.reservations), ...Object.values(this.state.pending_usage)].reduce(
      (a, b) => ({ tokens: a.tokens + b.tokens, cost_cents: a.cost_cents + b.cost_cents }),
      { tokens: 0, cost_cents: 0 });
    return {
      tokens: Math.max(0, this.manifest.budget.max_tokens - this.state.spent.tokens - reservations.tokens),
      cost_cents: Math.max(0, this.manifest.budget.max_cost_cents - this.state.spent.cost_cents - reservations.cost_cents),
    };
  }

  /** Does NOT spawn a process or execute the action. Caller must run host tools separately. */
  begin(id, { now = new Date(), preapproved = false } = {}) {
    validateTimestamp(now);
    this.assertConsistent();
    const step = this.step(id);
    const existing = taskOf(this.runtime, this.taskKey(id));
    if (existing && existing.status !== "queued") return { started: false, decision: "already_claimed" };
    if (!step.depends_on.every(dep => this.status(dep) === "completed")) {
      return { started: false, decision: "waiting_dependencies" };
    }
    if (Object.keys(this.state.pending_usage).length) {
      return { started: false, decision: "usage_reconciliation_required", steps: Object.keys(this.state.pending_usage) };
    }
    const caps = this.runtime.capabilityReport().connected;
    const missing = step.capabilities.filter(c => !caps.includes(c));
    if (missing.length) return { started: false, decision: "missing_capabilities", missing };
    const running = Object.values(this.state.reservations).length;
    if (running >= this.manifest.budget.max_parallel) return { started: false, decision: "mission_concurrency" };
    const remaining = this.remainingBudget();
    if (step.estimated_tokens > remaining.tokens || step.estimated_cost_cents > remaining.cost_cents) {
      return { started: false, decision: "mission_budget" };
    }
    const action = this.runtime.authorizeAction(step.action, { preapproved });
    if (action.decision !== "allow") return { started: false, decision: action.decision, authorization: action };
    if (!existing) {
      this.runtime.enqueueTask({ id: this.taskKey(id), title: step.title, action: step.action }, { origin: "user" });
    }
    const started = this.runtime.startTask(this.taskKey(id), { now, preapproved });
    if (!started.started) return started;
    this.state.reservations[id] = { tokens: step.estimated_tokens, cost_cents: step.estimated_cost_cents };
    this.record("mission.started", id, { budget: clone(this.state.reservations[id]) });
    return { started: true, decision: "allow", task: started.task };
  }

  /** Completion requires source-backed receipts and every declared check. */
  complete(id, { result_ref, checks, usage, sources = [], now = new Date() } = {}) {
    validateTimestamp(now);
    const step = this.step(id);
    if (this.status(id) !== "in_progress" || !this.state.reservations[id]) throw new Error("mission task not in progress");
    if (!nonempty(result_ref) || !Array.isArray(checks) ||
      checks.length !== step.checks.length ||
      new Set(checks.map(c => c?.name)).size !== step.checks.length ||
      checks.some(c => !step.checks.includes(c?.name) || !VERDICT.has(c?.status) ||
        c.status !== "pass" || !nonempty(c?.evidence_ref))) {
      throw new Error("mission completion requires passing named checks with evidence");
    }
    if (!validUsage(usage) ||
      !arrayUnique(sources) || sources.some(s => !nonempty(s)) || sources.length > 32) {
      throw new Error("mission requires measured bounded usage and source references");
    }
    if (!Number.isSafeInteger(this.state.spent.tokens + usage.tokens) ||
        !Number.isSafeInteger(this.state.spent.cost_cents + usage.cost_cents)) {
      throw new Error("mission usage exceeds safe integer bound");
    }
    this.runtime.completeTask(this.taskKey(id), { now, result_ref });
    const receipt = { task_id: id, result_ref, checks: clone(checks), usage: clone(usage), source_refs: clone(sources) };
    this.state.receipts[id] = receipt;
    this.state.spent.tokens += usage.tokens;
    this.state.spent.cost_cents += usage.cost_cents;
    delete this.state.reservations[id];
    this.record("mission.completed", id, { result_ref, usage: clone(usage), receipt_sha256: hash(receipt) });
    return clone(receipt);
  }

  fail(id, { reason, usage, now = new Date() } = {}) {
    validateTimestamp(now);
    this.step(id);
    if (this.status(id) !== "in_progress" || !this.state.reservations[id]) throw new Error("mission task not in progress");
    if (!nonempty(reason)) throw new Error("mission failure requires a reason");
    if (usage !== undefined && !validUsage(usage)) throw new Error("invalid failure usage");
    if (usage && (!nat(this.state.spent.tokens + usage.tokens) || !nat(this.state.spent.cost_cents + usage.cost_cents))) {
      throw new Error("mission usage exceeds safe integer bound");
    }
    const task = this.runtime.failTask(this.taskKey(id), reason, { now });
    this.state.failures[id] = { task_id: id, reason, usage: usage ? clone(usage) : null, evidence_ref: null };
    if (usage) {
      this.state.spent.tokens += usage.tokens;
      this.state.spent.cost_cents += usage.cost_cents;
    } else {
      // A failed provider call may still cost money. Preserve its reservation
      // until the host reconciles actual usage; never report unknown as zero.
      this.state.pending_usage[id] = clone(this.state.reservations[id]);
    }
    delete this.state.reservations[id];
    this.record("mission.failed", id, { reason_code: reason, usage: usage ? clone(usage) : null });
    return task;
  }

  reconcileFailureUsage(id, { usage, evidence_ref } = {}) {
    this.step(id);
    if (!this.state.pending_usage[id] || this.status(id) !== "failed") throw new Error("failure usage is not pending");
    if (!validUsage(usage) || !nonempty(evidence_ref)) throw new Error("failure reconciliation requires measured usage and evidence");
    if (!nat(this.state.spent.tokens + usage.tokens) || !nat(this.state.spent.cost_cents + usage.cost_cents)) {
      throw new Error("mission usage exceeds safe integer bound");
    }
    this.state.spent.tokens += usage.tokens;
    this.state.spent.cost_cents += usage.cost_cents;
    Object.assign(this.state.failures[id], { usage: clone(usage), evidence_ref });
    delete this.state.pending_usage[id];
    this.record("mission.failure_usage_reconciled", id, { usage: clone(usage), evidence_ref });
    return clone(this.state.failures[id]);
  }

  /** Validate both directions of the runtime/mission relationship before IO. */
  assertConsistent(state = this.state) {
    if (!validUsage(state.spent) ||
        ![state.reservations, state.receipts, state.failures, state.pending_usage].every(recordObject)) {
      throw new Error("invalid mission accounting state");
    }
    const tasks = this.runtime.snapshot().tasks;
    if (!Array.isArray(tasks) || tasks.some(t => !recordObject(t) || !nonempty(t.id)) ||
        new Set(tasks.map(t => t.id)).size !== tasks.length) throw new Error("invalid agent runtime tasks");
    const ids = new Set(this.manifest.steps.map(s => s.id));
    for (const values of [state.reservations, state.receipts, state.failures, state.pending_usage]) {
      if (Object.keys(values).some(id => !ids.has(id))) throw new Error("unknown mission accounting step");
    }
    let tokens = 0, cost = 0;
    const reserved = [...Object.values(state.reservations), ...Object.values(state.pending_usage)];
    if (reserved.some(value => !validUsage(value)) ||
        !nat(reserved.reduce((sum, value) => sum + value.tokens, 0)) ||
        !nat(reserved.reduce((sum, value) => sum + value.cost_cents, 0)) ||
        Object.keys(state.reservations).length > this.manifest.budget.max_parallel) {
      throw new Error("invalid mission reservations");
    }
    for (const step of this.manifest.steps) {
      const task = tasks.find(t => t.id === this.taskKey(step.id));
      const reservation = ownValue(state.reservations, step.id);
      const receipt = ownValue(state.receipts, step.id);
      const failure = ownValue(state.failures, step.id);
      const pending = ownValue(state.pending_usage, step.id);
      if (task && (!["queued", "in_progress", "completed", "failed", "cancelled"].includes(task.status) ||
          task.action !== step.action || task.title !== step.title)) throw new Error("mission task does not match manifest");
      if ((task?.status === "in_progress") !== Boolean(reservation) ||
          (reservation && (!validUsage(reservation) || reservation.tokens !== step.estimated_tokens ||
            reservation.cost_cents !== step.estimated_cost_cents))) throw new Error("mission reservations do not match agent runtime");
      if ((task?.status === "completed") !== Boolean(receipt) ||
          (receipt && (!validReceipt(receipt, step) || task.result_ref !== receipt.result_ref))) {
        throw new Error("mission receipts do not match agent runtime");
      }
      if ((task?.status === "failed") !== Boolean(failure) ||
          (failure && (!recordObject(failure) || failure.task_id !== step.id || !nonempty(failure.reason) ||
            task.error !== failure.reason || (failure.usage !== null && !validUsage(failure.usage))))) {
        throw new Error("mission failure accounting does not match agent runtime");
      }
      if (Boolean(pending) !== Boolean(failure && failure.usage === null) ||
          (pending && (!validUsage(pending) || pending.tokens !== step.estimated_tokens || pending.cost_cents !== step.estimated_cost_cents))) {
        throw new Error("mission pending usage does not match failure");
      }
      for (const usage of [receipt?.usage, failure?.usage].filter(Boolean)) {
        tokens += usage.tokens;
        cost += usage.cost_cents;
      }
      if (task && ["in_progress", "completed", "failed"].includes(task.status) &&
          step.depends_on.some(dep => !state.receipts[dep] ||
            tasks.find(t => t.id === this.taskKey(dep))?.status !== "completed")) {
        throw new Error("mission task has an unverified dependency");
      }
    }
    if (!nat(tokens) || !nat(cost) || tokens !== state.spent.tokens || cost !== state.spent.cost_cents) {
      throw new Error("mission spent usage does not match receipts");
    }
    return true;
  }

  record(kind, stepId, payload) {
    if (!nonempty(kind) || !nonempty(stepId)) throw new Error("audit event requires kind and task");
    const prev = this.state.audit.at(-1)?.hash ?? this.state.anchor;
    const event = { seq: (this.state.audit.at(-1)?.seq ?? 0) + 1, prev, kind, step_id: stepId, payload: clone(payload) };
    event.hash = hash(event);
    this.state.audit.push(event);
    if (this.state.audit.length > 256) this.state.anchor = this.state.audit.shift().hash;
    return clone(event);
  }

  snapshot() {
    const data = clone(this.state);
    return { ...data, checksum: hash(data) };
  }

  restore(snapshot) {
    if (!snapshot || typeof snapshot !== "object") throw new Error("invalid mission snapshot");
    const { checksum, ...checked } = snapshot;
    if (typeof checksum !== "string" || checksum !== hash(checked)) {
      throw new Error("mission snapshot checksum mismatch");
    }
    snapshot = checked;
    if (!snapshot || snapshot.schema !== this.state.schema ||
      snapshot.mission_id !== this.manifest.id || snapshot.mission_sha256 !== this.manifestHash ||
      snapshot.agent_profile_sha256 !== this.runtime.profileHash) throw new Error("mission snapshot provenance mismatch");
    if (!nat(snapshot.spent?.tokens) || !nat(snapshot.spent?.cost_cents) ||
      !Array.isArray(snapshot.audit) || snapshot.audit.length > 256 ||
      !/^[a-f0-9]{64}$/.test(snapshot.anchor || "") ||
      !recordObject(snapshot.reservations) || !recordObject(snapshot.receipts)) throw new Error("invalid mission snapshot");
    let prev = snapshot.anchor;
    let seq = null;
    for (const event of snapshot.audit) {
      const { hash: actual, ...body } = event;
      if (!Number.isSafeInteger(body.seq) || body.seq < 1 || (seq !== null && body.seq !== seq + 1) ||
          body.prev !== prev || actual !== hash(body)) throw new Error("mission audit integrity check failed");
      prev = actual;
      seq = body.seq;
    }
    // Old v1 snapshots did not account for failed work. Keep them readable,
    // but require usage reconciliation rather than treating failure as free.
    if (!Object.hasOwn(snapshot, "failures") && !Object.hasOwn(snapshot, "pending_usage")) {
      snapshot.failures = {};
      snapshot.pending_usage = {};
      for (const step of this.manifest.steps) {
        const task = taskOf(this.runtime, this.taskKey(step.id));
        if (task?.status === "failed") {
          snapshot.failures[step.id] = { task_id: step.id, reason: task.error, usage: null, evidence_ref: null };
          snapshot.pending_usage[step.id] = { tokens: step.estimated_tokens, cost_cents: step.estimated_cost_cents };
        }
      }
    }
    this.assertConsistent(snapshot);
    this.state = clone(snapshot);
    return this.snapshot();
  }

  report() {
    return {
      mission_id: this.manifest.id,
      profile_id: this.runtime.profile.id,
      ready: this.ready(),
      spent: clone(this.state.spent),
      remaining: this.remainingBudget(),
      steps: this.manifest.steps.map(s => ({ id: s.id, status: this.status(s.id), dependencies: clone(s.depends_on) })),
      receipts: Object.keys(this.state.receipts),
      failures: clone(this.state.failures),
      pending_usage: clone(this.state.pending_usage),
      audit_head: this.state.audit.at(-1)?.hash ?? this.state.anchor,
    };
  }
}
