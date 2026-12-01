#!/usr/bin/env node
import { createInterface } from "node:readline";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import {
  handleRuntimeCommand,
  availableCommands,
  type AcpClientBridge,
  type LoadedBuap,
  type PersonalizationState,
  type Profile,
  type ProfilePack,
  type SessionState
} from "./runtime.js";

const PROTOCOL_VERSION = 1;
const AGENT_NAME = "buap-acp-agent";
const AGENT_TITLE = "Buddy Universal Agent Profile";
const AGENT_VERSION = "0.4.0";

const REQUIRED_BUAP_FILES = [
  "XCODE_ACP_BUAP.md",
  "BUAP_FULL.md",
  "personalization/PERSONALIZATION_HANDSHAKE.md",
  "personalization/BUDDY_LIL_BUDDY_PROFILE_SELECTION.md",
  "personalization/bmo-council-personality-profiles.json",
  "schemas/buap-personalization.schema.json"
];

type RequestId = string | number | null;

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: RequestId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
};

const sessions = new Map<string, SessionState>();
let clientCapabilities: Record<string, unknown> = {};
let nextClientRequestId = 1;
const pendingClientRequests = new Map<
  RequestId,
  {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timeout: NodeJS.Timeout;
    cleanup(): void;
  }
>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function buildClientBridge(session: SessionState): AcpClientBridge {
  return {
    clientCapabilities,
    sendSessionUpdate(sessionId, update) {
      sendSessionUpdate(sessionId, update);
    },
    async requestClient(method, params) {
      // Reconcile an already-dispatched create so its returned ID can be killed
      // and released. Cleanup must still reach the host after prompt cancellation.
      const reconcileOrCleanup = ["terminal/create", "terminal/kill", "terminal/release"].includes(method);
      return requestClient(method, params, session.sessionId, reconcileOrCleanup ? undefined : session.activePrompt?.signal);
    }
  };
}

function dirnameFromImportMeta(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function resolveRepoRoot(): string {
  if (process.env.BUAP_REPO_ROOT) {
    return path.resolve(process.env.BUAP_REPO_ROOT);
  }

  const here = dirnameFromImportMeta();
  return path.resolve(here, "../../..");
}

async function readText(repoRoot: string, relativePath: string): Promise<string> {
  return fs.readFile(path.join(repoRoot, relativePath), "utf8");
}

async function loadBuap(): Promise<LoadedBuap> {
  const repoRoot = resolveRepoRoot();
  const files: Record<string, string> = {};

  for (const relativePath of REQUIRED_BUAP_FILES) {
    files[relativePath] = await readText(repoRoot, relativePath);
  }

  const profilePack = JSON.parse(
    files["personalization/bmo-council-personality-profiles.json"]
  ) as ProfilePack;

  return { repoRoot, files, profilePack };
}

function defaultPersonalization(profilePack: ProfilePack): PersonalizationState {
  return {
    buddy_profile_id: process.env.BUAP_DEFAULT_BUDDY_PROFILE || "bmo",
    lil_buddy_profile_id: process.env.BUAP_DEFAULT_LIL_BUDDY_PROFILE || "finn",
    selected_profile_pack_id: profilePack.profile_pack_id ?? "bmo-council-v1"
  };
}

function personalizationPath(): string | null {
  return process.env.BUAP_PERSONALIZATION_FILE
    ? path.resolve(process.env.BUAP_PERSONALIZATION_FILE)
    : null;
}

async function loadPersonalization(profilePack: ProfilePack): Promise<PersonalizationState> {
  const fallback = defaultPersonalization(profilePack);
  const configuredPath = personalizationPath();
  if (!configuredPath) return fallback;

  try {
    const raw = await fs.readFile(configuredPath, "utf8");
    return { ...fallback, ...(JSON.parse(raw) as Partial<PersonalizationState>) };
  } catch {
    return fallback;
  }
}

async function savePersonalization(state: PersonalizationState): Promise<void> {
  const configuredPath = personalizationPath();
  if (!configuredPath) return;

  await fs.mkdir(path.dirname(configuredPath), { recursive: true });
  await fs.writeFile(configuredPath, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function hasFirstRunNames(state: PersonalizationState): boolean {
  return Boolean(
    state.user_display_name &&
      state.buddy_display_name &&
      state.lil_buddy_display_name
  );
}

function extractTextContent(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";

  return prompt
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const typed = block as Record<string, unknown>;
      if (typed.type === "text" && typeof typed.text === "string") return typed.text;
      if (typed.type === "resource") {
        const resource = typed.resource as Record<string, unknown> | undefined;
        const uri = typeof resource?.uri === "string" ? resource.uri : "embedded resource";
        const text = typeof resource?.text === "string" ? resource.text : "";
        return text ? `\n[${uri}]\n${text}` : `\n[${uri}]`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function parseKeyValues(input: string): Record<string, string> {
  const result: Record<string, string> = {};
  const regex = /(user|buddy_source|lil_buddy_source|buddy_profile|lil_buddy_profile|profile_pack|buddy|lil_buddy)=("([^"]*)"|'([^']*)'|([^\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(input))) {
    result[match[1]] = match[3] ?? match[4] ?? match[5] ?? "";
  }
  return result;
}

function normalizeNameSource(value: string | undefined): "user" | "self" | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized === "user" || normalized === "self" ? normalized : undefined;
}

const SELF_NAME_CANDIDATES = {
  buddy: ["Atlas", "Rowan", "Milo", "Juno", "Arlo", "Sage", "Hudson", "Remy", "Orion", "Nova", "Ellis", "Piper"],
  lil_buddy: ["Finn", "Pip", "Scout", "Nico", "Kit", "Rook", "Pixel", "Mochi", "Toby", "Bean", "Wren", "Dash"]
} as const;

function chooseSelfName(
  slot: keyof typeof SELF_NAME_CANDIDATES,
  exclude: Array<string | undefined>
): string {
  const blocked = new Set(
    exclude.filter(Boolean).map((value) => value!.trim().toLowerCase())
  );
  const available = SELF_NAME_CANDIDATES[slot].filter(
    (candidate) => !blocked.has(candidate.toLowerCase())
  );
  const pool = available.length ? available : SELF_NAME_CANDIDATES[slot];
  return pool[crypto.randomInt(pool.length)];
}

function applyPersonalizationCommand(
  text: string,
  current: PersonalizationState,
  profilePack: ProfilePack
): PersonalizationState | null {
  if (!/^\/buap personalize(?:\s|$)/i.test(text.trim())) return null;

  const values = parseKeyValues(text);
  const userDisplayName = values.user || current.user_display_name;
  const buddyNameSource =
    normalizeNameSource(values.buddy_source) ??
    (values.buddy ? "user" : current.buddy_name_source);
  const lilBuddyNameSource =
    normalizeNameSource(values.lil_buddy_source) ??
    (values.lil_buddy ? "user" : current.lil_buddy_name_source);

  let buddyDisplayName = values.buddy || current.buddy_display_name;
  let lilBuddyDisplayName = values.lil_buddy || current.lil_buddy_display_name;

  if (!buddyDisplayName && buddyNameSource === "self") {
    buddyDisplayName = chooseSelfName("buddy", [userDisplayName, lilBuddyDisplayName]);
  }
  if (!lilBuddyDisplayName && lilBuddyNameSource === "self") {
    lilBuddyDisplayName = chooseSelfName("lil_buddy", [userDisplayName, buddyDisplayName]);
  }

  const next: PersonalizationState = {
    ...current,
    user_display_name: userDisplayName,
    buddy_display_name: buddyDisplayName,
    buddy_name_source: buddyNameSource,
    lil_buddy_display_name: lilBuddyDisplayName,
    lil_buddy_name_source: lilBuddyNameSource,
    buddy_profile_id: values.buddy_profile || current.buddy_profile_id || "bmo",
    lil_buddy_profile_id: values.lil_buddy_profile || current.lil_buddy_profile_id || "finn",
    selected_profile_pack_id:
      values.profile_pack || current.selected_profile_pack_id || profilePack.profile_pack_id || "bmo-council-v1",
    first_run_personalization_complete: Boolean(
      userDisplayName && buddyDisplayName && lilBuddyDisplayName
    ),
    updated_at: new Date().toISOString()
  };

  return next;
}

function profileById(profilePack: ProfilePack, id: string): Profile | undefined {
  return profilePack.profiles?.find((profile) => profile.id === id);
}

function renderProfile(profile: Profile | undefined, fallbackId: string): string {
  if (!profile) return fallbackId;
  const role = profile.role ? ` — ${profile.role}` : "";
  return `${profile.display_name ?? profile.id}${role}`;
}

function renderProfileList(profilePack: ProfilePack): string {
  const profiles = profilePack.profiles ?? [];
  return profiles
    .map((profile) => {
      const bestFor = profile.best_for?.length ? ` Best for: ${profile.best_for.join(", ")}.` : "";
      return `- \`${profile.id}\` — ${profile.display_name ?? profile.id}${profile.role ? `, ${profile.role}` : ""}.${bestFor}`;
    })
    .join("\n");
}

function renderFirstRun(profilePack: ProfilePack): string {
  const profiles = renderProfileList(profilePack);
  return [
    "Before I lock in your setup, what should I call you? For your main Buddy and Lil Buddy, do you want to name them yourself, or should each choose its own name?",
    "",
    "\"Buddy\" and \"Lil Buddy\" are relationship/role labels. Their individual names can be user-selected or self-selected.",
    "",
    "User-named example:",
    "",
    "```text",
    "/buap personalize user=\"Cody\" buddy=\"Atlas\" buddy_source=user lil_buddy=\"Finn\" lil_buddy_source=user buddy_profile=bmo lil_buddy_profile=finn",
    "```",
    "",
    "Let both agents choose their own names:",
    "",
    "```text",
    "/buap personalize user=\"Cody\" buddy_source=self lil_buddy_source=self buddy_profile=bmo lil_buddy_profile=finn",
    "```",
    "",
    "Defaults if you just want the classic personality setup:",
    "",
    "- Main Buddy profile: `bmo`",
    "- Lil Buddy profile: `finn`",
    "",
    "Available profile IDs:",
    profiles
  ].join("\n");
}

function renderOnline(state: PersonalizationState, profilePack: ProfilePack): string {
  const buddyProfile = renderProfile(profileById(profilePack, state.buddy_profile_id), state.buddy_profile_id);
  const lilBuddyProfile = renderProfile(
    profileById(profilePack, state.lil_buddy_profile_id),
    state.lil_buddy_profile_id
  );

  return [
    `**${state.buddy_display_name ?? "Buddy"} is online.**`,
    "",
    `User: ${state.user_display_name ?? "unknown"}`,
    `Main Buddy: ${state.buddy_display_name ?? "Buddy"} (${buddyProfile})`,
    `Lil Buddy: ${state.lil_buddy_display_name ?? "Lil Buddy"} (${lilBuddyProfile})`,
    "",
    "Try these commands:",
    "",
    "- `/buap help`",
    "- `/buap read path=README.md`",
    "- `/buap patch path=README.md find=\"old\" replace=\"new\"`",
    "- `/buap ask prompt=\"summarize this repo\"`",
    "- `/buap git status`",
    "- `/buap git diff path=README.md`",
    "- `/buap mcp`",
    "",
    "Lil Buddy report:",
    "",
    "```json",
    JSON.stringify(
      {
        status: "done",
        summary: "BUAP ACP agent booted, loaded personalization/profile defaults, and is ready for editor-scoped work.",
        actions_taken: [
          "loaded BUAP prompt files",
          "loaded BMO council profile pack",
          "negotiated ACP session lifecycle",
          "enabled guarded runtime commands"
        ],
        evidence: REQUIRED_BUAP_FILES,
        risks_or_permissions: [
          "File reads are workspace-confined.",
          "Patch command proposes diffs only; it does not write to disk.",
          "Git commands are read-only status/diff helpers.",
          "MCP execution is reported but not invoked until explicit capability handling is added."
        ],
        next_recommended_command: "/buap help"
      },
      null,
      2
    ),
    "```"
  ].join("\n");
}

async function renderPromptResponse(
  text: string,
  state: PersonalizationState,
  profilePack: ProfilePack,
  buap: LoadedBuap,
  session?: SessionState
): Promise<{ response: string; state: PersonalizationState }> {
  const commandState = applyPersonalizationCommand(text, state, profilePack);
  if (commandState) {
    await savePersonalization(commandState);
    return {
      state: commandState,
      response: [
        "Personalization saved for this BUAP ACP agent.",
        "",
        renderOnline(commandState, profilePack)
      ].join("\n")
    };
  }

  if (/^\/buap profiles(?:\s|$)/i.test(text.trim())) {
    return { state, response: renderProfileList(profilePack) };
  }

  if (!hasFirstRunNames(state) && !/^\/buap help(?:\s|$)/i.test(text.trim())) {
    return { state, response: renderFirstRun(profilePack) };
  }

  const client = session ? buildClientBridge(session) : undefined;
  const runtime = await handleRuntimeCommand({ text, state, profilePack, buap, session, client });
  if (runtime.handled) {
    return { state, response: runtime.response };
  }

  // Opted-in Hermes host turns ordinary ACP chat into a real agent turn.
  // Unknown /buap commands remain local to avoid accidental remote execution.
  if (["hermes", "hermes-cli"].includes(process.env.BUAP_MODEL_BACKEND || "") && text.trim() && !text.trim().toLowerCase().startsWith("/buap")) {
    const hermes = await handleRuntimeCommand({ text: "/buap ask " + text, state, profilePack, buap, session, client });
    if (hermes.handled) return { state, response: hermes.response };
  }

  return { state, response: renderOnline(state, profilePack) };
}

function send(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function requestClient(method: string, params: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<unknown> {
  const id = `client_${nextClientRequestId++}`;
  const timeoutMs = Number(process.env.BUAP_CLIENT_REQUEST_TIMEOUT_MS || 300000);

  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("ACP prompt cancelled.")); return; }
    const cleanup = () => signal?.removeEventListener("abort", cancel);
    const cancel = () => {
      clearTimeout(timeout);
      pendingClientRequests.delete(id);
      cleanup();
      reject(new Error("ACP prompt cancelled."));
    };
    const timeout = setTimeout(() => {
      pendingClientRequests.delete(id);
      cleanup();
      reject(new Error(`ACP client method "${method}" timed out for session ${sessionId}.`));
    }, timeoutMs);

    signal?.addEventListener("abort", cancel, { once: true });
    pendingClientRequests.set(id, { resolve, reject, timeout, cleanup });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function handleClientResponse(message: JsonRpcMessage): boolean {
  if (message.method || message.id === undefined || message.id === null) return false;
  const pending = pendingClientRequests.get(message.id);
  if (!pending) return false;

  pendingClientRequests.delete(message.id);
  clearTimeout(pending.timeout);
  pending.cleanup();

  if (message.error) {
    pending.reject(
      new Error(
        `ACP client request ${String(message.id)} failed: ${message.error.message ?? "unknown error"}`
      )
    );
  } else {
    pending.resolve(message.result);
  }

  return true;
}

function sendResponse(id: RequestId | undefined, result: unknown): void {
  if (id === undefined) return;
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id: RequestId | undefined, code: number, message: string): void {
  if (id === undefined) return;
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update }
  });
}

function makeSessionId(): string {
  return `sess_${crypto.randomBytes(8).toString("hex")}`;
}

async function handleMessage(
  message: JsonRpcMessage,
  buap: LoadedBuap,
  personalization: { value: PersonalizationState }
): Promise<void> {
  if (message.jsonrpc !== "2.0" || !message.method) {
    sendError(message.id, -32600, "Invalid JSON-RPC 2.0 ACP message");
    return;
  }

  switch (message.method) {
    case "initialize": {
      clientCapabilities = (message.params?.clientCapabilities as Record<string, unknown>) ?? {};
      sendResponse(message.id, {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: false,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: {
            embeddedContext: true
          },
          sessionCapabilities: {
            close: {}
          },
          _meta: {
            buap: {
              profile: "XCODE_ACP_BUAP.md",
              defaultBuddyProfile: process.env.BUAP_DEFAULT_BUDDY_PROFILE || "bmo",
              defaultLilBuddyProfile: process.env.BUAP_DEFAULT_LIL_BUDDY_PROFILE || "finn",
              advertisedCommands: availableCommands().map((command) => command.name),
              capabilityAdvertisement: {
                method: "session/update",
                sessionUpdate: "available_commands_update"
              }
            }
          }
        },
        agentInfo: {
          name: AGENT_NAME,
          title: AGENT_TITLE,
          version: AGENT_VERSION
        },
        authMethods: []
      });
      return;
    }

    case "session/new": {
      const sessionId = makeSessionId();
      sessions.set(sessionId, {
        sessionId,
        cwd: typeof message.params?.cwd === "string" ? message.params.cwd : undefined,
        mcpServers: Array.isArray(message.params?.mcpServers) ? message.params.mcpServers : [],
        createdAt: new Date().toISOString()
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: availableCommands()
      });
      sendResponse(message.id, { sessionId });
      return;
    }

    case "session/close": {
      const sessionId = String(message.params?.sessionId ?? "");
      sessions.get(sessionId)?.activePrompt?.abort();
      sessions.delete(sessionId);
      sendResponse(message.id, {});
      return;
    }

    case "session/cancel": {
      sessions.get(String(message.params?.sessionId ?? ""))?.activePrompt?.abort();
      sendResponse(message.id, { stopReason: "cancelled" });
      return;
    }

    case "session/prompt": {
      const sessionId = String(message.params?.sessionId ?? "");
      const session = sessions.get(sessionId);
      if (!session) {
        sendError(message.id, -32001, `Unknown ACP session: ${sessionId}`);
        return;
      }
      if (session.activePrompt) {
        sendError(message.id, -32003, "An ACP prompt is already active in this session.");
        return;
      }
      const promptController = new AbortController();
      session.activePrompt = promptController;

      try {

      const promptText = extractTextContent(message.params?.prompt);
      const messageId = `msg_${crypto.randomBytes(6).toString("hex")}`;

      sendSessionUpdate(sessionId, {
        sessionUpdate: "plan",
        entries: [
          {
            content: "Load BUAP and selected Buddy/Lil Buddy profiles",
            priority: "high",
            status: "completed"
          },
          {
            content: "Confirm first-run personalization before doing app/editor work",
            priority: "high",
            status: hasFirstRunNames(personalization.value) ? "completed" : "pending"
          },
          {
            content: "Route workspace actions through guarded BUAP runtime commands",
            priority: "high",
            status: "completed"
          },
          {
            content: "Stay inside ACP client capabilities for file, terminal, MCP, and source-control operations",
            priority: "high",
            status: "completed"
          }
        ]
      });

      const rendered = await renderPromptResponse(
        promptText,
        personalization.value,
        buap.profilePack,
        buap,
        session
      );
      personalization.value = rendered.state;

      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: {
          type: "text",
          text: rendered.response
        }
      });

      sendResponse(message.id, { stopReason: promptController.signal.aborted ? "cancelled" : "end_turn" });
      } catch (error) {
        if (promptController.signal.aborted) {
          sendResponse(message.id, { stopReason: "cancelled" });
        } else {
          throw error;
        }
      } finally {
        if (session.activePrompt === promptController) delete session.activePrompt;
      }
      return;
    }

    case "buap/status": {
      sendResponse(message.id, {
        repoRoot: buap.repoRoot,
        loadedFiles: Object.keys(buap.files),
        profilePack: buap.profilePack.profile_pack_id,
        personalization: personalization.value,
        clientCapabilities,
        sessions: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          cwd: session.cwd,
          mcpServerCount: session.mcpServers.length,
          createdAt: session.createdAt
        }))
      });
      return;
    }

    default:
      sendError(message.id, -32601, `Unsupported ACP method: ${message.method}`);
  }
}

async function main(): Promise<void> {
  const buap = await loadBuap();
  const personalization = { value: await loadPersonalization(buap.profilePack) };
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("close", () => {
    for (const session of sessions.values()) session.activePrompt?.abort();
  });

  process.stderr.write(`${AGENT_NAME} ready; repo=${buap.repoRoot}\n`);

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      sendError(null, -32700, "Parse error: ACP stdio messages must be newline-delimited JSON-RPC");
      return;
    }

    if (handleClientResponse(message)) return;

    void handleMessage(message, buap, personalization).catch((error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      sendError(message.id, -32000, text);
    });
  });
}

void main().catch((error: unknown) => {
  const text = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${AGENT_NAME} failed to start:\n${text}\n`);
  process.exitCode = 1;
});
