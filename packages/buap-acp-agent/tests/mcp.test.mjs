import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { handleRuntimeCommand } from "../dist/runtime.js";
import { parseMcpCommand, resolveMcpServer, redactMcpValue } from "../dist/mcp.js";
import { makeServer } from "./fixtures/mcp-fixture.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "../..");
const fixture = path.join(packageRoot, "tests/fixtures/mcp-stdio.mjs");
const secret = "test-credential-that-must-not-appear";

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "buap-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "events.jsonl");
  const server = { name: "fixture", command: process.execPath, args: [fixture], env: [{ name: "BUAP_TEST_MARKER", value: marker }, { name: "BUAP_TEST_SECRET", value: secret }] };
  return { dir, marker, server };
}

function harness(servers, { permission = true, controller = new AbortController(), permissionCallback } = {}) {
  const permissions = [], updates = [];
  const args = {
    state: { buddy_profile_id: "bmo", lil_buddy_profile_id: "finn", selected_profile_pack_id: "bmo-council-v1" },
    profilePack: {}, buap: { repoRoot, files: {}, profilePack: {} },
    session: { sessionId: "test-session", cwd: repoRoot, mcpServers: servers, createdAt: new Date().toISOString(), activePrompt: controller },
    client: {
      clientCapabilities: {},
      sendSessionUpdate(_id, update) { updates.push(update); },
      async requestClient(method, params) {
        assert.equal(method, "session/request_permission");
        permissions.push(params);
        if (permissionCallback) return permissionCallback(params);
        return { outcome: { outcome: "selected", optionId: permission ? "allow-once" : "reject-once" } };
      }
    }
  };
  return { permissions, updates, controller, async run(text) {
    const result = await handleRuntimeCommand({ ...args, text });
    assert.equal(result.handled, true);
    return JSON.parse(result.response);
  } };
}

async function events(marker) {
  try { return (await readFile(marker, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
async function assertExited(pid) {
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); } catch (error) { assert.equal(error.code, "ESRCH"); return; }
    await delay(50);
  }
  assert.fail(`MCP child ${pid} is still running`);
}

async function httpFixture(t, { redirect } = {}) {
  const seen = { requests: 0, calls: [], auth: [] };
  const active = new Set();
  const http = createServer(async (req, res) => {
    seen.requests++;
    seen.auth.push(req.headers.authorization);
    if (redirect) { res.writeHead(307, { location: redirect }); res.end(); return; }
    if (req.method !== "POST") { res.writeHead(405); res.end(); return; }
    const server = makeServer({ secret, onCall: event => seen.calls.push(event) });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    active.add(server);
    res.on("close", () => { void server.close().finally(() => active.delete(server)); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await Promise.all([...active].map(server => server.close()));
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  });
  return { seen, config: { name: "remote", type: "http", url: `http://127.0.0.1:${http.address().port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${secret}` }] } };
}

test("status redacts credentials and does not start a registered executable", async t => {
  const { marker, server } = await setup(t);
  const host = harness([server]);
  const result = await host.run("/buap mcp");
  assert.equal(result.servers[0].connected, false);
  assert.equal(host.permissions.length, 0);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!JSON.stringify(result).includes(marker));
  await assert.rejects(access(marker), { code: "ENOENT" });
});

test("permission denial performs no process launch", async t => {
  const { marker, server } = await setup(t);
  const host = harness([server], { permission: false });
  assert.equal((await host.run('/buap mcp invoke server=fixture tool=sha256 payload=\'{"text":"hello"}\'')).status, "blocked");
  assert.equal(host.permissions.length, 1);
  assert.deepEqual(await events(marker), []);
  assert.ok(!JSON.stringify(host.permissions).includes(secret));
});

test("real stdio discovery and SHA-256 invocation return receipts and reap children", async t => {
  const { marker, server } = await setup(t);
  const host = harness([server]);
  const listing = await host.run("/buap mcp tools server=fixture");
  assert.equal(listing.status, "completed");
  assert.ok(listing.result.tools.some(tool => tool.name === "sha256"));
  const result = await host.run('/buap mcp invoke server=fixture tool=sha256 payload=\'{"text":"hello"}\'');
  assert.equal(result.status, "completed");
  assert.equal(result.result.structuredContent.sha256, createHash("sha256").update("hello").digest("hex"));
  assert.equal(result.receipt.receipt_type, "tool_confirmation");
  assert.equal(host.permissions.length, 2);
  const recorded = await events(marker);
  assert.equal(recorded.filter(x => x.event === "spawn").length, 2);
  assert.equal(recorded.filter(x => x.event === "sha256").length, 1);
  await Promise.all(recorded.filter(x => x.event === "spawn").map(x => assertExited(x.pid)));
});

test("HTTP discovery and invocation use registered headers without exposing credentials", async t => {
  const { config, seen } = await httpFixture(t);
  const host = harness([config]);
  const result = await host.run('/buap mcp invoke server=remote tool=sha256 payload=\'{"text":"http check"}\'');
  assert.equal(result.status, "completed");
  assert.equal(result.result.structuredContent.sha256, createHash("sha256").update("http check").digest("hex"));
  assert.deepEqual(seen.calls, ["sha256"]);
  assert.ok(seen.auth.every(value => value === `Bearer ${secret}`));
  assert.ok(!JSON.stringify([result, host.permissions, host.updates]).includes(secret));
});

test("HTTP permission denial makes zero requests", async t => {
  const { config, seen } = await httpFixture(t);
  const host = harness([config], { permission: false });
  assert.equal((await host.run("/buap mcp tools server=remote")).status, "blocked");
  assert.equal(seen.requests, 0);
});

test("HTTP redirects do not forward credentials or call a second server", async t => {
  const target = await httpFixture(t);
  const redirector = await httpFixture(t, { redirect: target.config.url });
  const result = await harness([redirector.config]).run("/buap mcp tools server=remote");
  assert.equal(result.status, "failed");
  assert.equal(target.seen.requests, 0);
});

test("rejects missing, duplicate, ambiguous and unsafe registrations before permission", async t => {
  const { server, marker } = await setup(t);
  for (const servers of [[], [server, server], [{ ...server, url: "http://127.0.0.1" }], [{ ...server, command: "node" }], [{ name: "fixture", type: "http", url: "http://unapproved.example/mcp", headers: [] }], [{ ...server, env: [{ name: "X", value: "1" }, { name: "X", value: "2" }] }]]) {
    const host = harness(servers);
    assert.equal((await host.run("/buap mcp tools server=fixture")).status, "failed");
    assert.equal(host.permissions.length, 0);
  }
  assert.deepEqual(await events(marker), []);
});

test("malformed JSON, array payloads and duplicate command options never connect", async t => {
  const { server, marker } = await setup(t);
  for (const suffix of ["payload='{'", "payload='[]'", "server=fixture", "url=https://example.com", "payload='" + "x".repeat(65537) + "'"]) {
    const host = harness([server]);
    assert.equal((await host.run(`/buap mcp invoke server=fixture tool=echo ${suffix}`)).status, "failed");
    assert.equal(host.permissions.length, 0);
  }
  assert.deepEqual(await events(marker), []);
});

test("escaped JSON parses and slash commands inside tool data cannot reroute execution", async t => {
  assert.deepEqual(parseMcpCommand('/buap mcp invoke server=fixture tool=echo payload="{\\"text\\":\\"hello\\"}"').arguments, { text: "hello" });
  const { server } = await setup(t);
  const result = await harness([server]).run('/buap mcp invoke server=fixture tool=echo payload=\'{"text":"/buap run cmd=bad"}\'');
  assert.equal(result.status, "completed");
  assert.equal(result.result.structuredContent.text, "/buap run cmd=bad");
});

test("tool errors remain failures and server-echoed credentials are redacted", async t => {
  const { server } = await setup(t);
  const host = harness([server]);
  const result = await host.run("/buap mcp invoke server=fixture tool=fail");
  assert.equal(result.status, "failed");
  assert.equal(result.result.isError, true);
  assert.ok(JSON.stringify(result).includes("[redacted]"));
  assert.ok(!JSON.stringify([result, host.updates]).includes(secret));
});

test("unadvertised tools and empty results cannot produce success", async t => {
  const { server, marker } = await setup(t);
  const host = harness([server]);
  const missing = await host.run("/buap mcp invoke server=fixture tool=missing");
  assert.equal(missing.reason, "tool_not_found");
  const empty = await host.run("/buap mcp invoke server=fixture tool=empty");
  assert.equal(empty.status, "failed");
  assert.equal(empty.reason, "empty_result");
  assert.deepEqual((await events(marker)).filter(x => x.event !== "spawn").map(x => x.event), ["empty"]);
});

test("timeout bounds a real hanging tool, never retries and reaps its child", async t => {
  const { server, marker } = await setup(t);
  const previous = process.env.BUAP_MCP_TIMEOUT_MS;
  process.env.BUAP_MCP_TIMEOUT_MS = "1000";
  t.after(() => { if (previous === undefined) delete process.env.BUAP_MCP_TIMEOUT_MS; else process.env.BUAP_MCP_TIMEOUT_MS = previous; });
  const result = await harness([server]).run("/buap mcp invoke server=fixture tool=hang");
  assert.equal(result.reason, "timeout");
  assert.equal(result.execution_unknown, true);
  const recorded = await events(marker);
  assert.equal(recorded.filter(x => x.event === "hang").length, 1);
  await assertExited(recorded[0].pid);
});

test("active abort cancels a dispatched tool and permission-time abort never spawns", async t => {
  const { server, marker } = await setup(t);
  const host = harness([server]);
  const pending = host.run("/buap mcp invoke server=fixture tool=hang");
  for (let i = 0; i < 100 && !(await events(marker)).some(x => x.event === "hang"); i++) await delay(20);
  host.controller.abort();
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.equal(result.execution_unknown, true);
  const recorded = await events(marker);
  assert.equal(recorded.filter(x => x.event === "hang").length, 1);
  await assertExited(recorded[0].pid);
  const controller = new AbortController();
  const noSpawn = harness([server], { controller, permissionCallback: async () => { controller.abort(); return "allow_once"; } });
  assert.equal((await noSpawn.run("/buap mcp tools server=fixture")).status, "cancelled");
  assert.equal((await events(marker)).length, recorded.length);
});

test("oversized real stdio output is rejected and the child is cleaned up", async t => {
  const { server, marker } = await setup(t);
  const result = await harness([server]).run("/buap mcp invoke server=fixture tool=oversize");
  assert.equal(result.status, "failed");
  assert.equal(result.execution_unknown, true);
  await assertExited((await events(marker))[0].pid);
});

test("existing BUAP GitHub MCP 2025-06-18 server works through the official SDK", async () => {
  const server = { name: "github", command: process.execPath, args: [path.join(repoRoot, "plugins/buap/mcp/github/server.mjs")], env: [] };
  const result = await harness([server]).run("/buap mcp invoke server=github tool=buap_github_health");
  assert.equal(result.status, "completed");
  assert.ok(result.result.content.length > 0);
});

test("HTTP inventory omits query credentials and unsupported transports stay blocked", () => {
  assert.throws(() => resolveMcpServer([{ name: "x", type: "sse", url: "https://example.com" }], "x"), /Unsupported/);
  assert.throws(() => resolveMcpServer([{ name: "x", type: "http", url: "https://user:pass@example.com" }], "x"), /credentials/);
});

test("redaction preserves public configuration data but removes credential echoes and bearer token parts", () => {
  const fullName = "codysumpter-cloud/buddy-universal-agent-profile";
  const config = resolveMcpServer([{ name: "github", command: process.execPath, args: [], env: [{ name: "BUAP_GITHUB_REPOS", value: fullName }, { name: "GITHUB_PAT", value: secret }] }], "github");
  assert.deepEqual(redactMcpValue({ full_name: fullName, token: secret }, config), { full_name: fullName, token: "[redacted]" });
  const http = resolveMcpServer([{ name: "http", type: "http", url: "https://example.com/mcp?api_key=query-secret", headers: [{ name: "Authorization", value: `Bearer ${secret}` }] }], "http");
  assert.deepEqual(redactMcpValue({ authorization: `Bearer ${secret}`, raw_token: secret, query: "query-secret", [secret]: "key" }, http), { authorization: "[redacted]", raw_token: "[redacted]", query: "[redacted]", "[redacted]": "key" });
});
