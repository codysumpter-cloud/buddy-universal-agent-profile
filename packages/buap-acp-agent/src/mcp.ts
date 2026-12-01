import path from "node:path";
import { Client, StreamableHTTPClientTransport, type CallToolResult, type ListToolsResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_TOOLS = 512;
const NAME = /^[a-zA-Z0-9_.:-]{1,128}$/;

type NameValue = { name: string; value: string };
export type McpServerConfig =
  | { name: string; type: "stdio"; command: string; args: string[]; env: NameValue[] }
  | { name: string; type: "http"; url: string; headers: NameValue[] };

export class McpOperationError extends Error {
  constructor(public readonly code: string, message: string, public readonly executionUnknown = false) {
    super(message);
    this.name = "McpOperationError";
  }
}

function invalid(message: string): never { throw new McpOperationError("invalid_input", message); }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function pairs(value: unknown, kind: "env" | "headers"): NameValue[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128) invalid(`MCP ${kind} must be a bounded name/value array.`);
  const seen = new Set<string>();
  return value.map(entry => {
    if (!record(entry) || typeof entry.name !== "string" || typeof entry.value !== "string" ||
      entry.value.length > 8192 || /[\r\n\0]/.test(entry.value)) invalid(`Invalid MCP ${kind} entry.`);
    const key = kind === "headers" ? entry.name.toLowerCase() : entry.name;
    const pattern = kind === "headers" ? /^[!#$%&'*+.^_`|~0-9a-z-]+$/ : /^[a-zA-Z_][a-zA-Z0-9_]*$/;
    if (!pattern.test(key) || seen.has(key)) invalid(`Invalid or duplicate MCP ${kind} name.`);
    if (kind === "headers" && ["host", "content-length", "connection", "transfer-encoding", "mcp-session-id", "mcp-protocol-version"].includes(key)) {
      invalid("MCP transport-managed HTTP headers cannot be overridden.");
    }
    seen.add(key);
    return { name: entry.name, value: entry.value };
  });
}

/** Resolve only a server registered by this ACP session; never accept a URL or command from a prompt. */
export function resolveMcpServer(servers: unknown[], name: string): McpServerConfig {
  if (!NAME.test(name)) invalid("A valid registered MCP server name is required.");
  const matches = servers.filter(server => record(server) && server.name === name);
  if (matches.length !== 1) throw new McpOperationError("server_not_registered", "MCP server must have exactly one matching session registration.");
  const server = matches[0] as Record<string, unknown>;
  if (server.type === "http") {
    if (server.command !== undefined || server.args !== undefined || server.env !== undefined || typeof server.url !== "string") invalid("Ambiguous MCP transport configuration.");
    let url: URL;
    try { url = new URL(server.url); } catch { invalid("Invalid registered MCP URL."); }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.hash) {
      invalid("MCP requires HTTPS, or HTTP on loopback, without URL credentials or fragments.");
    }
    return { name, type: "http", url: url.href, headers: pairs(server.headers, "headers") };
  }
  if (server.type !== undefined && server.type !== "stdio") invalid("Unsupported MCP transport; use stdio or HTTP.");
  if (server.url !== undefined || server.headers !== undefined || typeof server.command !== "string" ||
    !path.isAbsolute(server.command) || server.command.includes("\0")) invalid("MCP stdio requires an absolute executable path and no HTTP configuration.");
  if (!Array.isArray(server.args) || server.args.length > 128 || server.args.some(arg => typeof arg !== "string" || arg.length > 8192 || arg.includes("\0"))) {
    invalid("MCP stdio requires a bounded string argument array.");
  }
  return { name, type: "stdio", command: server.command, args: [...server.args] as string[], env: pairs(server.env, "env") };
}

/** Safe inventory: never serialize raw session configuration, environment values, or HTTP headers. */
export function describeMcpServer(server: McpServerConfig): Record<string, unknown> {
  if (server.type === "stdio") return { name: server.name, transport: "stdio", command: server.command, argument_count: server.args.length, environment_names: server.env.map(x => x.name) };
  const url = new URL(server.url);
  return { name: server.name, transport: "http", origin: url.origin, header_names: server.headers.map(x => x.name) };
}

export function mcpInventory(servers: unknown[]): Record<string, unknown>[] {
  return servers.slice(0, 128).map((raw, index) => {
    const name = record(raw) && typeof raw.name === "string" && NAME.test(raw.name) ? raw.name : undefined;
    try { return { ...describeMcpServer(resolveMcpServer(servers, name ?? "")), connected: false }; }
    catch { return { ...(name ? { name } : { index }), status: "invalid_configuration", connected: false }; }
  });
}

export function parseMcpCommand(text: string): { operation: "status" | "list" | "invoke"; server?: string; tool?: string; arguments?: Record<string, unknown> } {
  const match = /^\/buap mcp(?:\s+(tools|invoke))?(?:\s+|$)/i.exec(text.trim());
  if (!match) invalid("Use /buap mcp, /buap mcp tools, or /buap mcp invoke.");
  const rest = text.trim().slice(match[0].length);
  const values: Record<string, string> = {};
  const pattern = /\s*([a-z_]+)=("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s]+)/gy;
  let offset = 0;
  while (offset < rest.length) {
    if (!rest.slice(offset).trim()) break;
    pattern.lastIndex = offset;
    const field = pattern.exec(rest);
    if (!field || !["server", "tool", "payload"].includes(field[1]) || field[1] in values) invalid("MCP arguments must be unique server=, tool=, or payload= values.");
    const raw = field[2];
    try {
      values[field[1]] = raw.startsWith('"') ? JSON.parse(raw) : raw.startsWith("'") ? raw.slice(1, -1).replace(/\\'/g, "'") : raw;
    } catch { invalid("Invalid quoted MCP argument."); }
    offset = pattern.lastIndex;
  }
  if (!match[1]) {
    if (Object.keys(values).length) invalid("MCP status takes no arguments.");
    return { operation: "status" };
  }
  if (!values.server || !NAME.test(values.server)) invalid("A registered MCP server= name is required.");
  if (match[1].toLowerCase() === "tools") {
    if (values.tool !== undefined || values.payload !== undefined) invalid("MCP tools accepts only server=.");
    return { operation: "list", server: values.server };
  }
  if (!values.tool || !NAME.test(values.tool)) invalid("MCP invoke requires a valid tool= name.");
  let args: unknown;
  const payload = values.payload ?? "{}";
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) invalid("MCP payload exceeds 64 KiB.");
  try { args = JSON.parse(payload); } catch { invalid("MCP payload must be valid JSON."); }
  if (!record(args)) invalid("MCP payload must be a JSON object.");
  return { operation: "invoke", server: values.server, tool: values.tool, arguments: args };
}

/** Scrub configured credential values from server-controlled strings, including tool error results. */
export function redactMcpValue<T>(value: T, server: McpServerConfig): T {
  const sensitive = /secret|password|passwd|token|api.?key|authorization|authentication|credential|cookie|private.?key|session.?id|(?:^|[_-])(?:key|pat|auth|bearer)(?:$|[_-])/i;
  const secrets: string[] = [];
  const collectUrl = (raw: string) => {
    try {
      const url = new URL(raw);
      if (url.password) secrets.push(url.password, decodeURIComponent(url.password));
      for (const [name, data] of url.searchParams) if (sensitive.test(name)) secrets.push(data);
    } catch { /* Ordinary configuration values need no URL processing. */ }
  };
  for (const item of server.type === "stdio" ? server.env : server.headers) {
    if (sensitive.test(item.name)) {
      secrets.push(item.value);
      const bearer = /^(?:Bearer|Basic)\s+(.+)$/i.exec(item.value);
      if (bearer) secrets.push(bearer[1]);
    }
    collectUrl(item.value);
  }
  if (server.type === "http") collectUrl(server.url);
  const unique = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  const scrub = (item: unknown): unknown => {
    if (typeof item === "string") return unique.reduce((text, secret) => text.split(secret).join("[redacted]"), item);
    if (Array.isArray(item)) return item.map(scrub);
    if (record(item)) return Object.fromEntries(Object.entries(item).map(([key, data]) => [scrub(key), scrub(data)]));
    return item;
  };
  return scrub(value) as T;
}

export type McpOperationOptions = {
  operation: "list" | "invoke";
  tool?: string;
  arguments?: Record<string, unknown>;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** Transport primitive. The host MUST authorize before calling; runtime.ts supplies the ACP permission boundary. */
export async function executeMcpOperation(server: McpServerConfig, options: McpOperationOptions): Promise<CallToolResult | ListToolsResult> {
  const timeoutMs = options.timeoutMs ?? 30000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) invalid("MCP timeout must be 1..120000 milliseconds.");
  if (options.signal?.aborted) throw new McpOperationError("cancelled", "MCP operation cancelled before connection.");
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("cancelled"));
  options.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const client = new Client({ name: "buap-acp-agent", version: "0.4.0" }, {
    capabilities: {}, listMaxPages: 8, inputRequired: { autoFulfill: false },
    // A single ordinary handshake also supports the existing BUAP GitHub MCP server.
    // Auto negotiation would launch an extra stdio probe process.
    versionNegotiation: { mode: "legacy" }
  });
  let invoked = false;
  const transport = server.type === "stdio"
    ? new StdioClientTransport({ command: server.command, args: server.args, env: Object.fromEntries(server.env.map(x => [x.name, x.value])), cwd: options.cwd, stderr: "ignore", maxBufferSize: MAX_MESSAGE_BYTES })
    : new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: Object.fromEntries(server.headers.map(x => [x.name, x.value])), redirect: "error" },
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
        onInsufficientScope: "throw", maxStepUpRetries: 0,
        fetch: async (input, init) => {
          const response = await fetch(input, { ...init, redirect: "error", signal: AbortSignal.any([controller.signal, ...(init?.signal ? [init.signal] : [])]) });
          if (!response.body) return response;
          if (Number(response.headers.get("content-length")) > MAX_MESSAGE_BYTES) {
            await response.body.cancel();
            throw new McpOperationError("response_limit", "MCP response exceeds 1 MiB.");
          }
          let size = 0;
          const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, stream) {
            size += chunk.byteLength;
            if (size > MAX_MESSAGE_BYTES) { stream.error(new McpOperationError("response_limit", "MCP response exceeds 1 MiB.")); return; }
            stream.enqueue(chunk);
          } }));
          return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
        }
      });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([client.close().catch(() => {}), new Promise<void>(resolve => { deadline = setTimeout(resolve, 5000); })]);
    } finally { clearTimeout(deadline); }
  })();
  const closeOnAbort = () => { void close(); };
  controller.signal.addEventListener("abort", closeOnAbort, { once: true });
  try {
    const requestOptions = { signal: controller.signal, timeout: timeoutMs, maxTotalTimeout: timeoutMs };
    await client.connect(transport, requestOptions);
    const listing = await client.listTools(undefined, requestOptions);
    if (listing.tools.length > MAX_TOOLS || Buffer.byteLength(JSON.stringify(listing)) > MAX_MESSAGE_BYTES) throw new McpOperationError("response_limit", "MCP tool listing exceeds the configured limit.");
    if (new Set(listing.tools.map(tool => tool.name)).size !== listing.tools.length) throw new McpOperationError("ambiguous_tool", "MCP server returned duplicate tool names.");
    if (options.operation === "list") return redactMcpValue(listing, server);
    const tool = listing.tools.find(item => item.name === options.tool);
    if (!tool) throw new McpOperationError("tool_not_found", "Requested MCP tool is not advertised by this server.");
    controller.signal.throwIfAborted();
    invoked = true;
    const result = await client.callTool({ name: tool.name, arguments: options.arguments ?? {} }, { ...requestOptions, toolDefinition: tool });
    if ((!Array.isArray(result.content) || result.content.length === 0) && result.structuredContent === undefined) {
      throw new McpOperationError("empty_result", "MCP tool returned no result content; downstream state is unverified.", true);
    }
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_MESSAGE_BYTES) throw new McpOperationError("response_limit", "MCP result exceeds 1 MiB.", true);
    return redactMcpValue(result, server);
  } catch (error) {
    if (controller.signal.aborted) {
      const cancelled = options.signal?.aborted === true;
      throw new McpOperationError(cancelled ? "cancelled" : "timeout", `MCP operation ${cancelled ? "cancelled" : "timed out"}.${invoked ? " Remote outcome is unknown; no retry was attempted." : ""}`, invoked);
    }
    if (error instanceof McpOperationError) throw error;
    // SDK/HTTP/process errors can contain endpoint credentials or remote response bodies.
    throw new McpOperationError("transport_error", `MCP transport or protocol failed.${invoked ? " Remote outcome is unknown; no retry was attempted." : " Check the registered server and credentials."}`, invoked);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    controller.signal.removeEventListener("abort", closeOnAbort);
    await close();
  }
}
