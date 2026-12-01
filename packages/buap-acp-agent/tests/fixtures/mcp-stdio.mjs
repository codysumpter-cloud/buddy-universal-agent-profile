import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { appendFileSync } from "node:fs";
import { makeServer } from "./mcp-fixture.mjs";

const marker = process.env.BUAP_TEST_MARKER;
if (marker) appendFileSync(marker, JSON.stringify({ event: "spawn", pid: process.pid }) + "\n");
await makeServer({ marker, secret: process.env.BUAP_TEST_SECRET }).connect(new StdioServerTransport());
