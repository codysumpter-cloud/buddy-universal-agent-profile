#!/usr/bin/env node
/** Real ACP -> MCP execution inside an authenticated A2A mission, with disk recovery. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentProfileRuntime } from "../packages/buap-agent-profile/src/index.mjs";
import { MissionControl } from "../packages/buap-mission-control/src/index.mjs";
import { FileMissionStore } from "../packages/buap-mission-control/src/file-store.mjs";
import { createA2ABridge, createA2AClient } from "../packages/buap-a2a-bridge/src/index.mjs";
import { handleRuntimeCommand } from "../packages/buap-acp-agent/dist/runtime.js";

import { advanceMission } from "../packages/buap-mission-control/src/advance.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const live = process.argv.includes("--live-github");
assert(process.argv.slice(2).every(arg => arg === "--live-github"), "Only --live-github is supported");
const repo = "codysumpter-cloud/buddy-universal-agent-profile";
const serverName = "bundled-github";
const tool = live ? "buap_github_repo" : "buap_github_health";
const payload = live ? { repo } : {};
const capability = live ? "github" : "mcp-config";
const scope = live ? `Read public repository metadata for ${repo}` : "Read bundled MCP configuration health";
// The live probe honors the host's configured egress proxy and trust store.
// This is an explicit demo registration, never general process.env inheritance.
const networkEnvironment = live ? ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS"].filter(name => process.env[name])
  .map(name => ({ name, value: process.env[name] })) : [];
const sha256 = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const profile = id => ({
  schema: "prismtek-agent-profile-v1", id, display_name: id,
  relationship_role: "buddy", kind: "worker", mission: scope,
  goals: ["Return verified evidence"], responsibilities: ["Read", "Verify"],
  identity: { name_source: "organization" },
  memory: { namespace: `agents/${id}`, shared_context: [], write_scopes: [], proactive_learning: false },
  execution: { preferred_targets: ["local_computer"], background_allowed: false, max_concurrent_tasks: 1 },
  capabilities: { required: [], optional: [capability], denied: [] },
  autonomy: { proactive_research: false, create_tasks: false, schedule_tasks: false },
  action_rules: [{ match: "repo.read", behavior: "allow" }, { match: "*", behavior: "deny" }],
  channels: ["cli"], schedules: [],
});
const manifest = {
  id: "connected-smoke", title: scope,
  budget: { max_tokens: 0, max_cost_cents: 0, max_parallel: 1 },
  steps: [{ id: "read", title: scope, action: "repo.read", depends_on: [],
    capabilities: [capability], checks: ["mcp-returned-evidence"],
    estimated_tokens: 0, estimated_cost_cents: 0 }],
};
let permissionRequests = 0;
let handlerExecutions = 0;
const acp = {
  text: `/buap mcp invoke server='${serverName}' tool='${tool}' payload='${JSON.stringify(payload)}'`,
  state: { buddy_profile_id: "bmo", lil_buddy_profile_id: "finn", selected_profile_pack_id: "smoke" },
  profilePack: {}, buap: { repoRoot, files: {}, profilePack: {} },
  session: { sessionId: "connected-smoke", cwd: repoRoot, createdAt: new Date().toISOString(),
    mcpServers: [{ name: serverName, command: process.execPath,
      args: [path.join(repoRoot, "plugins/buap/mcp/github/server.mjs")],
      env: [{ name: "BUAP_GITHUB_REPOS", value: repo }, ...networkEnvironment] }] },
  client: {
    clientCapabilities: {},
    sendSessionUpdate() {},
    async requestClient(method, params) {
      assert.equal(method, "session/request_permission");
      const input = params.toolCall.rawInput;
      // This demo approves only its single known read-only tool; never arbitrary tool requests.
      assert.equal(input.server.name, serverName);
      assert.equal(input.tool, tool);
      assert.deepEqual(input.arguments, payload);
      permissionRequests++;
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    },
  },
};
async function invoke() {
  const command = await handleRuntimeCommand(acp);
  assert.equal(command.handled, true);
  const report = JSON.parse(command.response);
  assert.equal(report.status, "completed", JSON.stringify(report));
  assert.notEqual(report.result.isError, true);
  const text = report.result.content.find(part => part.type === "text")?.text;
  assert.equal(typeof text, "string");
  const data = JSON.parse(text);
  if (live) assert.equal(data.full_name, repo);
  else {
    assert.equal(data.name, "buap-github");
    assert.deepEqual(data.allowlisted_repositories, [repo]);
    assert.equal(data.authenticated, false);
    assert.equal(data.write_tools_enabled, false);
  }
  return { data, proof: `sha256:${sha256(data)}` };
}

const directory = await mkdtemp(path.join(tmpdir(), "buap-connected-"));
let bridge;
try {
  // Only an actual tool result may establish this capability; health does not establish GitHub access.
  const probe = await invoke();
  const sender = new AgentProfileRuntime(profile("smoke-sender"));
  const receiver = new AgentProfileRuntime(profile("smoke-receiver"));
  sender.bindCapability(capability, { evidence_ref: probe.proof });
  receiver.bindCapability(capability, { evidence_ref: probe.proof });
  const mission = new MissionControl(sender, manifest);
  const token = randomBytes(32).toString("hex");
  bridge = createA2ABridge({ runtime: receiver, token, principalId: "smoke-peer",
    authorize: async ({ principal, handoff }) => principal.id === "smoke-peer" &&
      handoff.scope === scope && handoff.action === "repo.read" &&
      handoff.from_agent === "smoke-sender",
    handlers: { "repo.read": async () => {
      handlerExecutions++;
      const result = await invoke();
      return {
        result_ref: result.proof,
        checks: [{ name: "mcp-returned-evidence", status: "pass", evidence_ref: result.proof }],
        usage: { tokens: 0, cost_cents: 0 }, sources: ["plugins/buap/mcp/github/server.mjs"],
        output: result.data,
      };
    } },
  });
  const { url } = await bridge.listen({ port: 0 });
  const client = await createA2AClient({ url, token });
  const store = new FileMissionStore(path.join(directory, "checkpoint.json"));
  let handoff;
  let result;
  const advanced = await advanceMission(mission, {
    store, scope, expectedRevision: null, sources: ["plugins/buap/mcp/github/server.mjs"],
    routes: [{
      action: "repo.read", capability, available: true, sideEffect: false,
      async execute(packet) {
        handoff = packet;
        result = await client.send({ handoff, manifest });
        assert.equal(result.status, "completed");
        assert(result.receipt, "A2A completion must include evidence");
        return { ...result.receipt, sources: result.receipt.source_refs ?? [] };
      },
    }],
  });
  assert.equal(advanced.status, "advanced");
  const fresh = new MissionControl(new AgentProfileRuntime(profile("smoke-sender")), manifest);
  const recovered = await store.restore(fresh, { minimumRevision: advanced.revision });
  assert.equal(fresh.status("read"), "completed");
  assert.equal(fresh.snapshot().receipts.read.result_ref, result.receipt.result_ref);
  assert.equal(fresh.runtime.capabilityReport().connected.length, 0);
  const replay = await client.send({ handoff, manifest });
  assert.equal(replay.status, "completed");
  assert.equal(handlerExecutions, 1, "An identical request must not execute the handler again");
  const report = {
    schema: "prismtek-connected-smoke-v1", checked_at: new Date().toISOString(),
    status: "locally_verified", mode: live ? "public-github-read" : "local-config-health",
    mcp_tool: tool, permission_requests: permissionRequests,
    a2a_handler_executions: handlerExecutions,
    mission_status: fresh.status("read"), checkpoint_revision: recovered.revision,
    capabilities_disconnected_on_restore: recovered.disconnected_capabilities,
    result_ref: result.receipt.result_ref,
    evidence: result.output,
    limitations: ["This checks transport and recovery; it is not a model-quality benchmark.",
      "A2A duplicate suppression is scoped to this running server; a restart requires external reconciliation.",
      ...(live ? [] : ["MCP health confirms local configuration and transport, not live GitHub access."])],
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} finally {
  if (bridge) await bridge.close();
  await rm(directory, { recursive: true, force: true });
}
