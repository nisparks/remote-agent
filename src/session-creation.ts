import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopAppBridge, type DesktopProject } from "./desktop-bridge.js";
import { logEvent } from "./logger.js";
import type { PermissionMode } from "./types.js";

/** Assisted depends on per-session policy that isn't known before the session exists. */
type CreationPermissionMode = Extract<PermissionMode, "manual" | "allow-all">;

type CreationTarget =
  | { kind: "chat"; name: string }
  | { kind: "project"; source: "existing"; name: string; projectId: string }
  | { kind: "project"; source: "blank"; name: string }
  | { kind: "project"; source: "folder"; name: string; path: string }
  | { kind: "project"; source: "clone"; name: string; url: string; accountId?: string };

type CreationInput = CreationTarget & { permissionMode: CreationPermissionMode };

export interface CreationOperation {
  id: string;
  input: CreationInput;
  status: "running" | "complete" | "failed" | "interrupted";
  message: string;
  createdAt: string;
  projectId?: string;
  workspaceId?: string;
  sessionRequestId?: string;
  sessionId?: string;
  path?: string;
  /** Tool-permission mode the desktop confirmed for the new session. */
  permissionMode?: PermissionMode;
  /** Set when the session exists but something about it needs the user's attention. */
  warning?: string;
  error?: string;
}

export class CreationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function text(value: unknown, label: string, max = 240): string {
  if (typeof value !== "string" || value.length > max || /[\x00-\x1f]/.test(value)) {
    throw new CreationError(`${label} must be text of at most ${max} characters.`);
  }
  return value.trim();
}

function required(value: unknown, label: string, max?: number): string {
  const result = text(value, label, max);
  if (!result) throw new CreationError(`${label} is required.`);
  return result;
}

function parseInput(body: Record<string, unknown>): CreationInput {
  if (body.permissionMode !== "manual" && body.permissionMode !== "allow-all") {
    throw new CreationError("Choose the new session's tool permissions.");
  }
  return { ...parseTarget(body), permissionMode: body.permissionMode };
}

function parseTarget(body: Record<string, unknown>): CreationTarget {
  const name = text(body.name ?? "", "Name", 100);
  if (body.kind === "chat") return { kind: "chat", name: name || "New chat" };
  if (body.kind !== "project") throw new CreationError("Choose chat or project.");
  if (body.source === "existing") {
    return { kind: "project", source: "existing", name, projectId: required(body.projectId, "Project") };
  }
  if (body.source === "blank") {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name) || /[.]$/.test(name) ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) {
      throw new CreationError("Use a project name of 1-80 letters, numbers, dots, hyphens or underscores (not a reserved folder name).");
    }
    return { kind: "project", source: "blank", name };
  }
  if (body.source === "folder") {
    const folder = required(body.path, "Desktop folder path", 2048);
    if (!path.isAbsolute(folder)) throw new CreationError("Enter an absolute path on the selected desktop.");
    return { kind: "project", source: "folder", name, path: path.resolve(folder) };
  }
  if (body.source === "clone") {
    let url = required(body.url, "Repository", 2048);
    if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}.git`;
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new CreationError("Enter owner/repo or an HTTPS repository URL."); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash ||
        parsed.pathname.split("/").filter(Boolean).length < 2) {
      throw new CreationError("Use an HTTPS repository URL without credentials, query strings or fragments.");
    }
    const accountId = body.accountId ? required(body.accountId, "GitHub account") : undefined;
    return { kind: "project", source: "clone", name, url: parsed.href, ...(accountId ? { accountId } : {}) };
  }
  throw new CreationError("Choose an existing project, blank project, repository clone or desktop folder.");
}

/** Durable receipts make a retried mobile POST safe, even after the host restarts. */
export class SessionCreationService {
  private running = new Set<string>();

  constructor(
    private bridge: DesktopAppBridge,
    private onCreated: () => void,
    private directory = path.join(os.homedir(), ".copilot", "remote-agent-cache", "creation")
  ) {}

  private file(id: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new CreationError("A valid creation request ID is required.");
    }
    return path.join(this.directory, `${id.toLowerCase()}.json`);
  }

  private save(operation: CreationOperation): void {
    fs.mkdirSync(this.directory, { recursive: true });
    const file = this.file(operation.id);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(operation), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  get(id: string): CreationOperation | null {
    const file = this.file(id);
    if (!fs.existsSync(file)) return null;
    const operation = JSON.parse(fs.readFileSync(file, "utf8")) as CreationOperation;
    if (operation.status === "running" && !this.running.has(operation.id)) {
      operation.status = "interrupted";
      operation.error = "The host restarted during creation. Check the session list and any project path below before creating another session.";
      operation.message = operation.error;
      this.save(operation);
    }
    return operation;
  }

  start(body: unknown): CreationOperation {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new CreationError("A creation request is required.");
    const request = body as Record<string, unknown>;
    const id = required(request.requestId, "Request ID").toLowerCase();
    this.file(id);
    const input = parseInput(request);
    const existing = this.get(id);
    if (existing) {
      if (JSON.stringify(existing.input) !== JSON.stringify(input)) {
        throw new CreationError("This request ID already belongs to a different creation. Reopen New to start another.", 409);
      }
      return existing;
    }
    if (!this.bridge.isConnected()) throw new CreationError("Open GitHub Copilot on the selected desktop before creating a session.", 503);
    if (this.running.size >= 3) throw new CreationError("Three creations are already in progress. Wait for one to finish.", 429);
    const operation: CreationOperation = {
      id, input, status: "running", message: "Preparing on the desktop...", createdAt: new Date().toISOString(),
    };
    this.save(operation);
    this.running.add(id);
    void this.run(operation).finally(() => this.running.delete(id));
    return operation;
  }

  private async run(op: CreationOperation): Promise<void> {
    const update = (message: string) => { op.message = message; this.save(op); };
    try {
      const input = op.input;
      let project: DesktopProject | undefined;
      if (input.kind === "project") {
        if (input.source === "existing") {
          project = (await this.bridge.listProjects()).find((p) => p.id === input.projectId);
          if (!project) throw new Error("This project is no longer available on the selected desktop.");
        } else if (input.source === "blank") {
          const storage = await this.bridge.getStorageLocation();
          op.path = path.join(storage, input.name);
          update("Creating a local Git project...");
          // Non-recursive creation deliberately refuses existing folders; never initialize over user data.
          fs.mkdirSync(op.path);
          project = await this.bridge.registerProject({ type: "init_repository_from_path", path: op.path });
        } else if (input.source === "folder") {
          if (!fs.statSync(input.path).isDirectory()) throw new Error("The desktop path is not a folder.");
          op.path = input.path;
          update("Opening the desktop folder...");
          project = await this.bridge.registerProject({ type: "create_repository_from_folder", path: input.path });
        } else {
          update("Cloning the repository on the desktop. This may take a few minutes...");
          project = await this.bridge.registerProject({
            type: "create_repository_from_clone", url: input.url, github_account_id: input.accountId,
          });
        }
        op.projectId = project.id;
        op.path = project.mainRepoPath;
        op.workspaceId = crypto.randomUUID();
        update(project.containerKind === "folder" ? "Creating a folder session..." : "Preparing an isolated worktree...");
      }
      const name = input.name || project?.name || "New chat";
      const workspace = project ? await this.bridge.createWorkspace(project, op.workspaceId!, name) : undefined;
      if (workspace) op.path = workspace.displayPath;
      op.sessionRequestId = crypto.randomUUID();
      update("Starting the Copilot session...");
      op.sessionId = await this.bridge.createSession({
        requestId: op.sessionRequestId, workspace, name, permissionMode: input.permissionMode,
      });
      update("Confirming tool permissions...");
      const notices: string[] = [];
      try {
        op.permissionMode = (await this.bridge.ensureSessionPermissionMode(op.sessionId, input.permissionMode)).effective;
      } catch (error) {
        const detail = String(error instanceof Error ? error.message : error);
        op.warning = `Tool permissions were not confirmed (${detail}). Check them in the session before using Autopilot.`;
        notices.push(op.warning);
        logEvent("warn", "new session permission mode not confirmed", {
          requestId: op.id, sessionId: op.sessionId, permissionMode: input.permissionMode, error: detail,
        });
      }
      update("Naming the new session...");
      try {
        await this.bridge.renameSession(op.sessionId, name);
      } catch (error) {
        const notice = `Session created, but its name could not be applied: ${String(error instanceof Error ? error.message : error)}`;
        notices.push(notice);
        logEvent("warn", "new session rename failed", { requestId: op.id, sessionId: op.sessionId, error: notice });
      }
      op.status = "complete";
      update(["Ready. Choose your model and send the first message.", ...notices].join(" "));
      this.onCreated();
    } catch (error) {
      op.status = "failed";
      op.error = error instanceof Error ? error.message : String(error);
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") op.error = "That project folder already exists. Choose another name or open it as an existing folder.";
      logEvent("warn", "session creation failed", { requestId: op.id, error: op.error });
      try { update(op.error); } catch (saveError) {
        logEvent("error", "could not save session creation result", { requestId: op.id, error: String(saveError) });
      }
      this.onCreated();
    }
  }
}
