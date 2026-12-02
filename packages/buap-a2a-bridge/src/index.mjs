import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { AgentProfileRuntime } from "../../buap-agent-profile/src/index.mjs";
import { MemoryA2AReplayStore } from "./replay-store.mjs";
import { isDeepStrictEqual } from "node:util";
import express from "express";
import { A2A_PROTOCOL_VERSION, AGENT_CARD_PATH, Role, TaskState, taskStateToJSON } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler } from "@a2a-js/sdk/server/express";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { TaskNotCancelableError } from "@a2a-js/sdk/errors";
import { createHandoff, MissionControl } from "../../buap-mission-control/src/index.mjs";

export const BUAP_A2A_EXTENSION = "https://prismtek.dev/protocols/buap-handoff/v1";
const OUTCOME = "prismtek-a2a-result-v1";
const STATES = { completed: TaskState.TASK_STATE_COMPLETED, canceled: TaskState.TASK_STATE_CANCELED,
  failed: TaskState.TASK_STATE_FAILED, rejected: TaskState.TASK_STATE_REJECTED };
const clone = value => structuredClone(value);
const digest = value => createHash("sha256").update(value).digest("hex");
const nonempty = value => typeof value === "string" && value.trim().length > 0 && value.length <= 2048;
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
function boundedInteger(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}
function tokenDigest(token) {
  if (typeof token !== "string" || token.length < 24 || token.length > 4096 || /[\r\n]/.test(token)) {
    throw new Error("A bearer token of 24..4096 characters is required");
  }
  return createHash("sha256").update(token).digest();
}
function endpoint(value) {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || url.hash || url.search ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("A2A requires HTTPS, or HTTP on loopback, without URL credentials/query/fragment");
  }
  return url;
}
const dataPart = value => ({ content: { $case: "data", value }, mediaType: "application/json", filename: "", metadata: {} });
const textPart = value => ({ content: { $case: "text", value }, mediaType: "text/plain", filename: "", metadata: {} });
function agentMessage(context, text) {
  return { messageId: randomUUID(), contextId: context.contextId, taskId: context.taskId,
    role: Role.ROLE_AGENT, parts: [textPart(text)], metadata: {}, extensions: [], referenceTaskIds: [] };
}

/** Validate the exact selected step against the sender's canonical manifest. No permission is imported. */
export function validateHandoffEnvelope(runtime, envelope) {
  if (!envelope || typeof envelope !== "object" || !envelope.handoff || !envelope.manifest) throw new Error("Missing handoff and manifest");
  const { handoff, manifest } = envelope;
  if (!nonempty(handoff.from_agent) || handoff.schema !== "prismtek-agent-handoff-v1" || handoff.transport !== "host_managed") {
    throw new Error("Unsupported handoff");
  }
  if (handoff.authorization?.action !== handoff.action || !["allow", "ask", "deny", "handoff"].includes(handoff.authorization?.decision)) {
    throw new Error("Invalid sender authorization annotation");
  }
  const expected = createHandoff(runtime, manifest, handoff.task_id, {
    scope: handoff.scope, requestId: handoff.request_id, sources: handoff.source_refs,
  });
  for (const key of Object.keys(expected).filter(k => !["from_agent", "authorization"].includes(k))) {
    if (!isDeepStrictEqual(expected[key], handoff[key])) throw new Error(`Handoff differs from manifest: ${key}`);
  }
  return clone({ handoff, manifest });
}

/** The official SDK store preserves tenant/owner isolation; this wrapper bounds retained tasks without evicting replay evidence. */
class BoundedTaskStore extends InMemoryTaskStore {
  keys = new Set();
  constructor(limit) { super(); this.limit = limit; }
  async save(task, context) {
    const key = JSON.stringify([context.tenant ?? "", context.user?.userName, task.id]);
    if (!this.keys.has(key) && this.keys.size >= this.limit) throw new Error("A2A task capacity reached");
    this.keys.add(key);
    await super.save(task, context);
  }
}

/**
 * One explicitly configured peer/principal per endpoint. The host supplies all execution,
 * scope approval, credentials, capability evidence and durable checkpointing.
 */
export function createA2ABridge({ runtime, token, principalId, handlers, authorize,
  taskTimeoutMs = 30_000, cancelGraceMs = 500, maxRequests = 256,
  maxTaskRecords = 512, maxResultBytes = 262144, maxTokens = 100_000, maxCostCents = 1000,
  replayStore: suppliedReplayStore } = {}) {
  const secret = tokenDigest(token);
  if (!runtime?.profile || typeof runtime.startTask !== "function" || !nonempty(principalId)) throw new Error("Receiver runtime and authenticated principal are required");
  if (typeof authorize !== "function" || !handlers || typeof handlers !== "object" || !Object.keys(handlers).length ||
    Object.values(handlers).some(fn => typeof fn !== "function")) throw new Error("Explicit scope authorization and action handlers are required");
  boundedInteger(taskTimeoutMs, "taskTimeoutMs", 10, 3_600_000);
  boundedInteger(cancelGraceMs, "cancelGraceMs", 1, 10_000);
  boundedInteger(maxRequests, "maxRequests", 1, 10000);
  boundedInteger(maxTaskRecords, "maxTaskRecords", 1, 20000);
  boundedInteger(maxResultBytes, "maxResultBytes", 1024, 1048576);
  boundedInteger(maxTokens, "maxTokens", 0, 1_000_000_000);
  boundedInteger(maxCostCents, "maxCostCents", 0, 1_000_000_000);
  const actionHandlers = Object.freeze({ ...handlers });
  const replayStore = suppliedReplayStore ?? new MemoryA2AReplayStore();
  if (["claim", "checkpoint", "settle", "updateRecovery", "inspect"].some(name => typeof replayStore[name] !== "function")) {
    throw new Error("A2A replay store must implement claim, checkpoint, settle, updateRecovery and inspect");
  }
  const records = new Map(), byTask = new Map(), starting = new Map();
  const taskStore = new BoundedTaskStore(maxTaskRecords);
  let server;

  async function perform(record, envelope) {
    const { handoff, manifest } = envelope;
    const principal = Object.freeze({ id: principalId });
    let mission, began = false, measuredUsage;
    try {
      if (!Object.hasOwn(actionHandlers, handoff.action)) return { status: "rejected", reason: "unsupported_action" };
      const allowed = await authorize({ principal, handoff: clone(handoff), manifest: clone(manifest), signal: record.controller.signal });
      if (allowed !== true) return { status: "rejected", reason: "receiver_scope_denied" };
      if (record.controller.signal.aborted) return { status: "canceled", reason: "canceled_before_execution" };
      if (handoff.limits.tokens > maxTokens || handoff.limits.cost_cents > maxCostCents) return { status: "rejected", reason: "receiver_budget_exceeded" };
      // The receiver executes this one delegated step. Sender DAG state is neither imported nor trusted.
      const localPlan = {
        id: `a2a-${digest(`${principalId}\0${handoff.request_id}`).slice(0, 32)}`,
        title: handoff.title,
        budget: { max_tokens: handoff.limits.tokens, max_cost_cents: handoff.limits.cost_cents, max_parallel: 1 },
        steps: [{ id: handoff.task_id, title: handoff.title, action: handoff.action,
          capabilities: handoff.capabilities, checks: handoff.required_checks, depends_on: [],
          estimated_tokens: handoff.limits.tokens, estimated_cost_cents: handoff.limits.cost_cents }],
      };
      mission = new MissionControl(runtime, localPlan);
      record.mission = mission;
      const admission = mission.begin(handoff.task_id);
      if (!admission.started) return { status: "rejected", reason: `receiver_${admission.decision}` };
      began = true;
      await replayStore.checkpoint({ principalId, requestId: handoff.request_id, fingerprint: record.fingerprint,
        executionId: record.executionId, recovery: { manifest: mission.manifest, mission: mission.snapshot(), runtime: mission.runtime.snapshot() } });
      const result = await actionHandlers[handoff.action]({
        handoff: clone(handoff), manifest: clone(manifest), principal, signal: record.controller.signal,
      });
      if (Number.isSafeInteger(result?.usage?.tokens) && result.usage.tokens >= 0 &&
        Number.isSafeInteger(result?.usage?.cost_cents) && result.usage.cost_cents >= 0) measuredUsage = clone(result.usage);
      if (record.controller.signal.aborted) {
        mission.fail(handoff.task_id, { reason: "execution_aborted", ...(measuredUsage ? { usage: measuredUsage } : {}) });
        return { status: record.cancelReason === "canceled" ? "canceled" : "failed", reason: record.cancelReason, reconciliation_required: !measuredUsage };
      }
      if (Buffer.byteLength(JSON.stringify(result)) > maxResultBytes) throw new Error("Result exceeds bound");
      const receipt = mission.complete(handoff.task_id, result);
      return { status: "completed", receipt, output: result.output ?? null,
        execution_id: record.executionId, receiver_agent: runtime.profile.id,
        request_id: handoff.request_id, mission_sha256: handoff.mission_sha256 };
    } catch {
      // Host errors may contain credentials; expose a stable code only.
      try {
        if (began && mission.status(handoff.task_id) === "in_progress") mission.fail(handoff.task_id, {
          reason: "handler_or_evidence_failed", ...(measuredUsage ? { usage: measuredUsage } : {}),
        });
      } catch {
        return { status: "failed", reason: "receiver_state_reconciliation_required", reconciliation_required: true };
      }
      return { status: record.controller.signal.aborted && record.cancelReason === "canceled" ? "canceled" : "failed",
        reason: record.controller.signal.aborted ? record.cancelReason : "handler_or_evidence_failed", reconciliation_required: began && !measuredUsage };
    } finally { record.settled = true; }
  }

  async function start(envelope, taskId) {
    const fingerprint = digest(canonical(envelope));
    const key = envelope.handoff.request_id;
    const previous = records.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return { conflict: true };
      return { record: previous, replayed: true };
    }
    const pending = starting.get(key);
    if (pending) {
      if (pending.fingerprint !== fingerprint) return { conflict: true };
      const started = await pending.promise;
      return started.record ? { ...started, replayed: true } : started;
    }
    if (records.size >= maxRequests) return { full: true };
    const promise = (async () => {
      let claim;
      try {
        claim = await replayStore.claim({ principalId, requestId: key, fingerprint, executionId: taskId });
      } catch {
        return { storeUnavailable: true };
      }
      if (claim.kind === "conflict") return { conflict: true };
      if (claim.kind === "full") return { full: true };
      if (claim.kind === "replay") return { outcome: claim.record.outcome, replayed: true, executionId: claim.record.execution_id };
      if (claim.kind === "in_progress") return { reconciliationRequired: true, executionId: claim.record.execution_id };
      if (claim.kind !== "created") return { storeUnavailable: true };
      const record = { fingerprint, requestId: key, controller: new AbortController(), executionId: claim.record.execution_id,
        settled: false, cancelReason: null };
      records.set(key, record);
      // Persist the terminal outcome before allowing a replay to report success.
      record.work = Promise.resolve().then(() => perform(record, envelope)).then(async outcome => {
        await replayStore.settle({ principalId, requestId: key, fingerprint, executionId: record.executionId, outcome,
          recovery: record.mission ? { manifest: record.mission.manifest, mission: record.mission.snapshot(), runtime: record.mission.runtime.snapshot() } : null });
        record.settled = true;
        return outcome;
      }).catch(() => ({ status: "failed", reason: "receiver_state_reconciliation_required", reconciliation_required: true,
        execution_id: record.executionId }));
      record.result = new Promise(resolve => {
        record.resolve = result => { clearTimeout(record.timer); clearTimeout(record.grace); resolve(result); };
        record.timer = setTimeout(() => {
          record.cancelReason ??= "execution_deadline";
          record.controller.abort();
          record.grace = setTimeout(() => record.resolve({ status: "failed", reason: "execution_stop_unconfirmed",
            reconciliation_required: true, execution_id: record.executionId }), cancelGraceMs);
          record.grace.unref();
        }, taskTimeoutMs);
        record.timer.unref();
        record.work.then(record.resolve);
      });
      return { record, replayed: false };
    })();
    starting.set(key, { fingerprint, promise });
    try { return await promise; }
    finally { if (starting.get(key)?.promise === promise) starting.delete(key); }
  }

  const executor = {
    async execute(context, bus) {
      const task = { id: context.taskId, contextId: context.contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString() },
        artifacts: [], history: [context.userMessage], metadata: {} };
      // Claim storage before any host action. Event processing otherwise saves asynchronously.
      if (context.task) throw new Error("Follow-up execution is unsupported; use a new request id");
      await taskStore.save(task, context.context);
      bus.publish(AgentEvent.task(task));
      let result, correlation = {};
      try {
        if (!context.context.user?.isAuthenticated || context.context.user.userName !== principalId ||
          context.context.tenant || context.request.tenant || context.task || context.userMessage.referenceTaskIds?.length) throw new Error("Invalid context");
        const parts = context.userMessage.parts;
        if (parts.length !== 1 || parts[0].content?.$case !== "data") throw new Error("Expected structured handoff");
        const proposed = parts[0].content.value?.handoff;
        correlation = { request_id: proposed?.request_id, mission_sha256: proposed?.mission_sha256 };
        const envelope = validateHandoffEnvelope(runtime, parts[0].content.value);
        const started = await start(envelope, context.taskId);
        if (started.conflict) result = { status: "rejected", reason: "request_id_conflict" };
        else if (started.full) result = { status: "rejected", reason: "replay_capacity_reached" };
        else if (started.storeUnavailable) result = { status: "failed", reason: "receiver_replay_store_unavailable", reconciliation_required: true };
        else if (started.reconciliationRequired) result = { status: "failed", reason: "receiver_execution_reconciliation_required",
          reconciliation_required: true, execution_id: started.executionId };
        else {
          bus.publish(AgentEvent.statusUpdate({ taskId: context.taskId, contextId: context.contextId,
            status: { state: TaskState.TASK_STATE_WORKING, timestamp: new Date().toISOString() }, metadata: {} }));
          if (started.record) {
            byTask.set(context.taskId, started.record);
            result = { ...await started.record.result, replayed: started.replayed };
          } else result = { ...started.outcome, replayed: true };
        }
      } catch { result = { status: "rejected", reason: "invalid_handoff_or_context" }; }
      result = { ...result, ...correlation };
      bus.publish(AgentEvent.artifactUpdate({ taskId: context.taskId, contextId: context.contextId,
        artifact: { artifactId: randomUUID(), name: "BUAP execution evidence", description: "Receiver-produced outcome; no sender permission grants.",
          parts: [dataPart({ schema: OUTCOME, ...result })], metadata: {}, extensions: [BUAP_A2A_EXTENSION] },
        append: false, lastChunk: true, metadata: {} }));
      bus.publish(AgentEvent.statusUpdate({ taskId: context.taskId, contextId: context.contextId,
        status: { state: STATES[result.status], timestamp: new Date().toISOString(), message: agentMessage(context, result.reason ?? "Execution and required checks completed") }, metadata: {} }));
    },
    async cancelTask(taskId) {
      const record = byTask.get(taskId);
      if (!record || record.settled) throw new TaskNotCancelableError("No running execution");
      record.cancelReason = "canceled";
      record.controller.abort();
      let timer;
      const stopped = await Promise.race([record.work.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), cancelGraceMs); })]);
      clearTimeout(timer);
      if (!stopped) throw new TaskNotCancelableError("Execution stop is unconfirmed; reconcile before retry");
    },
  };

  const card = {
    name: runtime.profile.display_name, description: "Permissioned BUAP task handoffs with execution evidence",
    version: "0.1.0", supportedInterfaces: [],
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false,
      extensions: [{ uri: BUAP_A2A_EXTENSION, description: "BUAP handoff plus canonical mission manifest", required: true, params: {} }] },
    securitySchemes: { bearer: { scheme: { $case: "httpAuthSecurityScheme", value: { scheme: "bearer", description: "Host-provisioned peer credential", bearerFormat: "" } } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ["application/json"], defaultOutputModes: ["application/json"],
    skills: Object.keys(actionHandlers).map(action => ({ id: action, name: action, description: "Host-configured action subject to receiver policy",
      tags: ["buap"], examples: [], inputModes: ["application/json"], outputModes: ["application/json"], securityRequirements: [] })),
    documentationUrl: "https://github.com/codysumpter-cloud/buddy-universal-agent-profile/tree/main/packages/buap-a2a-bridge", signatures: [],
  };
  const handler = new DefaultRequestHandler(card, taskStore, executor);
  const app = express();
  app.disable("x-powered-by");
  // Even discovery is authenticated: agent names and exposed actions need not be public.
  app.use((req, res, next) => {
    const given = req.headers.authorization;
    const candidate = typeof given === "string" && given.startsWith("Bearer ") ? given.slice(7) : "";
    if (!candidate || !timingSafeEqual(createHash("sha256").update(candidate).digest(), secret)) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "Unauthorized" }); return;
    }
    next();
  });
  app.use(express.json({ limit: "256kb", type: ["application/json", "application/a2a+json"] }));
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler, cache: { maxAge: 0 } }));
  app.use(jsonRpcHandler({ requestHandler: handler, userBuilder: async () => ({ isAuthenticated: true, userName: principalId }) }));
  app.use((_error, _req, res, _next) => res.status(400).json({ error: "Invalid request" }));

  return {
    app,
    async listen({ port = 0, host = "127.0.0.1", publicUrl } = {}) {
      if (server) throw new Error("Bridge already listening");
      if (!["127.0.0.1", "::1", "localhost"].includes(host) && (!publicUrl || endpoint(publicUrl).protocol !== "https:")) {
        throw new Error("Non-loopback binding requires an explicit HTTPS reverse-proxy publicUrl");
      }
      await new Promise((resolve, reject) => { server = app.listen(port, host, resolve); server.once("error", reject); });
      const address = server.address();
      const url = publicUrl ? endpoint(publicUrl).href : `http://${host === "::1" ? "[::1]" : host}:${address.port}/`;
      card.supportedInterfaces = [{ url, protocolBinding: "JSONRPC", protocolVersion: A2A_PROTOCOL_VERSION, tenant: "" }];
      return { url };
    },
    status() { return { requests: records.size, task_records: taskStore.keys.size, durable_replay: replayStore.durable === true,
      pending_execution_ids: [...records.values()].filter(r => !r.settled).map(r => r.executionId) }; },
    // Host-only recovery surfaces. Neither is registered as an A2A operation.
    inspectRequest(requestId) {
      const record = records.get(requestId);
      if (!record) return null;
      const mission = record.mission;
      const stepId = mission?.manifest.steps[0].id;
      return clone({ request_id: requestId, execution_id: record.executionId, settled: record.settled,
        manifest: mission?.manifest ?? null, mission: mission?.snapshot() ?? null,
        runtime_task: mission ? runtime.snapshot().tasks.find(task => task.id === mission.taskKey(stepId)) ?? null : null });
    },
    async inspectPersistedRequest(requestId) {
      const stored = await replayStore.inspect({ principalId, requestId });
      if (!stored) return null;
      const local = records.get(requestId);
      if (local?.mission) return clone({ ...this.inspectRequest(requestId), state: stored.state, outcome: stored.outcome, recovery: stored.recovery });
      if (!stored.recovery) return clone({ request_id: requestId, execution_id: stored.execution_id,
        settled: stored.state === "settled", state: stored.state, outcome: stored.outcome, recovery: null });
      const recoveredRuntime = new AgentProfileRuntime(runtime.profile, stored.recovery.runtime);
      const recoveredMission = new MissionControl(recoveredRuntime, stored.recovery.manifest, stored.recovery.mission);
      const stepId = recoveredMission.manifest.steps[0].id;
      return clone({ request_id: requestId, execution_id: stored.execution_id, settled: stored.state === "settled",
        state: stored.state, outcome: stored.outcome, manifest: recoveredMission.manifest, mission: recoveredMission.snapshot(),
        runtime_task: recoveredRuntime.snapshot().tasks.find(task => task.id === recoveredMission.taskKey(stepId)) ?? null,
        recovery: stored.recovery });
    },
    reconcileFailureUsage(requestId, args) {
      const local = records.get(requestId);
      if (!replayStore.durable) {
        if (!local?.mission || !local.settled) throw new Error("No settled receiver mission for this request");
        local.mission.reconcileFailureUsage(local.mission.manifest.steps[0].id, args);
        return this.inspectRequest(requestId);
      }
      return (async () => {
        const stored = await replayStore.inspect({ principalId, requestId });
        if (!stored || stored.state !== "settled" || stored.outcome?.status !== "failed" || !stored.recovery || (local && !local.settled)) {
          throw new Error("No settled receiver failure with a recoverable mission for this request");
        }
        let mission = local?.mission;
        if (!mission) {
          const recoveredRuntime = new AgentProfileRuntime(runtime.profile, stored.recovery.runtime);
          mission = new MissionControl(recoveredRuntime, stored.recovery.manifest, stored.recovery.mission);
        }
        mission.reconcileFailureUsage(mission.manifest.steps[0].id, args);
        await replayStore.updateRecovery({ principalId, requestId, fingerprint: stored.fingerprint, executionId: stored.execution_id,
          recovery: { manifest: mission.manifest, mission: mission.snapshot(), runtime: mission.runtime.snapshot() } });
        return local?.mission ? this.inspectRequest(requestId) : this.inspectPersistedRequest(requestId);
      })();
    },
    async close() {
      for (const record of records.values()) {
        clearTimeout(record.timer); clearTimeout(record.grace);
        if (!record.settled) {
          record.cancelReason ??= "server_shutdown";
          record.controller.abort();
          record.resolve({ status: "failed", reason: "execution_stop_unconfirmed", reconciliation_required: true });
        }
      }
      if (server) { const current = server; server = undefined; await new Promise(resolve => { current.close(resolve); current.closeAllConnections(); }); }
      return this.status();
    },
  };
}

export function handoffMessage({ handoff, manifest }) {
  return { tenant: "", metadata: {}, message: { messageId: randomUUID(), contextId: "", taskId: "",
    role: Role.ROLE_USER, parts: [dataPart({ handoff, manifest })], metadata: {}, extensions: [BUAP_A2A_EXTENSION], referenceTaskIds: [] },
    configuration: { acceptedOutputModes: ["application/json"], returnImmediately: false } };
}

export function readA2AResult(task, { handoff } = {}) {
  const matching = task.artifacts?.flatMap(artifact => artifact.parts ?? [])
    .filter(part => part.content?.$case === "data" && part.content.value?.schema === OUTCOME) ?? [];
  if (matching.length !== 1) throw new Error("Peer must return exactly one BUAP execution outcome");
  const result = matching[0].content.value;
  if (!Object.hasOwn(STATES, result.status) || task.status?.state !== STATES[result.status]) {
    throw new Error("Peer outcome disagrees with protocol terminal status");
  }
  if (handoff && (result.request_id !== handoff.request_id || result.mission_sha256 !== handoff.mission_sha256)) {
    throw new Error("Peer returned evidence for a different handoff");
  }
  if (result.status === "completed") {
    const receipt = result.receipt;
    const required = handoff?.required_checks ?? receipt?.checks?.map(c => c?.name);
    if (!nonempty(result.execution_id) || !nonempty(result.receiver_agent) || !nonempty(receipt?.result_ref) ||
      !Array.isArray(receipt?.checks) || !Array.isArray(required) || !required.length ||
      receipt.checks.length !== required.length || new Set(receipt.checks.map(c => c?.name)).size !== required.length ||
      receipt.checks.some(c => !required.includes(c?.name) || c?.status !== "pass" || !nonempty(c?.evidence_ref)) ||
      (handoff && receipt.task_id !== handoff.task_id) ||
      !Number.isSafeInteger(receipt.usage?.tokens) || receipt.usage.tokens < 0 ||
      !Number.isSafeInteger(receipt.usage?.cost_cents) || receipt.usage.cost_cents < 0 ||
      !Array.isArray(receipt.source_refs) || receipt.source_refs.length > 32 ||
      receipt.source_refs.some(ref => !nonempty(ref)) || new Set(receipt.source_refs).size !== receipt.source_refs.length) {
      throw new Error("Peer completed without valid evidence for every required check");
    }
  }
  return { ...clone(result), taskId: task.id, protocolStatus: taskStateToJSON(task.status.state) };
}

/** No retries or redirects, and credentials are restricted to the configured origin. */
export async function createA2AClient({ url, token, timeoutMs = 35_000, maxResponseBytes = 1048576, fetchImpl = globalThis.fetch } = {}) {
  const base = endpoint(url);
  tokenDigest(token);
  boundedInteger(timeoutMs, "timeoutMs", 10, 3_600_000);
  boundedInteger(maxResponseBytes, "maxResponseBytes", 1024, 16777216);
  const guardedFetch = async (input, init = {}) => {
    const target = endpoint(input instanceof Request ? input.url : String(input));
    if (target.origin !== base.origin) throw new Error("A2A peer attempted cross-origin credential forwarding");
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    headers.set("Authorization", `Bearer ${token}`);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const response = await fetchImpl(input, { ...init, headers, redirect: "error", signal });
    if (Number(response.headers.get("content-length")) > maxResponseBytes) {
      await response.body?.cancel();
      throw new Error("A2A response exceeds configured byte limit");
    }
    if (!response.body) return response;
    let bytes = 0;
    const limited = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxResponseBytes) throw new Error("A2A response exceeds configured byte limit");
        controller.enqueue(chunk);
      },
    }));
    return new Response(limited, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  const resolver = new DefaultAgentCardResolver({ fetchImpl: guardedFetch });
  const card = await resolver.resolve(base.href);
  if (!card.capabilities?.extensions?.some(e => e.uri === BUAP_A2A_EXTENSION)) throw new Error("Peer does not advertise the BUAP handoff extension");
  for (const iface of card.supportedInterfaces ?? []) {
    if (endpoint(iface.url).origin !== base.origin) throw new Error("Agent Card points outside the configured origin");
  }
  const sdk = await new ClientFactory({ transports: [new JsonRpcTransportFactory({ fetchImpl: guardedFetch })], cardResolver: resolver })
    .createFromAgentCard(card);
  const options = { serviceParameters: { "A2A-Extensions": BUAP_A2A_EXTENSION } };
  return {
    card, sdk,
    async send(envelope, requestOptions = {}) {
      const task = await sdk.sendMessage(handoffMessage(envelope), { ...requestOptions,
        serviceParameters: { ...options.serviceParameters, ...requestOptions.serviceParameters } });
      return readA2AResult(task, envelope);
    },
    get(taskId, requestOptions = {}) { return sdk.getTask({ id: taskId, tenant: "", historyLength: 0 }, requestOptions); },
    cancel(taskId, requestOptions = {}) { return sdk.cancelTask({ id: taskId, tenant: "" }, requestOptions); },
  };
}
