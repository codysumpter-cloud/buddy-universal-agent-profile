import { createHandoff, inspectToolAction } from "./index.mjs";
import { inspectMission } from "./doctor.mjs";

/**
 * Advance one read-only step using host-owned routes in configured priority order.
 * The host supplies the mission, verified route registrations and evidence-producing
 * callbacks. A model may consume the handoff, but never registers routes or writes receipts.
 */
export async function advanceMission(mission, {
  store, expectedRevision, routes = [], scope, sources = [], stepId, context, timeoutMs,
} = {}) {
  mission.assertConsistent();
  if (!Array.isArray(routes)) throw new TypeError("routes must be an array");
  if (context !== undefined && typeof context !== "function") throw new TypeError("context must be a function");
  if (timeoutMs !== undefined && !(Number.isSafeInteger(timeoutMs) && timeoutMs > 0)) {
    throw new TypeError("timeoutMs must be a positive integer");
  }
  const checkpoint = await store.read({
    profileHash: mission.runtime.profileHash, missionHash: mission.manifestHash,
  });
  if ((checkpoint?.revision ?? null) !== expectedRevision ||
      (checkpoint && checkpoint.mission.checksum !== mission.snapshot().checksum)) {
    throw new Error("mission checkpoint conflict; reload and reconcile before dispatch");
  }

  const diagnosis = inspectMission(mission);
  if (diagnosis.requires_reconciliation.length || diagnosis.requires_usage_reconciliation.length) {
    return { status: "reconcile", revision: expectedRevision, diagnosis };
  }
  const candidates = stepId === undefined ? diagnosis.ready : diagnosis.ready.filter(id => id === stepId);
  // Static scope/sources describe one step. Without stepId or a per-step context callback they
  // are only safe when exactly one step is ready; otherwise another step could receive them.
  if (!context && stepId === undefined && diagnosis.ready.length > 1) {
    return { status: "blocked", revision: expectedRevision, reason: "ambiguous_context",
      unrouted_steps: candidates, diagnosis };
  }
  for (const id of candidates) {
    const step = mission.step(id);
    const route = routes.find(candidate =>
      candidate.available === true && candidate.sideEffect === false &&
      candidate.action === step.action && step.capabilities.includes(candidate.capability) &&
      typeof candidate.execute === "function" &&
      inspectToolAction(mission.runtime, {
        action: step.action, capability: candidate.capability, untrustedSource: candidate.untrustedSource,
      }).decision === "allow");
    if (!route) continue;

    const stepContext = context ? await context(step) : { scope, sources };
    const handoff = createHandoff(mission.runtime, mission.manifest, id, {
      scope: stepContext?.scope, sources: stepContext?.sources ?? [], requestId: `${mission.manifestHash}:${id}`,
    });
    const claim = mission.begin(id);
    if (!claim.started) return { status: "blocked", revision: expectedRevision, decision: claim.decision };
    const started = await store.save(mission, { expectedRevision });
    let receipt;
    let failure;
    let result;
    let usage;
    let errorName;
    const controller = new AbortController();
    let timer;
    try {
      const run = Promise.resolve(route.execute(handoff, { signal: controller.signal }));
      result = timeoutMs === undefined ? await run : await Promise.race([run, new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error("executor timed out"), { name: "TimeoutError" }));
        }, timeoutMs);
      })]);
    } catch (error) {
      errorName = typeof error?.name === "string" ? error.name.slice(0, 64) : "Error";
      failure = errorName === "TimeoutError" ? "executor_timeout" : "executor_error";
    } finally {
      clearTimeout(timer);
    }
    if (!failure) {
      try {
        const { result_ref, checks, sources: evidenceSources } = result ?? {};
        if (result?.usage) usage = { tokens: result.usage.tokens, cost_cents: result.usage.cost_cents };
        const evidence = Array.isArray(checks) ? checks.map(check => ({
          name: check?.name, status: check?.status, evidence_ref: check?.evidence_ref,
        })) : checks;
        receipt = mission.complete(id, { result_ref, checks: evidence, usage, sources: evidenceSources });
      } catch {
        failure = "invalid_execution_evidence";
      }
    }
    if (failure) {
      const spent = mission.snapshot().spent;
      const measured = ["tokens", "cost_cents"].every(key =>
        Number.isSafeInteger(usage?.[key]) && usage[key] >= 0 && Number.isSafeInteger(spent[key] + usage[key]));
      mission.fail(id, { reason: failure, usage: measured ? usage : undefined });
    }
    const finished = await store.save(mission, { expectedRevision: started.revision });
    return { status: failure ? "failed" : "advanced", revision: finished.revision, step: id, receipt, failure,
      ...(errorName ? { error_name: errorName } : {}) };
  }

  return {
    status: diagnosis.health === "completed" ? "completed" : "blocked",
    revision: expectedRevision,
    unrouted_steps: candidates,
    diagnosis,
  };
}
