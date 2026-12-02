import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);

const DEFAULT_SDK_PATHS = [
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "Programs",
    "GitHub Copilot",
    "copilot-sdk",
    "index.js"
  ),
];

export interface CopilotSdkEngineOptions {
  sdkPaths?: readonly string[];
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
}

export interface ResolveCopilotCliOptions {
  explicitPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
}

export interface SdkStatus {
  available: boolean;
  sdkPath: string | null;
  cliPath: string | null;
  cliVersion: string | null;
}

export interface SdkModelSelection {
  model: string;
  reasoningEffort?: string;
  contextTier?: string;
  autoTier?: string;
}

function getEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const match = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
  return match ? env[match] : undefined;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Desktop extracts its companion runtime separately from both the SDK and the user's PATH CLI.
function desktopRuntimePath(sdkPath: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const localAppData = getEnvValue(env, "LOCALAPPDATA");
  if (platform !== "win32" || !localAppData) return null;
  const versionFile = path.join(path.dirname(sdkPath), "cliVersion.d.ts");
  if (!fs.existsSync(versionFile)) return null;
  const version = /^export declare const COPILOT_CLI_VERSION = "(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)";/m
    .exec(fs.readFileSync(versionFile, "utf8"))?.[1];
  if (!version) return null;
  const runtime = path.join(localAppData, "copilot-sdk", "cli", version, "copilot-runtime.exe");
  return isExecutableFile(runtime, platform) ? runtime : null;
}

export function resolveCopilotCliPath(options: ResolveCopilotCliOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const separators = platform === "win32" ? /[\\/]/ : /\//;
  const extensions =
    platform === "win32"
      ? (getEnvValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
          .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`))
      : [""];

  const candidatesFor = (value: string): string[] => {
    const cleaned = stripMatchingQuotes(value);
    if (!cleaned) return [];
    const pathCandidates =
      pathApi.isAbsolute(cleaned) || separators.test(cleaned)
        ? [pathApi.resolve(cwd, cleaned)]
        : (getEnvValue(env, "PATH") || "")
            .split(pathDelimiter)
            .filter(Boolean)
            .map((entry) => pathApi.join(stripMatchingQuotes(entry), cleaned));
    const hasExtension = Boolean(pathApi.extname(cleaned));
    if (hasExtension || platform !== "win32") return pathCandidates;
    return pathCandidates.flatMap((candidate) => extensions.map((extension) => `${candidate}${extension}`));
  };

  const configured = options.explicitPath || getEnvValue(env, "COPILOT_CLI_PATH");
  if (configured) {
    for (const candidate of candidatesFor(configured)) {
      if (isExecutableFile(candidate, platform)) return pathApi.normalize(candidate);
    }
  }

  for (const candidate of candidatesFor("copilot")) {
    if (isExecutableFile(candidate, platform)) return pathApi.normalize(candidate);
  }

  if (platform === "win32") {
    const localAppData = getEnvValue(env, "LOCALAPPDATA");
    if (localAppData) {
      const knownCandidate = path.win32.join(
        stripMatchingQuotes(localAppData),
        "Microsoft",
        "WinGet",
        "Links",
        "copilot.exe"
      );
      if (isExecutableFile(knownCandidate, platform)) return path.win32.normalize(knownCandidate);
    }
  }

  return null;
}

export class CopilotSdkEngine {
  private readonly sdkPaths: readonly string[];
  private readonly configuredCliPath: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly cwd: string;
  private sdkModule: Record<string, unknown> | null = null;
  private sdkPath: string | null = null;
  private cliPath: string | null = null;
  private cliVersion: string | null = null;
  private clientInstance: any = null;

  constructor(options: CopilotSdkEngineOptions = {}) {
    this.sdkPaths = options.sdkPaths ?? DEFAULT_SDK_PATHS;
    this.configuredCliPath = options.cliPath;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.cwd = options.cwd ?? process.cwd();
  }

  async initialize(): Promise<SdkStatus> {
    this.cliPath = resolveCopilotCliPath({
      explicitPath: this.configuredCliPath,
      env: this.env,
      platform: this.platform,
      cwd: this.cwd,
    });

    for (const candidate of this.sdkPaths) {
      if (fs.existsSync(candidate)) {
        try {
          const mod = (await import(pathToFileURL(candidate).href)) as Record<string, unknown>;
          if (mod && typeof mod.CopilotClient === "function") {
            this.sdkModule = mod;
            this.sdkPath = candidate;
            break;
          }
        } catch {
          // Try next
        }
      }
    }

    try {
      const { stdout } = await execFileAsync(this.cliPath ?? "copilot", ["--version"], { timeout: 5000 });
      const firstLine = stdout.trim().split(/\r?\n/)[0] || "";
      this.cliVersion = firstLine.replace(/^GitHub Copilot CLI\s*/i, "").replace(/\.$/, "") || firstLine;
    } catch {
      this.cliVersion = null;
    }

    return {
      available: Boolean(this.sdkModule),
      sdkPath: this.sdkPath,
      cliPath: this.cliPath,
      cliVersion: this.cliVersion,
    };
  }

  getStatus(): SdkStatus {
    return {
      available: Boolean(this.sdkModule),
      sdkPath: this.sdkPath,
      cliPath: this.cliPath,
      cliVersion: this.cliVersion,
    };
  }

  private loadMcpConfig(): Record<string, unknown> | undefined {
    try {
      const mcpConfigPath = path.join(os.homedir(), ".copilot", "mcp-config.json");
      if (fs.existsSync(mcpConfigPath)) {
        const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
        return parsed.mcpServers || undefined;
      }
    } catch {
      // Ignore
    }
    return undefined;
  }

  private normalizeModelSnapshot(
    snapshot: Record<string, unknown> | null | undefined,
    fallback: SdkModelSelection
  ): SdkModelSelection {
    const model =
      (typeof snapshot?.modelId === "string" && snapshot.modelId) ||
      (typeof snapshot?.model === "string" && snapshot.model) ||
      fallback.model;
    const inference =
      snapshot && typeof snapshot.inference === "object"
        ? (snapshot.inference as Record<string, unknown>)
        : null;
    const contextTier =
      (typeof snapshot?.contextTier === "string" && snapshot.contextTier) ||
      (typeof inference?.contextTier === "string" && inference.contextTier) ||
      fallback.contextTier;
    const reasoningEffort =
      (typeof snapshot?.reasoningEffort === "string" && snapshot.reasoningEffort) ||
      (typeof inference?.reasoningEffort === "string" && inference.reasoningEffort) ||
      fallback.reasoningEffort;
    const autoTier =
      (typeof snapshot?.autoTier === "string" && snapshot.autoTier) ||
      (typeof snapshot?.autoTierIdCompat === "string" && snapshot.autoTierIdCompat) ||
      fallback.autoTier;

    if (model === "auto") {
      return { model, autoTier };
    }
    return {
      model,
      reasoningEffort,
      contextTier: contextTier || "default",
    };
  }

  private async resumeSession(params: {
    sessionId: string;
    cwd?: string;
    onEvent?: (event: Record<string, unknown>) => void;
  }): Promise<any> {
    const client = await this.ensureClient();
    const approveAll = this.sdkModule?.approveAll as unknown;
    const mcpServers = this.loadMcpConfig();
    const session = await client.resumeSession(params.sessionId, {
      workingDirectory: params.cwd,
      mcpServers,
      onPermissionRequest: typeof approveAll === "function" ? approveAll : undefined,
    });
    if (params.onEvent && typeof session.on === "function") {
      session.on((ev: Record<string, unknown>) => params.onEvent!(ev));
    }
    return session;
  }

  private async ensureClient(): Promise<any> {
    if (!this.sdkModule) {
      await this.initialize();
    }
    if (!this.sdkModule || typeof this.sdkModule.CopilotClient !== "function") {
      throw new Error("@github/copilot-sdk is not available on this host");
    }
    if (!this.clientInstance) {
      const CopilotClientCtor = this.sdkModule.CopilotClient as new (
        opts?: Record<string, unknown>
      ) => any;
      let clientOptions: Record<string, unknown> | undefined;
      const factories = this.sdkModule.RuntimeConnection as {
        forSpawnedStdio?: (opts?: { path: string }) => unknown;
        forStdio?: (opts: { path: string }) => unknown;
      } | undefined;
      if (typeof factories?.forSpawnedStdio === "function") {
        const override = this.configuredCliPath || getEnvValue(this.env, "COPILOT_CLI_PATH");
        const paired = !override && this.sdkPath ? desktopRuntimePath(this.sdkPath, this.env, this.platform) : null;
        const executable = paired ?? this.cliPath;
        clientOptions = { mode: "coding-agent", runtime: factories.forSpawnedStdio(executable ? { path: executable } : undefined) };
      } else if (this.cliPath && typeof factories?.forStdio === "function") {
        clientOptions = { connection: factories.forStdio({ path: this.cliPath }) };
      } else if (this.cliPath) {
        throw new Error("The installed Copilot SDK does not expose a supported stdio connection factory. Update GitHub Copilot Desktop and the Remote Agent.");
      }

      const client = clientOptions ? new CopilotClientCtor(clientOptions) : new CopilotClientCtor();
      try {
        await client.start();
      } catch (err) {
        if (typeof client.stop === "function") {
          try {
            await client.stop();
          } catch {
            // Preserve the startup error.
          }
        }
        throw err;
      }
      this.clientInstance = client;
    }
    return this.clientInstance;
  }

  async resumeAndSend(params: {
    sessionId: string;
    prompt: string;
    cwd?: string;
    attachmentPaths?: string[];
    onEvent?: (event: Record<string, unknown>) => void;
  }): Promise<{ messageId?: string; method: "copilot-sdk" }> {
    const session = await this.resumeSession(params);

    const attachments = (params.attachmentPaths || []).map((p) => ({
      type: "file",
      path: p,
      displayName: path.basename(p) || "attachment",
    }));

    const messageId = await session.send({
      prompt: params.prompt,
      attachments: attachments.length > 0 ? attachments : undefined,
    });

    return { messageId, method: "copilot-sdk" };
  }

  async setSessionModel(params: {
    sessionId: string;
    selection: SdkModelSelection;
    cwd?: string;
    onEvent?: (event: Record<string, unknown>) => void;
  }): Promise<SdkModelSelection & { method: "copilot-sdk" }> {
    const session = await this.resumeSession(params);
    try {
      if (params.selection.model === "auto") {
        if (typeof session.setModel === "function") {
          await session.setModel("auto");
        } else {
          await session.rpc?.model?.switchTo?.({ modelId: "auto" });
        }
        if (params.selection.autoTier) {
          if (typeof session.setAutoTier === "function") {
            await session.setAutoTier(params.selection.autoTier);
          } else {
            await session.rpc?.model?.switchAutoTier?.({ autoTier: params.selection.autoTier });
          }
        }
      } else {
        const options: Record<string, string> = {};
        if (params.selection.reasoningEffort) options.reasoningEffort = params.selection.reasoningEffort;
        if (params.selection.contextTier) options.contextTier = params.selection.contextTier;
        if (typeof session.setModel === "function") {
          await session.setModel(
            params.selection.model,
            Object.keys(options).length > 0 ? options : undefined
          );
        } else {
          await session.rpc?.model?.switchTo?.({ modelId: params.selection.model, ...options });
        }
      }

      let snapshot: Record<string, unknown> | null = null;
      try {
        snapshot = ((await session.rpc?.model?.getCurrent?.()) ?? null) as Record<string, unknown> | null;
      } catch {
        // Use the requested values when the snapshot can't be read.
      }
      const selection = this.normalizeModelSnapshot(snapshot, params.selection);
      return { ...selection, method: "copilot-sdk" };
    } finally {
      if (typeof session.disconnect === "function") {
        try {
          await session.disconnect();
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  async stop(): Promise<void> {
    if (this.clientInstance && typeof this.clientInstance.stop === "function") {
      try {
        await this.clientInstance.stop();
      } catch {
        // Ignore
      }
      this.clientInstance = null;
    }
  }
}
