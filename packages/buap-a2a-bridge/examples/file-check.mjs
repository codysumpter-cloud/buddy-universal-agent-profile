import { randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { AgentProfileRuntime } from "../../buap-agent-profile/src/index.mjs";
import { createHandoff } from "../../buap-mission-control/src/index.mjs";
import { createA2ABridge, createA2AClient } from "../src/index.mjs";

const profile = {
  schema: "prismtek-agent-profile-v1", id: "file-checker", display_name: "File Checker",
  relationship_role: "buddy", kind: "specialist", mission: "Verify an explicitly scoped local file.",
  goals: ["Return verifiable evidence"], responsibilities: ["Hash the allowed source file"],
  identity: { name_source: "user" }, model: { strategy: "host_default" },
  memory: { namespace: "agents/file-checker", shared_context: [], write_scopes: [], proactive_learning: false },
  execution: { preferred_targets: ["local_computer"], background_allowed: false, max_concurrent_tasks: 1 },
  capabilities: { required: ["files"], optional: [], denied: [] },
  autonomy: { proactive_research: false, create_tasks: false, schedule_tasks: false },
  action_rules: [{ match: "file.verify", behavior: "allow" }], channels: ["cli"], schedules: [],
};
const receiver = new AgentProfileRuntime(profile);
const source = fileURLToPath(new URL("../src/index.mjs", import.meta.url));
await readFile(source); // Real capability probe, before binding.
receiver.bindCapability("files", { evidence_ref: `file:${source}` });
const manifest = {
  id: "a2a-file-check", title: "Verify the bridge source",
  budget: { max_tokens: 0, max_cost_cents: 0, max_parallel: 1 },
  steps: [{ id: "hash", title: "Hash the bridge source", action: "file.verify", depends_on: [],
    capabilities: ["files"], checks: ["sha256"], estimated_tokens: 0, estimated_cost_cents: 0 }],
};
const handoff = createHandoff(receiver, manifest, "hash", { requestId: "example-file-check", scope: "bridge-source", sources: [`file:${source}`] });
const token = randomBytes(32).toString("hex");
let executions = 0;
const bridge = createA2ABridge({ runtime: receiver, token, principalId: "example-host",
  authorize: ({ principal, handoff }) => principal.id === "example-host" && handoff.scope === "bridge-source",
  handlers: { "file.verify": async ({ signal }) => {
    executions++;
    const bytes = await readFile(source, { signal });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const evidence = `sha256:${sha256}`;
    return { result_ref: evidence, checks: [{ name: "sha256", status: "pass", evidence_ref: evidence }],
      usage: { tokens: 0, cost_cents: 0 }, sources: [`file:${source}`], output: { bytes: bytes.length, sha256 } };
  } },
});
try {
  const { url } = await bridge.listen();
  const client = await createA2AClient({ url, token });
  const first = await client.send({ handoff, manifest });
  const replay = await client.send({ handoff, manifest });
  if (first.status !== "completed" || replay.status !== "completed" || !replay.replayed || executions !== 1) {
    throw new Error("A2A file verification or idempotency failed");
  }
  console.log(JSON.stringify({ protocol: client.sdk.protocolVersion, executions, first, replay,
    receiver_tasks: receiver.snapshot().tasks.map(({ id, status, result_ref }) => ({ id, status, result_ref })) }, null, 2));
} finally { await bridge.close(); }
