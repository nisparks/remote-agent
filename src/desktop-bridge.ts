import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { catalogModelId, desktopModelRef } from "./model-catalog.js";
import {
  isPermissionMode,
  isSessionMode,
  type DeliveryMode,
  type PermissionMode,
  type RepositoryTrustSnapshot,
  type SessionMode,
  type SessionPermissionState,
} from "./types.js";

const RUN_DIR = path.join(os.homedir(), ".copilot", "run");
// `session.model_change` sources that mean someone chose a model in the desktop app itself.
const EXTERNAL_MODEL_SOURCES = new Set(["model_picker", "model_command", "settings_command", "config_command"]);
// Loading a session with a long history before it takes a message can take a while.
const SEND_CONFIRM_TIMEOUT_MS = 20_000;

export interface DesktopConnectionInfo {
  port: number;
  pid: number | null;
  token: string;
}

export interface DesktopProject {
  id: string;
  name: string;
  containerKind: "repository" | "folder";
  mainRepoPath: string;
  githubOwner?: string;
  githubRepo?: string;
}

export interface CreatedWorkspace {
  id: string;
  displayPath: string;
}

/** A request the desktop refused for a reason the user can fix (unavailable option, change in flight). */
export class DesktopConflictError extends Error {}

/**
 * The app refused a model change because the conversation is larger than the model can take, and offered
 * to compact it first (`compaction` on the refusal). The message is the app's explanation.
 */
export class ModelChangeNeedsCompaction extends Error {}

interface TrackedPermissionState extends SessionPermissionState {
  /** Only a projection reports which modes the session's policy allows. */
  availableReported: boolean;
  incarnation?: string;
  revision?: number;
}

const DEFAULT_AVAILABLE_PERMISSION_MODES: PermissionMode[] = ["manual", "allow-all"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Desktop 1.5 renamed `project_list.projects` to `repository_list.repositories`; accept either. */
function repositoryList(message: Record<string, unknown>): unknown[] | undefined {
  if (message.type === "repository_list" && Array.isArray(message.repositories)) return message.repositories;
  if (message.type === "project_list" && Array.isArray(message.projects)) return message.projects;
  return undefined;
}

/** The catalog id of the model in a pushed model message, which names a provider's model by `provider_id`. */
function reportedModelId(message: Record<string, unknown>): string {
  if (typeof message.model !== "string" || !message.model) return "";
  return catalogModelId(message.model, typeof message.provider_id === "string" ? message.provider_id : undefined);
}

export class DesktopAppBridge extends EventEmitter {
  private ws: WebSocket | null = null;
  private connected = false;
  private currentPort: number | null = null;
  private currentPid: number | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private pendingRequests = new Map<
    string,
    {
      resolve: (data: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
      rejectOnDisconnect: boolean;
      /** For requests answered in several messages: true once `msg` is the final answer. */
      isFinal?: (msg: Record<string, unknown>) => boolean;
    }
  >();
  private liveWorkspaces = new Map<string, Record<string, unknown>>();
  private sessionModes = new Map<string, SessionMode>();
  private modeChanges = new Set<string>();
  private permissionStates = new Map<string, TrackedPermissionState>();
  private permissionChanges = new Set<string>();
  private permissionModeIntents = new Map<string, number>();
  private repositoryTrustChanges = new Set<string>();
  private sessionAutoTiers = new Map<string, string>();
  /** Changes the app queued because the session was mid-turn; cleared when the runtime applies one. */
  private queuedSelections = new Map<
    string,
    { model: string; reasoningEffort?: string; contextTier?: string; autoTier?: string }
  >();
  /** Whether each session is mid-turn, from its own root turn events (absent until one is seen). */
  private busySessions = new Map<string, boolean>();
  /** The last model this bridge asked each session to switch to, to tell the app's echoes apart. */
  private lastSentModels = new Map<string, { model: string; wireModel: string; at: number }>();
  /** Replies a slash command printed (ephemeral assistant messages), by the command's request id. */
  private commandOutputs = new Map<string, string[]>();
  /** Requests answered by a message that doesn't echo the request id. */
  private messageWaiters = new Set<{
    match: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
  }>();

  start(): void {
    this.stopping = false;
    this.connect();
  }

  stop(): void {
    this.stopping = true;
    this.emit("disconnected");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [, req] of this.pendingRequests) {
      clearTimeout(req.timer);
      req.reject(new Error("Bridge stopped"));
    }
    this.pendingRequests.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.connected = false;
    this.sessionModes.clear();
    this.permissionStates.clear();
    this.permissionModeIntents.clear();
  }

  isConnected(): boolean {
    return this.connected;
  }

  getPort(): number | null {
    return this.currentPort;
  }

  getPid(): number | null {
    return this.currentPid;
  }

  getLiveWorkspaces(): Map<string, Record<string, unknown>> {
    return this.liveWorkspaces;
  }

  getSessionMode(sessionId: string): SessionMode | undefined {
    return this.sessionModes.get(sessionId);
  }

  private recordSessionMode(sessionId: string, mode: SessionMode): void {
    if (this.sessionModes.get(sessionId) === mode) return;
    this.sessionModes.set(sessionId, mode);
    this.emit("mode_changed", { sessionId, mode });
  }

  getSessionPermissionState(sessionId: string): SessionPermissionState | undefined {
    const tracked = this.permissionStates.get(sessionId);
    if (!tracked) return undefined;
    return {
      effective: tracked.effective,
      ...(tracked.requested ? { requested: tracked.requested } : {}),
      available: [...tracked.available],
    };
  }

  private recordPermissionState(
    sessionId: string,
    update: { effective?: PermissionMode; requested?: PermissionMode; available?: PermissionMode[]; incarnation?: string; revision?: number }
  ): void {
    const previous = this.permissionStates.get(sessionId);
    const effective = update.effective ?? previous?.effective;
    // Without an enforced mode there is nothing trustworthy to show yet.
    if (!effective) return;
    const next: TrackedPermissionState = {
      effective,
      requested: update.requested ?? previous?.requested,
      available: update.available ?? previous?.available ?? [...DEFAULT_AVAILABLE_PERMISSION_MODES],
      availableReported: Boolean(update.available) || Boolean(previous?.availableReported),
      incarnation: update.incarnation ?? previous?.incarnation,
      revision: update.revision ?? previous?.revision,
    };
    this.permissionStates.set(sessionId, next);
    if (
      previous?.effective !== next.effective ||
      previous?.requested !== next.requested ||
      previous?.available.join() !== next.available.join()
    ) {
      this.emit("permission_mode_changed", { sessionId, permissionMode: this.getSessionPermissionState(sessionId) });
    }
  }

  private applyPermissionProjection(sessionId: string, value: unknown): void {
    if (!value || typeof value !== "object") return;
    const state = value as Record<string, unknown>;
    const incarnation = typeof state.incarnation === "string" ? state.incarnation : undefined;
    const revision = typeof state.revision === "number" ? state.revision : undefined;
    const previous = this.permissionStates.get(sessionId);
    if (
      incarnation && previous?.incarnation === incarnation &&
      revision !== undefined && previous.revision !== undefined && revision <= previous.revision
    ) {
      return;
    }
    const available = Array.isArray(state.available_modes) ? state.available_modes.filter(isPermissionMode) : [];
    this.recordPermissionState(sessionId, {
      effective: isPermissionMode(state.effective_mode) ? state.effective_mode : undefined,
      requested: isPermissionMode(state.requested_mode) ? state.requested_mode : undefined,
      available: available.length ? available : undefined,
      incarnation,
      revision,
    });
  }

  private readConnectionInfo(): DesktopConnectionInfo | null {
    try {
      const portFile = path.join(RUN_DIR, "ws.port");
      const tokenFile = path.join(RUN_DIR, "ws.token");
      if (!fs.existsSync(portFile) || !fs.existsSync(tokenFile)) {
        return null;
      }
      const portLines = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
      const port = Number(portLines[0]);
      const pid = portLines[1] ? Number(portLines[1]) : null;
      const token = fs.readFileSync(tokenFile, "utf8").trim().split(/\r?\n/)[0];
      if (!port || !token) return null;
      return { port, pid, token };
    } catch {
      return null;
    }
  }

  private scheduleReconnect(delayMs = 3000): void {
    if (this.stopping || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private connect(): void {
    if (this.stopping) return;
    const info = this.readConnectionInfo();
    if (!info) {
      this.connected = false;
      this.currentPort = null;
      this.currentPid = null;
      this.scheduleReconnect(4000);
      return;
    }

    this.currentPort = info.port;
    this.currentPid = info.pid;

    try {
      const url = `ws://127.0.0.1:${info.port}/?token=${encodeURIComponent(info.token)}`;
      // Unlike Node 22's built-in client, ws emits close even when the handshake fails.
      const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
      this.ws = ws;

      ws.onopen = () => {
        this.connected = true;
        this.emit("status", { connected: true, port: info.port, pid: info.pid });
        // Request initial workspace & chat inventory
        this.sendRaw({ type: "list_workspaces", request_id: crypto.randomUUID() });
        this.sendRaw({ type: "list_general_chat_sessions", request_id: crypto.randomUUID() });
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(String(event.data)) as Record<string, unknown>;
          this.handleServerMessage(data);
        } catch {
          // Ignore non-JSON frame
        }
      };

      ws.onerror = () => {
        // Handled in onclose
      };

      ws.onclose = () => {
        this.emit("disconnected");
        // A reply on the lost connection can't arrive. Don't lock the picker for the
        // entire cold-start timeout. Compaction still needs its duplicate-swap guard.
        for (const [id, request] of this.pendingRequests) {
          if (!request.rejectOnDisconnect) continue;
          clearTimeout(request.timer);
          this.pendingRequests.delete(id);
          request.reject(new Error("Desktop disconnected before confirming the model change. Check the model after reconnecting."));
        }
        this.connected = false;
        this.ws = null;
        this.emit("status", { connected: false, port: null, pid: null });
        // None of these can be observed while disconnected, and a restarted app starts over.
        this.queuedSelections.clear();
        this.sessionAutoTiers.clear();
        this.busySessions.clear();
        this.sessionModes.clear();
        this.permissionStates.clear();
        this.permissionModeIntents.clear();
        this.scheduleReconnect(3000);
      };
    } catch {
      this.connected = false;
      this.scheduleReconnect(4000);
    }
  }

  private handleServerMessage(msg: Record<string, unknown>): void {
    this.emit("desktop_message", msg);
    const type = String(msg.type || "");
    const reqId = typeof msg.request_id === "string" ? msg.request_id
      : typeof msg.client_request_id === "string" ? msg.client_request_id : undefined;
    const isOwnReply = reqId !== undefined && this.pendingRequests.has(reqId);

    for (const waiter of this.messageWaiters) {
      if (waiter.match(msg)) waiter.resolve(msg);
    }

    if (reqId && this.pendingRequests.has(reqId)) {
      const pending = this.pendingRequests.get(reqId)!;
      if (type === "error" || !pending.isFinal || pending.isFinal(msg)) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(reqId);
        if (type === "error") {
          pending.reject(new Error(String(msg.message || "Desktop WebSocket error")));
        } else {
          pending.resolve(msg);
        }
      }
    }

    // The app pushes its catalogs when they change (and in reply to its own UI's requests).
    if (!isOwnReply && (type === "models_list" || type === "session_models_list") && Array.isArray(msg.models)) {
      this.emit("catalog_changed", msg);
    }

    if (type === "workspace_list" && Array.isArray(msg.workspaces)) {
      for (const ws of msg.workspaces as Array<Record<string, unknown>>) {
        const id = String(ws.activeSessionId || ws.id || "");
        if (id) {
          this.liveWorkspaces.set(id, ws);
        }
      }
      this.emit("workspaces_updated", msg.workspaces);
    } else if (type === "general_chat_sessions_list" && Array.isArray(msg.sessions)) {
      this.emit("chats_updated");
    } else if (type === "session_event") {
      const sessionId = String(msg.session_id || "");
      const ev = (msg.event as Record<string, unknown>) || {};
      const evType = String(ev.type || "");
      const evData = (ev.data as Record<string, unknown>) || {};

      // A command's printed reply (e.g. /context) is an ephemeral message tagged with its request id.
      const commandOutput = typeof evData.commandRequestId === "string" ? this.commandOutputs.get(evData.commandRequestId) : undefined;
      if (commandOutput && evType === "assistant.message" && typeof evData.content === "string" && evData.content) {
        commandOutput.push(evData.content);
      }

      if (sessionId) {
        if (!ev.agentId) {
          // Root turn events (sub-agents carry an agentId) say whether the session is mid-turn.
          const busy =
            evType === "assistant.turn_start" || evType === "user.message"
              ? true
              : evType === "session.idle"
                ? false
                : undefined;
          if (busy !== undefined && this.busySessions.get(sessionId) !== busy) {
            this.busySessions.set(sessionId, busy);
            // workspace_list pushes can lag a turn; keep the session list's running flag current.
            const liveSession = this.liveWorkspaces.get(sessionId)?.session as Record<string, unknown> | undefined;
            if (liveSession && typeof liveSession === "object") liveSession.isRunning = busy;
            this.emit("busy_changed", { sessionId, busy });
          }
        }
        if (evType === "session.model_change" && !ev.agentId) {
          // Sub-agent switches (with an agentId) don't change the session's own model.
          const queued = this.queuedSelections.get(sessionId);
          this.queuedSelections.delete(sessionId);
          const newModel = typeof evData.newModel === "string" ? evData.newModel : "";
          // Fusion levels are recorded as autoTierIdCompat. The event may carry neither, so fall back
          // to a change queued from here.
          const recorded = evData.autoTier ?? evData.autoTierIdCompat;
          const tier =
            typeof recorded === "string" && recorded
              ? recorded
              : queued?.model === "auto"
                ? queued.autoTier
                : undefined;
          if (newModel === "auto" && tier) {
            this.sessionAutoTiers.set(sessionId, tier);
          } else if (newModel && newModel !== "auto") {
            this.sessionAutoTiers.delete(sessionId);
          }
          // A choice made in the desktop app replaces any choice still waiting here.
          if (typeof evData.source === "string" && EXTERNAL_MODEL_SOURCES.has(evData.source)) {
                this.emit("external_model_change", { sessionId, model: newModel || undefined });
          }
        } else if (evType === "session.idle" && !ev.agentId) {
          // Queued changes apply as the turn ends. Changing only the Auto level emits no model_change
          // event, so treat whatever is still queued as applied once the session is idle.
          const queued = this.queuedSelections.get(sessionId);
          this.queuedSelections.delete(sessionId);
          if (queued?.model === "auto" && queued.autoTier) this.sessionAutoTiers.set(sessionId, queued.autoTier);
        }
      }

      this.emit("session_event", {
        sessionId,
        event: ev,
      });
    } else if (type === "session_model_result" && !isOwnReply && typeof msg.session_id === "string") {
      // Pushed when a session's selection is restored (on resume, with a history_request_id) or changed
      // by another client.
      const model = reportedModelId(msg);
      const tier = typeof msg.auto_tier === "string" ? msg.auto_tier : "";
      if (model === "auto" && tier) this.sessionAutoTiers.set(msg.session_id, tier);
      else if (model && model !== "auto") this.sessionAutoTiers.delete(msg.session_id);
      if (!msg.history_request_id && model && !this.isEchoOfOwnSwitch(msg.session_id, model)) {
        this.emit("external_model_change", { sessionId: msg.session_id, model });
      }
    } else if (type === "session_model_queued" && !isOwnReply && typeof msg.session_id === "string") {
      // Another client (e.g. the desktop picker) queued a change for the end of the current turn. The app
      // may also echo our own queued changes this way, so keep fields the echo leaves out.
      const model = reportedModelId(msg);
      if (model) {
        const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
        const known = this.queuedSelections.get(msg.session_id);
        const same = known?.model === model ? known : undefined;
        this.queuedSelections.set(msg.session_id, {
          model,
          reasoningEffort: text(msg.reasoning_effort) ?? same?.reasoningEffort,
          contextTier: text(msg.context_tier) ?? same?.contextTier,
          autoTier: text(msg.auto_tier) ?? same?.autoTier,
        });
        if (!this.isEchoOfOwnSwitch(msg.session_id, model)) {
          this.emit("external_model_change", { sessionId: msg.session_id, model });
        }
      }
    } else if (
      (type === "session_command_started" || type === "session_command_complete") &&
      !isOwnReply &&
      typeof msg.session_id === "string" &&
      typeof msg.command_name === "string"
    ) {
      // A command running in the session (e.g. a compaction the app queued, from here or the desktop).
      this.emit("session_command", {
        sessionId: msg.session_id,
        commandName: msg.command_name,
        phase: type === "session_command_started" ? "started" : "complete",
        outcome: typeof msg.outcome === "string" ? msg.outcome : undefined,
      });
    } else if (type === "session_mode_changed" || type === "session_mode_result" || type === "session_state_result") {
      const mode = type === "session_mode_changed" ? msg.new_mode : msg.mode;
      if (typeof msg.session_id === "string" && isSessionMode(mode)) {
        this.recordSessionMode(msg.session_id, mode);
      }
    } else if (type === "session_permission_projection" && typeof msg.session_id === "string") {
      this.applyPermissionProjection(msg.session_id, msg.state);
    } else if (type === "session_permission_mode_changed" && typeof msg.session_id === "string") {
      // `permission_mode` is what was asked for; only `effective_permission_mode` says what is enforced.
      const available = Array.isArray(msg.available_permission_modes)
        ? msg.available_permission_modes.filter(isPermissionMode)
        : [];
      if (isPermissionMode(msg.permission_mode)) {
        this.permissionModeIntents.set(msg.session_id, (this.permissionModeIntents.get(msg.session_id) ?? 0) + 1);
      }
      this.recordPermissionState(msg.session_id, {
        effective: isPermissionMode(msg.effective_permission_mode) ? msg.effective_permission_mode : undefined,
        requested: isPermissionMode(msg.permission_mode) ? msg.permission_mode : undefined,
        available: available.length ? available : undefined,
      });
    } else if (
      type === "user_input_request" ||
      type === "exit_plan_mode_request" ||
      type === "session_title_updated" ||
      type === "artifacts_changed"
    ) {
      this.emit("desktop_notification", msg);
    }
  }

  sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.ws || !this.connected) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  async request(
    payload: Record<string, unknown>,
    timeoutMs = 6000,
    isFinal?: (msg: Record<string, unknown>) => boolean
  ): Promise<Record<string, unknown>> {
    if (!this.ws || !this.connected) {
      throw new Error("Desktop GitHub Copilot app WebSocket is not connected");
    }
    const requestId = String(payload.request_id || crypto.randomUUID());
    const fullPayload = { ...payload, request_id: requestId };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Timed out waiting for Desktop response to ${String(payload.type)}`));
      }, timeoutMs);

      const rejectOnDisconnect = payload.type === "set_session_model" && !payload.compact_conversation;
      this.pendingRequests.set(requestId, { resolve, reject, timer, isFinal, rejectOnDisconnect });
      const sent = this.sendRaw(fullPayload);
      if (!sent) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(new Error("Failed to send message over Desktop WebSocket"));
      }
    });
  }

  /** Inventory and workspace-ready notifications do not always echo request_id. */
  private waitForReply(
    payload: Record<string, unknown>,
    accept: (message: Record<string, unknown>) => boolean,
    timeoutMs = 15_000
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off("desktop_message", onMessage);
        this.off("disconnected", onDisconnect);
      };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const onDisconnect = () => fail(new Error("Desktop disconnected before confirmation. Refresh the session before trying again."));
      const onMessage = (message: Record<string, unknown>) => {
        try {
          if (message.type === "error" && message.request_id === payload.request_id) {
            throw new Error(String(message.message || "Desktop request failed"));
          }
          if (accept(message)) { cleanup(); resolve(message); }
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      };
      const timer = setTimeout(() => fail(new Error(`Timed out waiting for Desktop response to ${payload.type}. Check the session list before trying again.`)), timeoutMs);
      this.on("desktop_message", onMessage);
      this.on("disconnected", onDisconnect);
      if (!this.sendRaw(payload)) fail(new Error("Desktop GitHub Copilot app is not connected"));
    });
  }

  async listProjects(): Promise<DesktopProject[]> {
    const reply = await this.waitForReply(
      // Creation only needs local identity/path fields. Hydration waits for remote GitHub metadata.
      { type: "list_repositories", request_id: crypto.randomUUID() },
      (m) => repositoryList(m) !== undefined
    );
    return repositoryList(reply)!.flatMap((value) => {
      if (!value || typeof value !== "object") return [];
      const p = value as Record<string, unknown>;
      if (typeof p.id !== "string" || typeof p.name !== "string" || typeof p.mainRepoPath !== "string" ||
          !path.isAbsolute(p.mainRepoPath) || !["repository", "folder"].includes(String(p.containerKind))) return [];
      return [{
        id: p.id, name: p.name, mainRepoPath: p.mainRepoPath,
        containerKind: p.containerKind as DesktopProject["containerKind"],
        githubOwner: typeof p.githubOwner === "string" ? p.githubOwner : undefined,
        githubRepo: typeof p.githubRepo === "string" ? p.githubRepo : undefined,
      }];
    });
  }

  async getStorageLocation(): Promise<string> {
    const reply = await this.waitForReply(
      { type: "get_storage_location", request_id: crypto.randomUUID() },
      (m) => m.type === "storage_location"
    );
    if (typeof reply.path !== "string" || !path.isAbsolute(reply.path)) {
      throw new Error("Desktop did not provide a local project storage directory");
    }
    return reply.path;
  }

  async getRepositoryTrust(projectId: string, workspaceId?: string): Promise<RepositoryTrustSnapshot> {
    // The unhydrated list reports "absent" even when the repository itself has never been trusted.
    const reply = await this.request(
      { type: "list_repositories", prefer_hydrated: true },
      30_000,
      (m) => repositoryList(m) !== undefined && m.hydration_complete !== false
    );
    const repositories = repositoryList(reply) ??
      (Array.isArray(reply.repositories) ? reply.repositories : Array.isArray(reply.projects) ? reply.projects : []);
    const project = repositories.find((p): p is Record<string, unknown> => isRecord(p) && p.id === projectId);
    if (!project || typeof project.name !== "string" || typeof project.mainRepoPath !== "string") {
      throw new Error("The desktop did not return this repository. Refresh Tools.");
    }
    const local = Array.isArray(project.repoConfigTrustByHost)
      ? project.repoConfigTrustByHost.find((h): h is Record<string, unknown> => isRecord(h) && h.hostId === "local")
      : undefined;
    if (!local || typeof local.hasTrustGrant !== "boolean" || local.hasConfigSnapshot === false) {
      throw new Error("Repository trust is unavailable. Review repository trust in the desktop app.");
    }
    let trust = local.trust;
    if (workspaceId) {
      const workspace = await this.request(
        { type: "get_workspace_run_config", workspace_id: workspaceId },
        10_000,
        (m) => m.type === "workspace_run_config"
      );
      if ((workspace.repository_id ?? workspace.project_id) !== projectId || workspace.workspace_id !== workspaceId || !isRecord(workspace.run_config)) {
        throw new Error("The desktop returned a different workspace. Close and reopen Tools.");
      }
      if (typeof project.runConfigTrustKey === "string" && project.runConfigTrustKey !== workspace.run_config.trustKey) {
        throw new DesktopConflictError("Repository configuration changed while loading. Refresh and review it again.");
      }
      trust = workspace.run_config.repoConfigTrust;
    }
    if (!isRecord(trust) || !["repository_untrusted", "untrusted", "trusted", "absent"].includes(String(trust.status))) {
      throw new Error("The desktop returned an invalid repository-trust snapshot.");
    }
    const summary = isRecord(trust.currentSummary) ? trust.currentSummary : undefined;
    if (trust.status === "untrusted" && !summary) {
      throw new Error("The desktop did not return the configuration to review. Review it in the desktop app.");
    }
    const sha256 = typeof trust.currentSha256 === "string" && /^[a-f0-9]{64}$/i.test(trust.currentSha256)
      ? trust.currentSha256 : undefined;
    return {
      projectId, projectName: project.name, repositoryPath: project.mainRepoPath, workspaceId,
      status: trust.status as RepositoryTrustSnapshot["status"],
      hasTrustGrant: local.hasTrustGrant,
      trustAllFutureChanges: project.repoConfigTrustAllFutureChanges === true || local.trustAllFutureChanges === true,
      sha256, summary,
      canAccept: Boolean(sha256 && (trust.status === "repository_untrusted" || trust.status === "untrusted") &&
        !summary?.parseError && !summary?.projectExtensionsError && !summary?.repositoryHooksError),
    };
  }

  async acceptRepositoryTrust(
    sessionId: string, projectId: string, workspaceId: string | undefined, sha256: string, repositoryPath: string
  ): Promise<RepositoryTrustSnapshot> {
    if (this.repositoryTrustChanges.has(projectId)) {
      throw new DesktopConflictError("A repository-trust decision is already awaiting desktop confirmation.");
    }
    this.repositoryTrustChanges.add(projectId);
    try {
      const current = await this.getRepositoryTrust(projectId, workspaceId);
      if (!current.canAccept || current.sha256 !== sha256 || current.repositoryPath !== repositoryPath) {
        throw new DesktopConflictError("Repository trust changed. Refresh Tools and review it again before accepting.");
      }
      const reply = await this.request({
        type: "accept_repo_config", repository_id: projectId, project_id: projectId, host_id: "local",
        session_id: sessionId, workspace_id: workspaceId, sha256,
        trust_all_future_changes: true,
      }, 30_000, (m) => m.type === "command_result");
      if (reply.error) throw new Error(String(reply.error));
      const confirmed = await this.getRepositoryTrust(projectId, workspaceId);
      if (!confirmed.hasTrustGrant || !confirmed.trustAllFutureChanges ||
          !["trusted", "absent"].includes(confirmed.status)) {
        throw new Error("The desktop did not confirm repository trust. Refresh Tools before retrying.");
      }
      return confirmed;
    } finally {
      this.repositoryTrustChanges.delete(projectId);
    }
  }

  async registerProject(payload: Record<string, unknown>): Promise<DesktopProject> {
    const reply = await this.request({ ...payload, open_session: false }, 300_000,
      (m) => [
        "repository_created", "repository_create_failed", "repository_requires_init",
        "project_created", "project_create_failed", "project_requires_init",
      ].includes(String(m.type)));
    if (reply.type !== "repository_created" && reply.type !== "project_created") {
      throw new Error(String(reply.message || reply.error || "The desktop could not register this project."));
    }
    const p = (reply.repository ?? reply.project) as Partial<DesktopProject> | undefined;
    if (!p?.id || !p.name || !p.mainRepoPath || !["repository", "folder"].includes(String(p.containerKind))) {
      throw new Error("Desktop returned an incomplete project. Check its repository list before trying again.");
    }
    return p as DesktopProject;
  }

  async createWorkspace(project: DesktopProject, requestId: string, name: string): Promise<CreatedWorkspace> {
    let workspace: CreatedWorkspace | undefined;
    let ready = false;
    await this.waitForReply({
      type: project.containerKind === "folder" ? "create_folder_workspace" : "create_worktree_workspace",
      repository_id: project.id, project_id: project.id, workspace_id: requestId, request_id: requestId, name, defer_init: false,
    }, (m) => {
      if (m.type === "workspace_created" && m.request_id === requestId) {
        const w = m.workspace as Record<string, unknown> | undefined;
        if (w?.id !== requestId || typeof w.displayPath !== "string") {
          throw new Error("Desktop returned an incomplete workspace");
        }
        workspace = { id: requestId, displayPath: w.displayPath };
        ready ||= w.isInitialized === true || project.containerKind === "folder";
      }
      if (m.type === "workspace_init_progress" && m.workspace_id === requestId) {
        if (m.step === "failed" || m.step === "session_start_canceled") {
          throw new Error(String(m.error || m.message || "Workspace initialization failed"));
        }
        ready ||= m.step === "ready";
      }
      return Boolean(workspace && ready);
    }, 300_000);
    return workspace!;
  }

  async createSession(params: {
    requestId: string;
    workspace?: CreatedWorkspace;
    name: string;
    permissionMode: PermissionMode;
  }): Promise<string> {
    if (!isPermissionMode(params.permissionMode)) throw new Error("Choose tool permissions for the new session.");
    const reply = await this.request({
      type: "create_session", request_id: params.requestId, client_request_id: params.requestId,
      // "/" is the desktop protocol's sentinel for an app-managed standalone chat directory.
      cwd: params.workspace?.displayPath ?? "/",
      workspace_id: params.workspace?.id,
      session_type: params.workspace ? "project" : "general_chat",
      working_directory_name_hint: params.name,
      readable_working_directory: true,
      // Without this the runtime starts in Manual, and Autopilot then denies every unapproved tool. An
      // explicit choice is not inherited from the desktop default, as in the desktop's own picker.
      permission_mode: params.permissionMode,
      permission_mode_inherited: false,
    }, 120_000, (m) => m.type === "session_created" && m.provisional !== true);
    if (typeof reply.session_id !== "string" || !reply.session_id) {
      throw new Error("Desktop did not confirm a session ID. Check the session list before trying again.");
    }
    return reply.session_id;
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.waitForReply(
      { type: "rename_session", session_id: sessionId, title, request_id: crypto.randomUUID() },
      (m) => m.type === "session_title_updated" && m.session_id === sessionId && m.title === title
    );
  }

  async sendMessage(params: {
    sessionId: string;
    prompt: string;
    displayPrompt?: string;
    deliveryMode?: DeliveryMode;
    mode?: SessionMode;
    attachmentPaths?: string[];
  }): Promise<{ ok: boolean; method: "desktop-ws"; confirmed: boolean; messageId?: string }> {
    if (!this.connected) {
      throw new Error("Desktop App WebSocket is not connected");
    }

    if (params.mode) {
      await this.setSessionMode(params.sessionId, params.mode);
    }

    const attachments = (params.attachmentPaths || []).map((p) => ({
      type: "file",
      path: p,
      displayName: path.basename(p) || "attachment",
    }));

    const payload: Record<string, unknown> = {
      type: "send_message",
      session_id: params.sessionId,
      prompt: params.prompt,
      display_prompt: params.displayPrompt || params.prompt,
      delivery_mode: params.deliveryMode || "immediate",
    };

    if (attachments.length > 0) {
      payload.attachments = attachments;
    }

    // The app answers `session_message_sent` once the session has taken the message (loading it first if
    // needed) and `error` when it can't deliver it. Without waiting, a dropped message looks sent.
    let reply: Record<string, unknown>;
    try {
      reply = await this.request(payload, SEND_CONFIRM_TIMEOUT_MS, (m) =>
        m.type === "session_message_sent" || m.type === "session_message_delivery_unknown"
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/^Timed out waiting/.test(message)) return { ok: true, method: "desktop-ws", confirmed: false };
      throw new Error(message.replace(/^Failed to send message:\s*/i, "") || message);
    }
    const messageId = typeof reply.message_id === "string" ? reply.message_id : undefined;
    return { ok: true, method: "desktop-ws", confirmed: reply.type === "session_message_sent", messageId };
  }

  respondToUserInput(params: {
    sessionId: string;
    requestId: string;
    answer: string;
    wasFreeform?: boolean;
  }): boolean {
    return this.sendRaw({
      type: "respond_to_user_input",
      session_id: params.sessionId,
      request_id: params.requestId,
      answer: params.answer,
      was_freeform: Boolean(params.wasFreeform),
    });
  }

  respondToPlanApproval(params: {
    sessionId: string;
    requestId: string;
    approved: boolean;
    feedback?: string;
    selectedAction?: string;
  }): boolean {
    return this.sendRaw({
      type: "respond_to_exit_plan_mode",
      session_id: params.sessionId,
      request_id: params.requestId,
      approved: params.approved,
      feedback: params.feedback || undefined,
      selected_action: params.selectedAction || "autopilot",
    });
  }

  async respondToPermission(params: {
    sessionId: string;
    requestId: string;
    approved: boolean;
    sessionApproval?: { kind: "write" };
  }): Promise<string> {
    if (params.sessionApproval && (!params.approved || params.sessionApproval.kind !== "write")) {
      throw new Error("Session approval is only supported for an explicit file-write approval.");
    }
    let result = "";
    // Same decisions the desktop's own prompt sends; sub-agent and child-execution requests are answered on the root session too.
    await this.waitForReply({
      type: "respond_to_permission",
      session_id: params.sessionId,
      request_id: params.requestId,
      result: params.approved ? (params.sessionApproval ? "approve-for-session" : "approve-once") : "reject",
      ...(params.sessionApproval ? { approval: params.sessionApproval } : {}),
    }, (message) => {
      if (message.type !== "session_event" || message.session_id !== params.sessionId) return false;
      const event = message.event as {
        type?: string; data?: { requestId?: string; result?: { kind?: string; approval?: { kind?: string } } };
      } | undefined;
      if (event?.type !== "permission.completed" || event.data?.requestId !== params.requestId) return false;
      result = event.data.result?.kind || "";
      if (!result) throw new Error("The desktop completed the request without reporting its permission decision.");
      if (params.sessionApproval && result === "approved-for-session" && event.data.result?.approval?.kind !== "write") {
        throw new Error("The desktop did not confirm a session-scoped file-write approval.");
      }
      return true;
    });
    return result;
  }

  async setSessionMode(sessionId: string, mode: SessionMode): Promise<SessionMode> {
    if (!isSessionMode(mode)) throw new Error("Invalid session mode");
    if (this.modeChanges.has(sessionId)) throw new Error("A mode change is already awaiting desktop confirmation.");
    this.modeChanges.add(sessionId);
    try {
      const reply = await this.waitForReply({
        type: "set_session_mode", session_id: sessionId, mode, request_id: crypto.randomUUID(),
      }, (message) => message.session_id === sessionId &&
        (message.type === "session_mode_changed" || message.type === "session_mode_result"));
      const applied = reply.type === "session_mode_changed" ? reply.new_mode : reply.mode;
      if (!isSessionMode(applied)) throw new Error("The desktop returned an invalid session mode.");
      const current = this.sessionModes.get(sessionId) ?? applied;
      if (applied !== mode || current !== mode) {
        throw new Error(`The desktop confirmed ${current}, not the requested ${mode}. Refresh the session.`);
      }
      return current;
    } finally {
      this.modeChanges.delete(sessionId);
    }
  }

  /** Asks the desktop which tool-permission mode the session enforces (pushes a projection too). */
  async getSessionPermissionMode(sessionId: string): Promise<SessionPermissionState> {
    const reply = await this.request(
      { type: "get_session_permission_mode", session_id: sessionId },
      10_000,
      (m) => m.type === "command_result"
    );
    if (typeof reply.error === "string" && reply.error) throw new Error(reply.error);
    if (!isPermissionMode(reply.data)) throw new Error("The desktop returned an invalid permission mode.");
    this.recordPermissionState(sessionId, { effective: reply.data });
    return this.getSessionPermissionState(sessionId)!;
  }

  /** Same request as the desktop's own permission picker; resolves only once the runtime enforces `mode`. */
  async setSessionPermissionMode(sessionId: string, mode: PermissionMode): Promise<SessionPermissionState> {
    if (!isPermissionMode(mode)) throw new DesktopConflictError("Invalid tool-permission mode.");
    if (this.permissionChanges.has(sessionId)) {
      throw new DesktopConflictError("A tool-permission change is already awaiting desktop confirmation.");
    }
    const known = this.permissionStates.get(sessionId);
    if (known?.availableReported && !known.available.includes(mode)) {
      throw new DesktopConflictError(`The desktop doesn't offer ${mode} for this session.`);
    }
    this.permissionModeIntents.set(sessionId, (this.permissionModeIntents.get(sessionId) ?? 0) + 1);
    this.permissionChanges.add(sessionId);
    try {
      const reply = await this.request({
        type: "set_session_auto_approve",
        session_id: sessionId,
        auto_approve: mode === "allow-all",
        permission_mode: mode,
      }, 15_000, (m) => m.type === "command_result");
      if (typeof reply.error === "string" && reply.error) throw new Error(reply.error);
      if (!isPermissionMode(reply.data)) throw new Error("The desktop returned an invalid permission mode.");
      this.recordPermissionState(sessionId, { effective: reply.data, requested: mode });
      if (reply.data !== mode) {
        throw new Error(`The desktop enforces ${reply.data}, not the requested ${mode}. Review repository trust and permission policy in Tools.`);
      }
      return this.getSessionPermissionState(sessionId)!;
    } finally {
      this.permissionChanges.delete(sessionId);
    }
  }

  /** For a session that may still be starting: confirms `mode`, applying it if the runtime started otherwise. */
  async ensureSessionPermissionMode(sessionId: string, mode: PermissionMode, attempts = 4): Promise<SessionPermissionState> {
    let lastError: unknown = new Error("The desktop did not confirm the tool permissions.");
    const initialIntent = this.permissionModeIntents.get(sessionId) ?? 0;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000));
      let current: SessionPermissionState;
      try {
        current = await this.getSessionPermissionMode(sessionId);
      } catch (error) {
        lastError = error;
        if (!this.connected || error instanceof DesktopConflictError) break;
        continue;
      }
      if (current.effective === mode) return current;
      if ((this.permissionModeIntents.get(sessionId) ?? 0) !== initialIntent && current.requested !== mode) {
        throw new Error("Tool permissions changed while confirming the new session; keeping the latest desktop selection.");
      }
      // A set can time out after reaching the desktop. Never retry an uncertain permission write.
      return await this.setSessionPermissionMode(sessionId, mode);
    }
    throw lastError;
  }

  /** The desktop app's live model catalog: `{ type: "models_list", models, auto_tiers }`. */
  async listModels(): Promise<Record<string, unknown>> {
    const reply = await this.request({ type: "list_models" }, 10_000);
    if (reply.type !== "models_list") {
      throw new Error(`Unexpected reply to list_models: ${String(reply.type)}`);
    }
    return reply;
  }

  /**
   * One session's own model list: `{ type: "session_models_list", models, auto_tiers? }`. Sessions can run
   * under different accounts, so this decides which models and Auto levels the session accepts.
   * `auto_tiers` is absent for sessions without Auto levels. Errors while the session isn't loaded.
   */
  async listSessionModels(sessionId: string): Promise<Record<string, unknown>> {
    const reply = await this.request({ type: "list_session_models", session_id: sessionId }, 10_000);
    if (reply.type !== "session_models_list") {
      throw new Error(`Unexpected reply to list_session_models: ${String(reply.type)}`);
    }
    return reply;
  }

  /**
   * Loads a session's runtime the way opening it in the desktop app does. Resolves on `session_resumed`;
   * the history the app streams for the same request afterwards is ignored.
   */
  async resumeSession(sessionId: string): Promise<Record<string, unknown>> {
    return this.request({ type: "resume_session", session_id: sessionId }, 20_000, (m) => m.type === "session_resumed");
  }

  /** Whether the session is mid-turn, by its own turn events; undefined until one has been seen. */
  isSessionBusy(sessionId: string): boolean | undefined {
    return this.busySessions.get(sessionId);
  }

  /** True when a pushed model change is the app echoing a switch this bridge just sent. */
  private isEchoOfOwnSwitch(sessionId: string, model: string): boolean {
    const sent = this.lastSentModels.get(sessionId);
    return Boolean(sent && (sent.model === model || sent.wireModel === model) && Date.now() - sent.at < 15_000);
  }

  /**
   * Switches a session's model through the desktop app and waits for its verdict. Resolves with the
   * selection the app applied, or with `queued` when the session is mid-turn and the app will apply it
   * once the turn ends. Rejects with the app's reason when it refuses the change.
   * `providerId` is the catalog's provider for the model (null for a Copilot model). A custom provider's
   * model is sent as the desktop picker sends it, so the app moves the session onto that provider; that
   * move reloads the session. Even a same-provider change can require a cold start.
   * When the conversation is too large for the model, the app refuses with an offer to compact it first
   * (thrown as `ModelChangeNeedsCompaction`); `compactConversation` accepts that offer, as the desktop
   * picker does by sending the change again right before the next message.
   */
  async setSessionModel(
    sessionId: string,
    selection: { model: string; reasoningEffort?: string; contextTier?: string; autoTier?: string },
    options: { providerId?: string | null; timeoutMs?: number; compactConversation?: boolean } = {}
  ): Promise<{
    model: string;
    reasoningEffort?: string;
    contextTier?: string;
    autoTier?: string;
    queued: boolean;
    notice?: string;
  }> {
    const wire = desktopModelRef(selection.model, options.providerId);
    const payload: Record<string, unknown> = {
      type: "set_session_model",
      session_id: sessionId,
      model: wire.model,
    };
    if (wire.providerId) payload.provider_id = wire.providerId;
    if (selection.reasoningEffort) payload.reasoning_effort = selection.reasoningEffort;
    if (selection.contextTier) payload.context_tier = selection.contextTier;
    if (selection.autoTier) payload.auto_tier = selection.autoTier;
    if (options.compactConversation) payload.compact_conversation = true;
    const finalTypes = ["session_model_result", "session_model_queued", "session_model_change_rejected", "session_auto_tier_dropped"];
    this.lastSentModels.set(sessionId, { model: selection.model, wireModel: wire.model, at: Date.now() });
    const reply = await this.request(payload, options.timeoutMs ?? 15_000, (m) => finalTypes.includes(String(m.type)));
    const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    if (reply.type === "session_model_change_rejected") {
      const reason = text(reply.warning) ?? text(reply.message) ?? "The desktop app rejected the model change.";
      throw reply.compaction ? new ModelChangeNeedsCompaction(reason) : new Error(reason);
    }
    const replyModel = text(reply.model);
    const replyProvider = text(reply.provider_id) ?? (replyModel === wire.model ? wire.providerId : undefined);
    const applied = {
      model: replyModel ? catalogModelId(replyModel, replyProvider) : selection.model,
      reasoningEffort: text(reply.reasoning_effort) ?? text(reply.reasoningEffort),
      contextTier: text(reply.context_tier) ?? text(reply.contextTier),
      autoTier: text(reply.auto_tier) ?? text(reply.autoTier) ?? selection.autoTier,
      queued: reply.type === "session_model_queued",
      notice: undefined as string | undefined,
    };
    if (reply.type === "session_auto_tier_dropped") {
      const effective = text(reply.effective_auto_tier);
      applied.autoTier = effective;
      applied.notice = `The ${text(reply.requested_auto_tier) ?? "requested"} Auto level isn't available for this session; using ${effective ?? "the default"}.`;
    }
    if (applied.queued) {
      this.queuedSelections.set(sessionId, {
        model: applied.model,
        reasoningEffort: applied.reasoningEffort,
        contextTier: applied.contextTier ?? selection.contextTier,
        autoTier: applied.autoTier,
      });
    } else {
      this.queuedSelections.delete(sessionId);
      if (applied.model === "auto" && applied.autoTier) this.sessionAutoTiers.set(sessionId, applied.autoTier);
    }
    return applied;
  }

  /** A model change the app is holding until the session's current turn ends, if any. */
  getQueuedSelection(
    sessionId: string
  ): { model: string; reasoningEffort?: string; contextTier?: string; autoTier?: string } | undefined {
    return this.queuedSelections.get(sessionId);
  }

  /** Last Auto tier seen for a session (from model switches made here or reported by the app). */
  getSessionAutoTier(sessionId: string): string | undefined {
    return this.sessionAutoTiers.get(sessionId);
  }

  async abortSession(sessionId: string): Promise<void> {
    // abort_session is a write, not an acknowledgement. Wait for the same root idle
    // event that releases a queued model choice, not an intermediate tool turn ending.
    await this.waitForReply({ type: "abort_session", session_id: sessionId, request_id: crypto.randomUUID() }, (m) => {
      if (m.type !== "session_event" || m.session_id !== sessionId) return false;
      const event = m.event as Record<string, unknown> | undefined;
      return event?.type === "session.idle" && !event.agentId;
    });
  }

  saveInlineReviewComment(params: {
    workspaceId: string;
    filePath: string;
    lineStart: number;
    lineEnd: number;
    text: string;
  }): boolean {
    return this.sendRaw({
      type: "save_inline_review_comment",
      workspace_id: params.workspaceId,
      comment: {
        id: crypto.randomUUID(),
        workspace_id: params.workspaceId,
        file_path: params.filePath,
        range_start: params.lineStart,
        range_end: params.lineEnd,
        line_start: params.lineStart,
        line_end: params.lineEnd,
        text: params.text,
        created_at: new Date().toISOString(),
        status: "open",
        is_agent_comment: false,
      },
    });
  }

  /** Waits for a message `match` accepts, for replies that don't carry the request's id. */
  private waitForMessage(
    send: () => boolean,
    match: (msg: Record<string, unknown>) => boolean,
    timeoutMs: number,
    what: string
  ): Promise<Record<string, unknown>> {
    if (!this.connected) return Promise.reject(new Error("Desktop GitHub Copilot app WebSocket is not connected"));
    return new Promise((resolve, reject) => {
      const waiter = {
        match,
        resolve: (msg: Record<string, unknown>) => {
          clearTimeout(timer);
          this.messageWaiters.delete(waiter);
          resolve(msg);
        },
      };
      const timer = setTimeout(() => {
        this.messageWaiters.delete(waiter);
        reject(new Error(`Timed out waiting for Desktop response to ${what}`));
      }, timeoutMs);
      this.messageWaiters.add(waiter);
      if (!send()) {
        clearTimeout(timer);
        this.messageWaiters.delete(waiter);
        reject(new Error("Failed to send message over Desktop WebSocket"));
      }
    });
  }

  /** The slash commands the session's runtime offers (built-in commands and skills), as the app lists them. */
  async listSessionCommands(sessionId: string, timeoutMs = 35_000): Promise<SessionCommandInfo[]> {
    const method = "session.commands.list";
    const reply = await this.waitForMessage(
      () => this.sendRaw({ type: "list_session_commands", session_id: sessionId }),
      (m) =>
        (m.type === "session_extensibility_result" || m.type === "session_extensibility_error") &&
        m.session_id === sessionId &&
        m.method === method,
      timeoutMs,
      "list_session_commands"
    );
    if (reply.type === "session_extensibility_error") {
      throw new Error(typeof reply.message === "string" && reply.message ? reply.message : "The desktop app couldn't list the session's commands.");
    }
    const result = isRecord(reply.result) ? reply.result : {};
    // The app lists commands only for a session whose runtime is loaded.
    if (typeof result.appSkipped === "string") {
      if (result.appSkipped === "session_not_live") throw new SessionNotLive("The session isn't loaded in the desktop app.");
      throw new Error(`The desktop app didn't list the session's commands (${result.appSkipped}).`);
    }
    return (Array.isArray(result.commands) ? result.commands : []).flatMap((raw) => {
      if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name || /\s|^\//.test(raw.name)) return [];
      const input = isRecord(raw.input) ? raw.input : undefined;
      const choices = Array.isArray(input?.choices)
        ? input.choices.flatMap((c) =>
            isRecord(c) && typeof c.name === "string"
              ? [{ name: c.name, description: typeof c.description === "string" ? c.description : undefined }]
              : []
          )
        : [];
      return [{
        name: raw.name,
        kind: typeof raw.kind === "string" ? raw.kind : "builtin",
        description: typeof raw.description === "string" ? raw.description : "",
        hint: typeof input?.hint === "string" ? input.hint : undefined,
        required: input?.required === true || undefined,
        choices: choices.length ? choices : undefined,
        allowDuringAgentExecution: raw.allowDuringAgentExecution === true,
      }];
    });
  }

  /**
   * Runs a slash command in the session as the desktop composer does. The app answers at once: `completed`
   * (with what the command printed, e.g. /context), `queued` (e.g. /compact, which then runs and reports
   * through `session_command` events), or `continued_as_turn` (a skill, which runs as a turn). A command the
   * runtime doesn't know or can't run rejects with its reason.
   */
  async executeSessionCommand(
    sessionId: string,
    command: { name: string; args?: string; skill?: boolean; deliveryMode?: DeliveryMode },
    timeoutMs = 60_000
  ): Promise<{ outcome: string; output: string }> {
    const requestId = crypto.randomUUID();
    const args = (command.args || "").trim();
    const payload: Record<string, unknown> = {
      type: "execute_session_command",
      session_id: sessionId,
      request_id: requestId,
      command_name: command.name,
      args,
      delivery_mode: command.deliveryMode || "immediate",
    };
    if (command.skill) {
      payload.requested_skill_name = command.name;
      payload.display_text = args ? `/${command.name} ${args}` : `/${command.name}`;
    }
    this.commandOutputs.set(requestId, []);
    try {
      const reply = await this.request(payload, timeoutMs, (m) => m.type === "session_command_complete");
      const outcome = typeof reply.outcome === "string" ? reply.outcome : "completed";
      const output = (this.commandOutputs.get(requestId) ?? []).join("\n\n");
      if (outcome === "failed" || outcome === "canceled") {
        throw new Error(output || `/${command.name} ${outcome === "failed" ? "failed" : "was cancelled"}.`);
      }
      return { outcome, output };
    } finally {
      this.commandOutputs.delete(requestId);
    }
  }
}

/** The app answered for a session whose runtime isn't loaded; loading it (as opening it does) helps. */
export class SessionNotLive extends Error {}

/** A slash command a session offers, from the app's `session.commands.list`. */
export interface SessionCommandInfo {
  name: string;
  /** `builtin` (the runtime's own commands), `skill`, or `client`. */
  kind: string;
  description: string;
  /** What the argument is, e.g. "focus instructions". */
  hint?: string;
  required?: true;
  choices?: Array<{ name: string; description?: string }>;
  allowDuringAgentExecution: boolean;
}
