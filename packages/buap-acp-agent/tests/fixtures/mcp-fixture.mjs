import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

export function makeServer({ marker, secret = "", onCall = () => {} } = {}) {
  const server = new McpServer({ name: "buap-mcp-test", version: "1.0.0" });
  const mark = (event) => {
    if (marker) appendFileSync(marker, JSON.stringify({ event, pid: process.pid }) + "\n");
    onCall(event);
  };
  server.registerTool("sha256", { inputSchema: z.object({ text: z.string() }), outputSchema: z.object({ sha256: z.string(), pid: z.number() }) }, async ({ text }) => {
    mark("sha256");
    const result = { sha256: createHash("sha256").update(text).digest("hex"), pid: process.pid };
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });
  server.registerTool("echo", { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => {
    mark("echo");
    return { content: [{ type: "text", text }], structuredContent: { text, pid: process.pid } };
  });
  server.registerTool("fail", {}, async () => {
    mark("fail");
    return { isError: true, content: [{ type: "text", text: `deliberate error ${secret}` }] };
  });
  server.registerTool("empty", {}, async () => { mark("empty"); return { content: [] }; });
  server.registerTool("hang", {}, async () => { mark("hang"); return new Promise(() => {}); });
  server.registerTool("oversize", {}, async () => { mark("oversize"); return { content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] }; });
  return server;
}
