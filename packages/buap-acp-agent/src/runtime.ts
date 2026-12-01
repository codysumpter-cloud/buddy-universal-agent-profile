import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import { executeMcpOperation, resolveMcpServer, describeMcpServer, mcpInventory, parseMcpCommand, redactMcpValue, McpOperationError } from "./mcp.js";
import { askHermes, hermesConfig, hermesStatus, probeHermes } from "@prismtek/buap-hermes-bridge";
import { askHermesCli, probeHermesCli } from "@prismtek/buap-hermes-bridge/cli";
import {
  buildIndex,
  searchIndex,
  type VaultIndex,
  type VaultHit
} from "@prismtek/buap-knowledge-vault";
import {
  listNotes,
  createNote,
  listReminders,
  createReminder,
  isSupported as appleIsSupported
} from "@prismtek/buap-apple-notes-reminders";
import {
  planHatchPet,
  verifyPetArtifact,
  type HatchPetRequest
} from "@prismtek/buap-hatch-pet";

const execFileAsync = promisify(execFile);

export type PersonalizationState = {
  user_display_name?: string;
  buddy_display_name?: string;
  buddy_name_source?: "user" | "self";
  lil_buddy_display_name?: string;
  lil_buddy_name_source?: "user" | "self";
  buddy_profile_id: string;
  lil_buddy_profile_id: string;
  selected_profile_pack_id: string;
  updated_at?: string;
  first_run_personalization_complete?: boolean;
};

export type Profile = {
  id: string;
  display_name?: string;
  role?: string;
  best_for?: string[];
  personality?: string;
  moves?: string[];
  passive?: string;
  default_slot_recommendation?: string;
};

export type ProfilePack = {
  profile_pack_id?: string;
  profiles?: Profile[];
};

export type LoadedBuap = {
  repoRoot: string;
  files: Record<string, string>;
  profilePack: ProfilePack;
};

export type SessionState = {
  sessionId: string;
  cwd?: string;
  mcpServers: unknown[];
  createdAt: string;
  /** Active host-owned prompt cancellation; never persisted or serialized. */
  activePrompt?: AbortController;
  /** Bounded non-durable chat history scoped to one ACP session; Hermes retains its own state separately. */
  hermesHistory?: Array<{ role: "user" | "assistant"; content: string }>;
};

export type AcpClientBridge = {
  clientCapabilities: Record<string, unknown>;
  sendSessionUpdate(sessionId: string, update: Record<string, unknown>): void;
  requestClient(method: string, params: Record<string, unknown>): Promise<unknown>;
};

type RuntimeArgs = {
  text: string;
  state: PersonalizationState;
  profilePack: ProfilePack;
  buap: LoadedBuap;
  session?: SessionState;
  client?: AcpClientBridge;
};

type RuntimeResult = {
  handled: boolean;
  response: string;
};

type PermissionOutcome =
  | "allow_once"
  | "reject_once"
  | "reject_always"
  | "cancelled"
  | { outcome?: "cancelled" }
  | { outcome?: "selected"; optionId?: string };

type FsReadResult = { content?: string };
type TerminalCreateResult = { terminalId?: string };
type TerminalOutputResult = {
  output?: string;
  truncated?: boolean;
  exitStatus?: { exitCode?: number | null; signal?: string | null };
};
type TerminalWaitResult = { exitCode?: number | null; signal?: string | null };

const RUNTIME_COMMANDS = [
  { name: "buap help", description: "Show BUAP ACP runtime commands." },
  { name: "buap hermes status", description: "Show safe Hermes runtime configuration and delegated capability inventory." },
  { name: "buap hermes probe", description: "Probe the configured Hermes API /models without changing server state." },
  { name: "buap hermes cli-probe", description: "Check local Hermes CLI version without invoking tools or changing state." },
  { name: "buap profiles", description: "List BMO council personality profiles." },
  { name: "buap personalize", description: "Save user/Buddy names, naming sources, and profiles.", input: { hint: 'user="Cody" buddy="Atlas" buddy_source=user lil_buddy_source=self buddy_profile=bmo lil_buddy_profile=finn' } },
  { name: "buap read", description: "Read a workspace file safely.", input: { hint: "path=README.md [max_bytes=20000]" } },
  { name: "buap patch", description: "Prepare a diff proposal without writing files.", input: { hint: 'path=README.md find="old" replace="new"' } },
  { name: "buap apply", description: "Ask permission, then write through ACP fs/write_text_file.", input: { hint: 'path=README.md find="old" replace="new"' } },
  { name: "buap ask", description: "Ask the configured model backend (Hermes when BUAP_MODEL_BACKEND=hermes).", input: { hint: 'prompt="summarize this workspace"' } },
  { name: "buap run", description: "Ask permission, then run through ACP terminal/create.", input: { hint: 'cmd="npm" args="test"' } },
  { name: "buap git status", description: "Show read-only Git status." },
  { name: "buap git diff", description: "Show read-only Git diff.", input: { hint: "[path=README.md]" } },
  { name: "buap search-vault", description: "Search the local KnowledgeVault notes.", input: { hint: 'query="meeting"' } },
  { name: "buap notes", description: "List Apple Notes (macOS only).", input: { hint: "[limit=20]" } },
  { name: "buap add-note", description: "Create an Apple Note after permission (macOS only).", input: { hint: 'title="Idea" body="details"' } },
  { name: "buap reminders", description: "List pending Apple Reminders (macOS only)." },
  { name: "buap add-reminder", description: "Create an Apple Reminder after permission (macOS only).", input: { hint: 'title="Call Cody" dueDate="2026-07-01"' } },
  { name: "buap hatch-pet", description: "Prepare a Codex-host hatch-pet handoff plan, then verify generated artifacts.", input: { hint: 'profile="buddy" name="Buddy" | verify name="Buddy"' } },
  { name: "buap mcp", description: "Show registered MCP servers without credentials (no connection)." },
  { name: "buap mcp tools", description: "Ask permission, connect to a session MCP server, and list its tools.", input: { hint: 'server="github"' } },
  { name: "buap mcp invoke", description: "Ask permission, then invoke one advertised MCP tool.", input: { hint: 'server="github" tool="search" payload="{}"' } }
];

let cachedVaultPath = "";
let cachedVaultIndex: VaultIndex | null = null;

export function availableCommands(): Array<Record<string, unknown>> {
  return RUNTIME_COMMANDS;
}

function workspaceRoot(buap: LoadedBuap, session?: SessionState): string {
  return path.resolve(session?.cwd || process.env.BUAP_WORKSPACE_ROOT || buap.repoRoot);
}

function assertSafeRelativePath(workspace: string, requested: string): string {
  if (!requested || requested.trim() === "") throw new Error("Missing `path=` value.");
  if (path.isAbsolute(requested)) throw new Error("Use a workspace-relative path, not an absolute path.");
  const resolved = path.resolve(workspace, requested);
  const normalizedWorkspace = workspace.endsWith(path.sep) ? workspace : `${workspace}${path.sep}`;
  if (resolved !== workspace && !resolved.startsWith(normalizedWorkspace)) {
    throw new Error(`Blocked path outside workspace: ${requested}`);
  }
  return resolved;
}

function parseKeyValues(input: string): Record<string, string> {
  const result: Record<string, string> = {};
  const regex = /(path|find|replace|prompt|cmd|args|max_bytes|server|tool|payload|query|title|body|dueDate|limit|concept|name|profile|outputDir)=("([^"]*)"|'([^']*)'|([^\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(input))) result[match[1]] = match[3] ?? match[4] ?? match[5] ?? "";
  return result;
}

function splitArgs(input: string | undefined): string[] {
  if (!input) return [];
  const args: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(input))) args.push(match[1] ?? match[2] ?? match[3] ?? "");
  return args.filter(Boolean);
}

function stripCommandPrefix(input: string, command: string): string {
  const index = input.toLowerCase().indexOf(command);
  if (index < 0) return input.trim();
  return input.slice(index + command.length).trim();
}

function truncateMiddle(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.floor(maxChars * 0.25);
  return `${value.slice(0, head)}\n\n...[truncated ${value.length - head - tail} chars]...\n\n${value.slice(-tail)}`;
}

function randomId(prefix: string): string {
  return `${prefix}_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
}

function fsCapabilities(client?: AcpClientBridge): { read: boolean; write: boolean } {
  const fsCaps = client?.clientCapabilities?.fs as Record<string, unknown> | undefined;
  return { read: fsCaps?.readTextFile === true, write: fsCaps?.writeTextFile === true };
}

function terminalSupported(client?: AcpClientBridge): boolean {
  return client?.clientCapabilities?.terminal === true;
}

function permissionAllowed(result: unknown): boolean {
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const outcome = (record.outcome ?? result) as PermissionOutcome | undefined;
  if (outcome === "allow_once") return true;
  if (typeof outcome === "object") {
    return outcome.outcome === "selected" && outcome.optionId === "allow-once";
  }
  return false;
}

function sendToolCall(args: RuntimeArgs, toolCallId: string, update: Record<string, unknown>): void {
  if (!args.session || !args.client) return;
  args.client.sendSessionUpdate(args.session.sessionId, { sessionUpdate: "tool_call", toolCallId, ...update });
}

function sendToolCallUpdate(args: RuntimeArgs, toolCallId: string, update: Record<string, unknown>): void {
  if (!args.session || !args.client) return;
  args.client.sendSessionUpdate(args.session.sessionId, { sessionUpdate: "tool_call_update", toolCallId, ...update });
}

async function requestToolPermission(args: RuntimeArgs, toolCallId: string, title: string, kind: string, rawInput: Record<string, unknown>): Promise<boolean> {
  if (!args.session || !args.client) return false;
  sendToolCall(args, toolCallId, { title, kind, status: "pending", rawInput });
  const result = await args.client.requestClient("session/request_permission", {
    sessionId: args.session.sessionId,
    toolCall: { toolCallId, title, kind, status: "pending", rawInput },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" }
    ]
  });
  const allowed = permissionAllowed(result);
  if (!allowed) {
    sendToolCallUpdate(args, toolCallId, {
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: `Permission was not granted for ${title}.` } }],
      rawOutput: result
    });
  }
  return allowed;
}

async function readFileContent(args: RuntimeArgs, workspace: string, relativePath: string, absolutePath: string, maxBytes: number): Promise<{ content: string; source: "client_fs" | "local_fs" }> {
  if (args.session && args.client && fsCapabilities(args.client).read) {
    const result = (await args.client.requestClient("fs/read_text_file", { sessionId: args.session.sessionId, path: absolutePath })) as FsReadResult;
    if (typeof result.content === "string") return { content: result.content, source: "client_fs" };
  }
  const stat = await fs.stat(absolutePath);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${relativePath}`);
  if (stat.size > maxBytes) throw new Error(`File is ${stat.size} bytes, over max read limit ${maxBytes}. Re-run with max_bytes=... if intentional.`);
  return { content: await fs.readFile(absolutePath, "utf8"), source: "local_fs" };
}

async function readWorkspaceFile(args: RuntimeArgs): Promise<string> {
  const values = parseKeyValues(args.text);
  const workspace = workspaceRoot(args.buap, args.session);
  const relativePath = values.path || stripCommandPrefix(args.text, "/buap read");
  const absolutePath = assertSafeRelativePath(workspace, relativePath);
  const maxBytes = Number(values.max_bytes || process.env.BUAP_MAX_READ_BYTES || 20000);
  const toolCallId = randomId("read");
  sendToolCall(args, toolCallId, { title: `Read ${relativePath}`, kind: "read", status: "in_progress", locations: [{ path: absolutePath }], rawInput: { relativePath, maxBytes } });
  const { content, source } = await readFileContent(args, workspace, relativePath, absolutePath, maxBytes);
  sendToolCallUpdate(args, toolCallId, { status: "completed", content: [{ type: "content", content: { type: "text", text: `Read ${relativePath} via ${source}.` } }], rawOutput: { source, bytes: Buffer.byteLength(content, "utf8") } });
  return [`Lil Buddy read \`${relativePath}\` from workspace \`${workspace}\` via \`${source}\`.`, "", "```text", content, "```"].join("\n");
}

function buildSimplePatch(relativePath: string, before: string, after: string): string {
  return [`diff --git a/${relativePath} b/${relativePath}`, `--- a/${relativePath}`, `+++ b/${relativePath}`, "@@", ...before.split("\n").map((line) => `-${line}`), ...after.split("\n").map((line) => `+${line}`)].join("\n");
}

async function buildPatchData(args: RuntimeArgs): Promise<{ workspace: string; relativePath: string; absolutePath: string; find: string; replace: string; content: string; next: string; source: "client_fs" | "local_fs" }> {
  const values = parseKeyValues(args.text);
  const workspace = workspaceRoot(args.buap, args.session);
  const relativePath = values.path;
  const find = values.find;
  const replace = values.replace ?? "";
  if (!relativePath || !find) throw new Error("Patch/apply needs `path=` and `find=`. Optional `replace=` defaults to empty string.");
  const absolutePath = assertSafeRelativePath(workspace, relativePath);
  const { content, source } = await readFileContent(args, workspace, relativePath, absolutePath, Number(process.env.BUAP_MAX_READ_BYTES || 20000));
  if (!content.includes(find)) throw new Error(`Could not find requested text in ${relativePath}. No patch proposed.`);
  return { workspace, relativePath, absolutePath, find, replace, content, next: content.replace(find, replace), source };
}

async function proposePatch(args: RuntimeArgs): Promise<string> {
  try {
    const patchData = await buildPatchData(args);
    const patch = buildSimplePatch(patchData.relativePath, patchData.find, patchData.replace);
    const toolCallId = randomId("patch");
    sendToolCall(args, toolCallId, {
      title: `Propose patch for ${patchData.relativePath}`,
      kind: "edit",
      status: "completed",
      locations: [{ path: patchData.absolutePath }],
      content: [{ type: "diff", path: patchData.absolutePath, oldText: patchData.find, newText: patchData.replace }],
      rawInput: { path: patchData.relativePath, find: patchData.find, replace: patchData.replace },
      rawOutput: { source: patchData.source, resultingBytes: Buffer.byteLength(patchData.next, "utf8") }
    });
    return [
      "Buddy prepared a patch proposal only. It did not write to disk.",
      "",
      "Lil Buddy report:",
      "",
      "```json",
      JSON.stringify({ status: "done", summary: `Prepared replacement patch for ${patchData.relativePath}.`, actions_taken: ["read target file", "confirmed search text exists", "generated patch proposal"], evidence: [patchData.relativePath], risks_or_permissions: ["No file write performed. Apply with `/buap apply ...` to trigger ACP permission + editor-mediated write."], next_recommended_command: "Review the proposed diff, then run `/buap apply` with the same arguments if you want the client to write it." }, null, 2),
      "```",
      "",
      "```diff",
      patch,
      "```",
      "",
      `Resulting file size if applied: ${Buffer.byteLength(patchData.next, "utf8")} bytes.`
    ].join("\n");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Patch/apply needs")) {
      return [error.message, "", "Example:", "", "```text", "/buap patch path=README.md find=\"old text\" replace=\"new text\"", "```"].join("\n");
    }
    throw error;
  }
}

async function applyPatchThroughClient(args: RuntimeArgs): Promise<string> {
  if (!args.session || !args.client) return "Apply is blocked because this ACP client bridge is unavailable. Use `/buap patch` to generate a diff proposal instead.";
  if (!fsCapabilities(args.client).write) return ["Apply is blocked because the ACP client did not advertise `fs.writeTextFile`.", "", "Run `/buap patch ...` to generate a diff proposal, then apply it through the editor manually."].join("\n");
  const patchData = await buildPatchData(args);
  const toolCallId = randomId("apply");
  const allowed = await requestToolPermission(args, toolCallId, `Apply patch to ${patchData.relativePath}`, "edit", { path: patchData.absolutePath, oldText: patchData.find, newText: patchData.replace, source: patchData.source });
  if (!allowed) return `Apply blocked: permission was not granted for \`${patchData.relativePath}\`.`;
  sendToolCallUpdate(args, toolCallId, { status: "in_progress", content: [{ type: "diff", path: patchData.absolutePath, oldText: patchData.find, newText: patchData.replace }] });
  await args.client.requestClient("fs/write_text_file", { sessionId: args.session.sessionId, path: patchData.absolutePath, content: patchData.next });
  sendToolCallUpdate(args, toolCallId, { status: "completed", rawOutput: { path: patchData.absolutePath, resultingBytes: Buffer.byteLength(patchData.next, "utf8") } });
  return [`Applied patch to \`${patchData.relativePath}\` through ACP client filesystem write.`, "", "Lil Buddy report:", "", "```json", JSON.stringify({ status: "done", summary: `Applied editor-mediated write to ${patchData.relativePath}.`, actions_taken: ["read target file", "requested permission", "received allow-once", "called fs/write_text_file"], evidence: [patchData.relativePath], risks_or_permissions: ["Write was performed through ACP client capability after permission."], next_recommended_command: `/buap git diff path=${patchData.relativePath}` }, null, 2), "```"].join("\n");
}

function profileById(profilePack: ProfilePack, id: string): Profile | undefined {
  return profilePack.profiles?.find((profile) => profile.id === id);
}

function compactBuapContext(args: RuntimeArgs): string {
  const buddyProfile = profileById(args.profilePack, args.state.buddy_profile_id);
  const lilBuddyProfile = profileById(args.profilePack, args.state.lil_buddy_profile_id);
  const xcodeProfile = args.buap.files["XCODE_ACP_BUAP.md"] ?? "";
  const fullProfile = args.buap.files["BUAP_FULL.md"] ?? "";
  return ["You are Buddy running inside BUAP ACP.", `User display name: ${args.state.user_display_name ?? "unknown"}`, `Main Buddy display name: ${args.state.buddy_display_name ?? "Buddy"}`, `Lil Buddy display name: ${args.state.lil_buddy_display_name ?? "Lil Buddy"}`, `Main Buddy profile: ${buddyProfile?.display_name ?? args.state.buddy_profile_id} ${buddyProfile?.role ? `(${buddyProfile.role})` : ""}`, `Lil Buddy profile: ${lilBuddyProfile?.display_name ?? args.state.lil_buddy_profile_id} ${lilBuddyProfile?.role ? `(${lilBuddyProfile.role})` : ""}`, "", "ACP adapter profile:", truncateMiddle(xcodeProfile, 5000), "", "BUAP full profile excerpt:", truncateMiddle(fullProfile, 5000)].join("\n");
}

async function modelAnswer(args: RuntimeArgs): Promise<string> {
  const promptFromValue = parseKeyValues(args.text).prompt;
  const userPrompt = promptFromValue || stripCommandPrefix(args.text, "/buap ask");
  const backend = process.env.BUAP_MODEL_BACKEND || "mock";
  if (backend === "hermes-cli") {
    const prompt = userPrompt || "Introduce yourself and list your verified capabilities.";
    if (!args.session || !args.client) return "Hermes CLI requires an ACP client to request explicit per-turn permission.";
    const callId = randomId("hermes-cli");
    const title = "Delegate a potentially tool-enabled turn to local Hermes CLI";
    const allowed = await requestToolPermission(args, callId, title, "execute", { tool: "hermes chat", promptLength: prompt.length, workingDirectory: workspaceRoot(args.buap, args.session) });
    if (!allowed) return "Hermes CLI turn blocked: ACP permission was not granted.";
    try {
      const result = await askHermesCli({ prompt, systemContext: compactBuapContext(args).slice(0,16000), cwd: workspaceRoot(args.buap, args.session), timeoutMs: Number(process.env.BUAP_HERMES_TIMEOUT_MS || 120000) });
      sendToolCallUpdate(args, callId, { status: "completed", rawOutput: { engine: "hermes-cli", resultLength: result.text.length } });
      return result.text;
    } catch (error) {
      sendToolCallUpdate(args, callId, { status: "failed", rawOutput: { engine: "hermes-cli", error: error instanceof Error ? error.message : "Hermes CLI failed" } });
      throw error;
    }
  }
  if (backend === "hermes") {
    const prompt = userPrompt || "Introduce yourself and list your verified capabilities.";
    const history = args.session?.hermesHistory || [];
    const result = await askHermes({ prompt, systemContext: compactBuapContext(args), history, config: hermesConfig(), timeoutMs: Number(process.env.BUAP_HERMES_TIMEOUT_MS || 120000) });
    // Store only successful bounded chat turns. Never persist credentials, tool payloads or user files.
    if (args.session) {
      const turns = [...history, { role: "user" as const, content: prompt }, { role: "assistant" as const, content: result.text }];
      while (turns.length > 20 || turns.reduce((n, x) => n + x.content.length, 0) > 30000 || turns.some(x=>x.content.length>10000)) turns.shift();
      args.session.hermesHistory = turns;
    }
    return result.text;
  }
  if (backend !== "openai-compatible") return ["Model backend is not configured yet, so Buddy stayed in safe local mode.", "", "To enable an OpenAI-compatible backend, set:", "", "```bash", "BUAP_MODEL_BACKEND=openai-compatible", "BUAP_MODEL_BASE_URL=https://api.openai.com/v1", "BUAP_MODEL_NAME=gpt-4.1-mini", "BUAP_MODEL_API_KEY=...", "```", "", "Then retry:", "", "```text", `/buap ask ${userPrompt || "summarize this workspace"}`, "```"].join("\n");
  const baseUrl = process.env.BUAP_MODEL_BASE_URL;
  const model = process.env.BUAP_MODEL_NAME;
  const apiKey = process.env.BUAP_MODEL_API_KEY;
  if (!baseUrl || !model || !apiKey) throw new Error("OpenAI-compatible backend requires BUAP_MODEL_BASE_URL, BUAP_MODEL_NAME, and BUAP_MODEL_API_KEY.");
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model, messages: [{ role: "system", content: compactBuapContext(args) }, { role: "user", content: userPrompt || "Introduce yourself and explain available BUAP ACP commands." }], temperature: Number(process.env.BUAP_MODEL_TEMPERATURE || 0.2) }) });
  if (!response.ok) throw new Error(`Model backend failed: ${response.status} ${await response.text()}`);
  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return json.choices?.[0]?.message?.content?.trim() || "Model backend returned no message content.";
}

async function gitReadOnly(args: RuntimeArgs): Promise<string> {
  const workspace = workspaceRoot(args.buap, args.session);
  const lower = args.text.toLowerCase();
  const values = parseKeyValues(args.text);
  const timeout = Number(process.env.BUAP_GIT_TIMEOUT_MS || 10000);
  let gitArgs: string[];
  let title: string;
  if (lower.includes("/buap git diff")) {
    title = "git diff";
    gitArgs = ["diff", "--"];
    if (values.path) gitArgs.push(path.relative(workspace, assertSafeRelativePath(workspace, values.path)));
  } else {
    title = "git status --short --branch";
    gitArgs = ["status", "--short", "--branch"];
  }
  const { stdout, stderr } = await execFileAsync("git", gitArgs, { cwd: workspace, timeout, maxBuffer: 1024 * 1024 });
  return [`Lil Buddy ran read-only \`${title}\` in \`${workspace}\`.`, "", "```text", stdout || stderr || "(no output)", "```"].join("\n");
}

function knowledgeVaultPath(): string {
  return path.resolve(
    process.env.KNOWLEDGE_VAULT_PATH ||
      path.join(os.homedir(), "Prismtek", "knowledge-vault")
  );
}

async function loadVaultIndex(): Promise<{ vaultPath: string; index: VaultIndex }> {
  const vaultPath = knowledgeVaultPath();
  if (!cachedVaultIndex || cachedVaultPath !== vaultPath) {
    cachedVaultIndex = await buildIndex(vaultPath);
    cachedVaultPath = vaultPath;
  }
  return { vaultPath, index: cachedVaultIndex };
}

function renderVaultHit(hit: VaultHit): string {
  return `- **${hit.title}** — \`${hit.path}\`\n  ${hit.snippet || "(no excerpt)"}`;
}

async function searchKnowledgeVault(args: RuntimeArgs): Promise<string> {
  const values = parseKeyValues(args.text);
  const query = values.query || stripCommandPrefix(args.text, "/buap search-vault");
  if (!query.trim()) {
    return [
      "KnowledgeVault search needs `query=`.",
      "",
      "Example:",
      "",
      "```text",
      "/buap search-vault query=\"meeting\"",
      "```"
    ].join("\n");
  }

  const { vaultPath, index } = await loadVaultIndex();
  const hits = searchIndex(index, query).slice(0, 5);
  const report = {
    status: "done",
    summary: `Searched KnowledgeVault for ${query}.`,
    actions_taken: ["built or reused local in-memory vault index", "searched note titles and excerpts"],
    evidence: hits.map((hit) => ({ path: hit.path, title: hit.title })),
    risks_or_permissions: [
      "Read-only local search.",
      "No files were written.",
      "Search is limited to the configured KnowledgeVault path."
    ],
    next_recommended_command: hits.length ? "Open the returned path in Obsidian, or refine the search query." : "/buap search-vault query=\"Buddy\""
  };

  return [
    `Lil Buddy searched KnowledgeVault at \`${vaultPath}\` for \`${query}\`.`,
    `Indexed notes: ${index.entries.length}`,
    `Hits returned: ${hits.length}`,
    "",
    hits.length ? hits.map(renderVaultHit).join("\n") : "No matches found.",
    "",
    "Lil Buddy report:",
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```"
  ].join("\n");
}

function appleSnippet(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return "(empty)";
  return collapsed.length > 120 ? `${collapsed.slice(0, 117)}...` : collapsed;
}

function appleUnsupportedResponse(action: string): string {
  return [
    `Buddy could not ${action}: the Apple Notes/Reminders integration is macOS-only and this host is not macOS.`,
    "",
    "Run the ACP agent on macOS with Automation permission for Notes and Reminders."
  ].join("\n");
}

function appleErrorResponse(action: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return [`Buddy could not ${action}.`, "", "```text", message, "```"].join("\n");
}

async function listNotesCommand(args: RuntimeArgs): Promise<string> {
  if (!appleIsSupported()) return appleUnsupportedResponse("list Apple Notes");
  const values = parseKeyValues(args.text);
  const limit = Math.max(1, Number(values.limit || 20));
  try {
    const notes = await listNotes(limit);
    if (notes.length === 0) return "No Apple Notes found within the requested limit.";
    return [
      `Lil Buddy listed ${notes.length} Apple Note(s) (limit ${limit}).`,
      "",
      notes.map((note) => `- **${note.title || "(untitled)"}** — ${appleSnippet(note.body)}`).join("\n")
    ].join("\n");
  } catch (error) {
    return appleErrorResponse("list Apple Notes", error);
  }
}

async function listRemindersCommand(args: RuntimeArgs): Promise<string> {
  if (!appleIsSupported()) return appleUnsupportedResponse("list Apple Reminders");
  try {
    const reminders = await listReminders();
    if (reminders.length === 0) return "No pending Apple Reminders.";
    return [
      `Lil Buddy listed ${reminders.length} pending Apple Reminder(s).`,
      "",
      reminders
        .map((reminder) => `- **${reminder.title || "(untitled)"}**${reminder.dueDate ? ` — due ${reminder.dueDate}` : ""}`)
        .join("\n")
    ].join("\n");
  } catch (error) {
    return appleErrorResponse("list Apple Reminders", error);
  }
}

async function addNoteCommand(args: RuntimeArgs): Promise<string> {
  if (!appleIsSupported()) return appleUnsupportedResponse("create an Apple Note");
  const values = parseKeyValues(args.text);
  const title = values.title?.trim();
  const body = values.body ?? "";
  if (!title) {
    return ["Add-note needs `title=`.", "", "```text", '/buap add-note title="Idea" body="details"', "```"].join("\n");
  }
  if (!args.session || !args.client) {
    return "Creating an Apple Note is blocked because this ACP client bridge is unavailable, so Buddy cannot request permission. Run inside an ACP client.";
  }
  const toolCallId = randomId("note");
  const allowed = await requestToolPermission(args, toolCallId, `Create Apple Note: ${title}`, "execute", { app: "Notes", title, body });
  if (!allowed) return `Create note blocked: permission was not granted for "${title}".`;
  try {
    await createNote(title, body);
    sendToolCallUpdate(args, toolCallId, { status: "completed", rawOutput: { app: "Notes", title } });
    return `Created Apple Note "${title}" after permission.`;
  } catch (error) {
    sendToolCallUpdate(args, toolCallId, {
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: `Apple Note creation failed for "${title}".` } }],
      rawOutput: { error: error instanceof Error ? error.message : String(error) }
    });
    return appleErrorResponse("create the Apple Note", error);
  }
}

function parseDueDate(raw: string | undefined): { ok: true; value?: Date } | { ok: false } {
  if (!raw || !raw.trim()) return { ok: true, value: undefined };
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return { ok: false };
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 9, 0, 0, 0);
  if (Number.isNaN(date.getTime())) return { ok: false };
  return { ok: true, value: date };
}

async function addReminderCommand(args: RuntimeArgs): Promise<string> {
  if (!appleIsSupported()) return appleUnsupportedResponse("create an Apple Reminder");
  const values = parseKeyValues(args.text);
  const title = values.title?.trim();
  if (!title) {
    return ["Add-reminder needs `title=`.", "", "```text", '/buap add-reminder title="Call Cody" dueDate="2026-07-01"', "```"].join("\n");
  }
  const due = parseDueDate(values.dueDate);
  if (!due.ok) {
    return ['`dueDate` must be `YYYY-MM-DD` (e.g. dueDate="2026-07-01"). No reminder was created.'].join("\n");
  }
  if (!args.session || !args.client) {
    return "Creating an Apple Reminder is blocked because this ACP client bridge is unavailable, so Buddy cannot request permission. Run inside an ACP client.";
  }
  const toolCallId = randomId("reminder");
  const allowed = await requestToolPermission(args, toolCallId, `Create Apple Reminder: ${title}`, "execute", {
    app: "Reminders",
    title,
    dueDate: due.value ? due.value.toISOString() : null
  });
  if (!allowed) return `Create reminder blocked: permission was not granted for "${title}".`;
  try {
    await createReminder(title, due.value);
    sendToolCallUpdate(args, toolCallId, { status: "completed", rawOutput: { app: "Reminders", title, dueDate: due.value?.toISOString() ?? null } });
    return `Created Apple Reminder "${title}"${due.value ? ` due ${values.dueDate}` : ""} after permission.`;
  } catch (error) {
    sendToolCallUpdate(args, toolCallId, {
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: `Apple Reminder creation failed for "${title}".` } }],
      rawOutput: { error: error instanceof Error ? error.message : String(error) }
    });
    return appleErrorResponse("create the Apple Reminder", error);
  }
}

function personalizationConfirmed(state: PersonalizationState): boolean {
  return state.first_run_personalization_complete === true ||
    Boolean(state.updated_at) ||
    Boolean(state.user_display_name && state.buddy_display_name && state.lil_buddy_display_name);
}

function profileLabel(profile: Profile | undefined, fallbackId: string): string {
  return profile ? `${profile.id} (${profile.display_name ?? profile.id})` : fallbackId;
}

function profileConcept(profile: Profile | undefined, fallbackId: string, petName: string, slot: "Buddy" | "Lil Buddy"): string {
  const id = profile?.id ?? fallbackId;
  const display = profile?.display_name ?? id;
  const role = profile?.role ? ` ${profile.role}.` : "";
  const personality = profile?.personality ? ` Personality cues: ${profile.personality}` : "";
  const bestFor = profile?.best_for?.length ? ` Best for: ${profile.best_for.join(", ")}.` : "";
  return [
    `A tiny tamagotchi-style pixel companion named ${petName}, inspired by the active BUAP ${slot} profile ${display} (${id}).${role}${personality}${bestFor}`,
    "Design it as an original Prismtek-compatible desktop pet with a compact readable silhouette, expressive eyes, simple 64px-friendly pixel-art forms, and helpful companion behavior.",
    "Avoid logos, readable text, brand marks, or copyrighted characters."
  ].join(" ");
}

function personalizationPrompt(): string {
  return [
    "Before hatching a BUAP Codex pet, Buddy needs profile confirmation.",
    "",
    "Choose profiles with:",
    "",
    "```text",
    '/buap personalize user=\"Cody\" buddy=\"Buddy\" lil_buddy=\"Lil Buddy\" buddy_profile=bmo lil_buddy_profile=finn',
    "```",
    "",
    "Recommended defaults:",
    "- Buddy profile: `bmo`",
    "- Lil Buddy profile: `finn`",
    "",
    "Then retry:",
    "",
    "```text",
    '/buap hatch-pet profile=\"buddy\" name=\"Buddy\"',
    '/buap hatch-pet profile=\"lil-buddy\" name=\"Lil Buddy\"',
    "```"
  ].join("\n");
}

function hatchPetDirFromValues(values: Record<string, string>): string {
  const root = path.resolve(values.outputDir || path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "pets"));
  const name = values.name?.trim() || "Buddy";
  const petId = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "buddy";
  return path.join(root, petId);
}

async function hatchPetCommand(args: RuntimeArgs): Promise<string> {
  const values = parseKeyValues(args.text);
  const lower = args.text.toLowerCase();
  if (lower.includes("/buap hatch-pet verify")) {
    const petDir = values.path ? path.resolve(values.path) : hatchPetDirFromValues(values);
    const result = await verifyPetArtifact(petDir);
    const ok = result.exists && result.petJson && result.spritesheet;
    return [
      `Buddy Hatch Verify: ${ok ? "passed" : "blocked"}`,
      "",
      `Pet directory: \`${petDir}\``,
      "",
      "```json",
      JSON.stringify(result, null, 2),
      "```"
    ].join("\n");
  }

  if (!personalizationConfirmed(args.state)) {
    return personalizationPrompt();
  }

  const requestedProfile = (values.profile || (values.concept ? "custom" : "buddy")).trim();
  const allowedProfiles = new Set(["buddy", "lil-buddy", "bmo", "custom"]);
  if (!allowedProfiles.has(requestedProfile)) {
    return '`profile` must be one of `buddy`, `lil-buddy`, `bmo`, or `custom`. Use `concept="..."` with `profile="custom"`.';
  }

  const buddyProfile = profileById(args.profilePack, args.state.buddy_profile_id);
  const lilBuddyProfile = profileById(args.profilePack, args.state.lil_buddy_profile_id);
  const name = values.name?.trim() || (requestedProfile === "lil-buddy" ? args.state.lil_buddy_display_name || "Lil Buddy" : args.state.buddy_display_name || "Buddy");
  const request: HatchPetRequest = {
    profile: requestedProfile as HatchPetRequest["profile"],
    name,
    outputDir: values.outputDir
  };

  if (values.concept) {
    request.concept = values.concept;
    request.profile = "custom";
  } else if (requestedProfile === "buddy" && args.state.buddy_profile_id !== "bmo") {
    request.concept = profileConcept(buddyProfile, args.state.buddy_profile_id, name, "Buddy");
    request.profile = "custom";
  } else if (requestedProfile === "buddy") {
    request.profile = "buddy";
  } else if (requestedProfile === "lil-buddy" && args.state.lil_buddy_profile_id !== "finn") {
    request.concept = profileConcept(lilBuddyProfile, args.state.lil_buddy_profile_id, name, "Lil Buddy");
    request.profile = "custom";
  }

  const plan = await planHatchPet(request);
  const report = {
    status: plan.status,
    summary: "Prepared hatch-pet host handoff. BUAP did not generate files.",
    actions_taken: ["checked active BUAP profiles", "built Codex host prompt", "prepared artifact verification command"],
    evidence: {
      expectedPetName: plan.expectedPetName,
      expectedPetDir: plan.expectedPetDir,
      expectedPetsRoot: plan.expectedPetsRoot
    },
    risks_or_permissions: [
      "No files were generated by BUAP.",
      "Run the host prompt only in a Codex chat where hatch-pet is installed/loaded.",
      "Verify artifacts before claiming success."
    ],
    next_recommended_command: `/buap hatch-pet verify name="${plan.expectedPetName}"`
  };

  return [
    "Buddy Hatch Plan",
    "",
    "Modes:",
    "- `host-hatch-pet` — preferred: Codex host runs the official `$hatch-pet` skill.",
    "- `manual-handoff` — current ACP path: BUAP returns the exact host prompt below.",
    "- `pixel-art-fallback` — Pixellab.ai plus LibreSprite scripting can create/repair assets when official hatch execution is unavailable; packaging still requires verified `pet.json` and spritesheet/atlas files.",
    "",
    "Buddy active as:",
    profileLabel(buddyProfile, args.state.buddy_profile_id),
    "",
    "Lil Buddy active as:",
    profileLabel(lilBuddyProfile, args.state.lil_buddy_profile_id),
    "",
    "Status:",
    plan.status,
    plan.reason ? `Reason: ${plan.reason}` : "",
    "",
    "Install hatch-pet if needed:",
    plan.installCommand,
    "",
    "Then run this in Codex chat:",
    "",
    "```text",
    plan.hostPrompt,
    "```",
    "",
    "Expected output:",
    `\`${plan.expectedPetDir}\``,
    "",
    "Follow-up verification:",
    "",
    "```text",
    `/buap hatch-pet verify name="${plan.expectedPetName}"`,
    "```",
    "",
    "Lil Buddy report:",
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```"
  ].filter(Boolean).join("\n");
}

async function runTerminalCommand(args: RuntimeArgs): Promise<string> {
  if (!args.session || !args.client) return "Run is blocked because this ACP client bridge is unavailable.";
  if (!terminalSupported(args.client)) return "Run is blocked because the ACP client did not advertise terminal support.";
  const values = parseKeyValues(args.text);
  const raw = stripCommandPrefix(args.text, "/buap run");
  const command = values.cmd || raw.split(/\s+/)[0];
  const commandArgs = splitArgs(values.args || raw.slice(command.length).trim());
  const workspace = workspaceRoot(args.buap, args.session);
  if (!command) return ["Run needs `cmd=`, for example:", "", "```text", "/buap run cmd=\"npm\" args=\"test\"", "```"].join("\n");
  const toolCallId = randomId("run");
  const allowed = await requestToolPermission(args, toolCallId, `Run ${command} ${commandArgs.join(" ")}`.trim(), "execute", { command, args: commandArgs, cwd: workspace });
  if (!allowed) return `Run blocked: permission was not granted for \`${command}\`.`;
  args.session.activePrompt?.signal.throwIfAborted();
  sendToolCallUpdate(args, toolCallId, { status: "in_progress", content: [{ type: "content", content: { type: "text", text: `Starting terminal command: ${command} ${commandArgs.join(" ")}`.trim() } }] });
  const created = (await args.client.requestClient("terminal/create", { sessionId: args.session.sessionId, command, args: commandArgs, cwd: workspace, outputByteLimit: Number(process.env.BUAP_TERMINAL_OUTPUT_LIMIT || 1048576) })) as TerminalCreateResult;
  if (!created.terminalId) throw new Error("ACP terminal/create did not return a terminalId.");
  sendToolCallUpdate(args, toolCallId, { content: [{ type: "terminal", terminalId: created.terminalId }] });
  let exit: TerminalWaitResult = {};
  let output: TerminalOutputResult = {};
  try {
    args.session.activePrompt?.signal.throwIfAborted();
    exit = (await args.client.requestClient("terminal/wait_for_exit", { sessionId: args.session.sessionId, terminalId: created.terminalId })) as TerminalWaitResult;
    output = (await args.client.requestClient("terminal/output", { sessionId: args.session.sessionId, terminalId: created.terminalId })) as TerminalOutputResult;
  } catch (error) {
    if (args.session.activePrompt?.signal.aborted) {
      // Cancelling a local wait does not kill the host-owned process. Reconcile
      // its real ID (including a late create response) before releasing it.
      await args.client.requestClient("terminal/kill", { sessionId: args.session.sessionId, terminalId: created.terminalId }).catch(() => {});
    }
    throw error;
  } finally {
    await args.client.requestClient("terminal/release", { sessionId: args.session.sessionId, terminalId: created.terminalId });
  }
  const exitCode = exit.exitCode ?? output.exitStatus?.exitCode;
  const signal = exit.signal ?? output.exitStatus?.signal;
  const ok = exitCode === 0 && !signal;
  sendToolCallUpdate(args, toolCallId, { status: ok ? "completed" : "failed", rawOutput: { exit, output } });
  const outcome = ok ? "completed" : signal || typeof exitCode === "number" ? "failed" : "exit status unverified";
  return [`Terminal command ${outcome}: \`${command} ${commandArgs.join(" ")}\`.`, "", "```text", output.output || "(no output)", "```", "", `Exit: ${JSON.stringify(exit)}${output.truncated ? " (output truncated)" : ""}`].join("\n");
}

async function runMcpCommand(args: RuntimeArgs): Promise<string> {
  let toolCallId: string | undefined;
  try {
    const command = parseMcpCommand(args.text.trim());
    const servers = args.session?.mcpServers ?? [];
    if (command.operation === "status") {
      return JSON.stringify({ status: "configured", servers: mcpInventory(servers), note: "Configuration is not a connection check. Use /buap mcp tools server=... to connect after permission." }, null, 2);
    }
    if (!args.session || !args.client) return JSON.stringify({ status: "blocked", reason: "missing_acp_client", message: "MCP actions require an ACP session and permission channel." });
    const server = resolveMcpServer(servers, command.server!);
    const signal = args.session.activePrompt?.signal;
    if (signal?.aborted) throw new McpOperationError("cancelled", "MCP operation cancelled before permission.");
    toolCallId = randomId("mcp");
    const title = command.operation === "list" ? `Discover MCP tools on ${server.name}` : `Invoke ${server.name}/${command.tool}`;
    // Configuration is snapshotted before consent; no prompt-provided endpoint, process or environment overrides.
    const input = redactMcpValue({ server: describeMcpServer(server), operation: command.operation, ...(command.tool ? { tool: command.tool, arguments: command.arguments } : {}) }, server);
    const allowed = await requestToolPermission(args, toolCallId, title, "execute", input);
    if (!allowed) return JSON.stringify({ status: "blocked", reason: "permission_denied", server: server.name, operation: command.operation });
    if (signal?.aborted) throw new McpOperationError("cancelled", "MCP operation cancelled before connection.");
    sendToolCallUpdate(args, toolCallId, { status: "in_progress" });
    const result = await executeMcpOperation(server, {
      operation: command.operation, tool: command.tool, arguments: command.arguments,
      cwd: workspaceRoot(args.buap, args.session), signal,
      timeoutMs: Number(process.env.BUAP_MCP_TIMEOUT_MS || 30000)
    });
    const failed = "isError" in result && result.isError === true;
    const report = {
      status: failed ? "failed" : "completed", server: server.name, operation: command.operation,
      ...(command.tool ? { tool: command.tool } : {}), result,
      receipt: {
        claim: `${title}: server ${failed ? "reported a tool error" : "returned a valid response"}`,
        status: "verified", receipt_type: "tool_confirmation", checked_at: new Date().toISOString(),
        checked_by: "buap-acp-agent", output_summary: failed ? "MCP tool returned isError=true." : "MCP operation completed through the official SDK.",
        notes: "Confirms the server response, not independent verification of downstream state. No automatic tool retry."
      }
    };
    sendToolCallUpdate(args, toolCallId, { status: failed ? "failed" : "completed", rawOutput: report });
    return JSON.stringify(report, null, 2);
  } catch (error) {
    const known = args.session?.activePrompt?.signal.aborted
      ? new McpOperationError("cancelled", "MCP operation cancelled; no automatic retry was attempted.", error instanceof McpOperationError && error.executionUnknown)
      : error instanceof McpOperationError ? error : new McpOperationError("permission_error", "MCP operation could not obtain or complete the ACP permission request.");
    const report = { status: known.code === "cancelled" ? "cancelled" : "failed", reason: known.code, message: known.message, execution_unknown: known.executionUnknown };
    if (toolCallId) sendToolCallUpdate(args, toolCallId, { status: "failed", rawOutput: report });
    return JSON.stringify(report, null, 2);
  }
}

function renderHelp(): string {
  return [
    "BUAP ACP commands:",
    "",
    "- `/buap hermes status` — inspect configuration and delegated feature list (no network call)",
    "- `/buap hermes probe` — verify authenticated Hermes /v1/models reachability",
    "- `/buap hermes cli-probe` — check local Hermes CLI install/version (no model turn)",
    "- `/buap profiles` — list BMO council profile IDs",
    "- `/buap personalize user=\"Cody\" buddy=\"Atlas\" buddy_source=user lil_buddy_source=self buddy_profile=bmo lil_buddy_profile=finn`",
    "- `/buap read path=README.md [max_bytes=20000]` — read a workspace file safely",
    "- `/buap patch path=README.md find=\"old\" replace=\"new\"` — propose a diff only; no file write",
    "- `/buap apply path=README.md find=\"old\" replace=\"new\"` — request permission and write through ACP fs/write_text_file",
    "- `/buap run cmd=\"npm\" args=\"test\"` — request permission and run through ACP terminal/create",
    "- `/buap ask prompt=\"...\"` — ask the configured model backend, or get backend setup instructions",
    "- `/buap git status` — read-only git status",
    "- `/buap git diff [path=README.md]` — read-only git diff",
    "- `/buap search-vault query=\"meeting\"` — search local KnowledgeVault note titles and excerpts",
    "- `/buap notes [limit=20]` — list Apple Notes (macOS only)",
    "- `/buap add-note title=\"Idea\" body=\"details\"` — request permission and create an Apple Note (macOS only)",
    "- `/buap reminders` — list pending Apple Reminders (macOS only)",
    "- `/buap add-reminder title=\"Call Cody\" dueDate=\"2026-07-01\"` — request permission and create an Apple Reminder (macOS only)",
    "- `/buap hatch-pet profile=\"buddy\" name=\"Buddy\"` — prepare a Codex-host hatch-pet handoff",
    "- `/buap hatch-pet profile=\"lil-buddy\" name=\"Lil Buddy\"` — prepare a Lil Buddy worker pet handoff",
    "- `/buap hatch-pet verify name=\"Buddy\"` — verify generated pet files after the host skill runs",
    "- `/buap mcp` — show registered MCP servers without credentials",
    "- `/buap mcp tools server=\"...\"` — ask permission, connect, and list real MCP tools",
    "- `/buap mcp invoke server=\"...\" tool=\"...\" payload=\"{}\"` — ask permission and invoke a registered server tool",
    "",
    "Destructive actions require ACP client capabilities plus explicit permission."
  ].join("\n");
}

export async function handleRuntimeCommand(args: RuntimeArgs): Promise<RuntimeResult> {
  const lower = args.text.trim().toLowerCase();
  // Parse the outer MCP command before inspecting payload text for other slash commands.
  if (/^\/buap mcp(?:\s|$)/i.test(args.text.trim())) return { handled: true, response: await runMcpCommand(args) };
  if (lower.includes("/buap help")) return { handled: true, response: renderHelp() };
  if (lower.includes("/buap hermes status")) {
    return { handled: true, response: JSON.stringify(hermesStatus(), null, 2) };
  }
  if (lower.includes("/buap hermes cli-probe")) {
    const result = await probeHermesCli({ timeoutMs: Number(process.env.BUAP_HERMES_TIMEOUT_MS || 120000) });
    return { handled: true, response: JSON.stringify(result, null, 2) + "\nCLI version is only an installation check, not a verified model/provider/toolset." };
  }
  if (lower.includes("/buap hermes probe")) {
    const result = await probeHermes(hermesConfig(), { timeoutMs: Number(process.env.BUAP_HERMES_TIMEOUT_MS || 120000) });
    return { handled: true, response: JSON.stringify(result, null, 2) + "\nThis confirms API reachability, not that Hermes toolsets, memory, cron, or messaging accounts are configured." };
  }
  if (lower.includes("/buap read")) return { handled: true, response: await readWorkspaceFile(args) };
  if (lower.includes("/buap patch")) return { handled: true, response: await proposePatch(args) };
  if (lower.includes("/buap apply")) return { handled: true, response: await applyPatchThroughClient(args) };
  if (lower.includes("/buap run")) return { handled: true, response: await runTerminalCommand(args) };
  if (lower.includes("/buap ask")) return { handled: true, response: await modelAnswer(args) };
  if (lower.includes("/buap git status") || lower.includes("/buap git diff")) return { handled: true, response: await gitReadOnly(args) };
  if (lower.includes("/buap search-vault")) return { handled: true, response: await searchKnowledgeVault(args) };
  if (lower.includes("/buap add-note")) return { handled: true, response: await addNoteCommand(args) };
  if (lower.includes("/buap notes")) return { handled: true, response: await listNotesCommand(args) };
  if (lower.includes("/buap add-reminder")) return { handled: true, response: await addReminderCommand(args) };
  if (lower.includes("/buap reminders")) return { handled: true, response: await listRemindersCommand(args) };
  if (lower.includes("/buap hatch-pet")) return { handled: true, response: await hatchPetCommand(args) };
  return { handled: false, response: "" };
}
