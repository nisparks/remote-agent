import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { CopilotSdkEngine, resolveCopilotCliPath } from "../src/sdk-engine.js";

describe("Copilot SDK engine", () => {
  it("finds the installed Copilot CLI from PATH", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-agent-cli-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const executable = path.join(dir, process.platform === "win32" ? "copilot.exe" : "copilot");
    fs.writeFileSync(executable, "");
    if (process.platform !== "win32") fs.chmodSync(executable, 0o755);

    const resolved = resolveCopilotCliPath({
      env: {
        PATH: dir,
        PATHEXT: process.platform === "win32" ? ".EXE;.CMD" : undefined,
      },
    });

    if (process.platform === "win32") {
      assert.equal(resolved?.toLowerCase(), path.normalize(executable).toLowerCase());
    } else {
      assert.equal(resolved, path.normalize(executable));
    }
  });

  it("starts the SDK against the discovered CLI instead of its optional platform package", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-agent-sdk-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sdkPath = path.join(dir, "fake-sdk.mjs");
    fs.writeFileSync(
      sdkPath,
      `
export const calls = [];
export const RuntimeConnection = {
  forStdio(options) {
    calls.push({ type: "connection", options });
    return { kind: "stdio", path: options.path };
  },
};
export class CopilotClient {
  constructor(options) {
    calls.push({ type: "construct", options });
  }
  async start() {
    calls.push({ type: "start" });
  }
  async resumeSession(sessionId, options) {
    calls.push({ type: "resume", sessionId, options });
    return {
      on() {},
      async send(message) {
        calls.push({ type: "send", message });
        return "message-1";
      },
    };
  }
  async stop() {
    calls.push({ type: "stop" });
  }
}
`
    );

    const engine = new CopilotSdkEngine({
      sdkPaths: [sdkPath],
      cliPath: process.execPath,
      env: { ...process.env, COPILOT_CLI_PATH: process.execPath },
    });
    const status = await engine.initialize();
    const result = await engine.resumeAndSend({ sessionId: "session-1", prompt: "hello" });
    await engine.stop();

    const fakeSdk = (await import(pathToFileURL(sdkPath).href)) as {
      calls: Array<{ type: string; options?: Record<string, unknown> }>;
    };
    const connectionCall = fakeSdk.calls.find((call) => call.type === "connection");
    const constructCall = fakeSdk.calls.find((call) => call.type === "construct");

    assert.equal(status.available, true);
    assert.equal(status.cliPath, path.normalize(process.execPath));
    assert.deepEqual(connectionCall?.options, { path: path.normalize(process.execPath) });
    assert.equal(
      (constructCall?.options?.connection as { path?: string } | undefined)?.path,
      path.normalize(process.execPath)
    );
    assert.equal(result.messageId, "message-1");
    assert.ok(fakeSdk.calls.some((call) => call.type === "start"));
    assert.ok(fakeSdk.calls.some((call) => call.type === "send"));
    assert.ok(fakeSdk.calls.some((call) => call.type === "stop"));
  });

  it("changes session models through the SDK fallback and disconnects cleanly", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-agent-sdk-model-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sdkPath = path.join(dir, "fake-sdk.mjs");
    fs.writeFileSync(
      sdkPath,
      `
export const calls = [];
export class CopilotClient {
  async start() { calls.push({ type: "start" }); }
  async resumeSession(sessionId) {
    calls.push({ type: "resume", sessionId });
    return {
      async setModel(model, options) { calls.push({ type: "setModel", model, options }); },
      async setAutoTier(autoTier) { calls.push({ type: "setAutoTier", autoTier }); },
      rpc: { model: { async getCurrent() {
        calls.push({ type: "getCurrent" });
        return { modelId: "auto", autoTier: "hydrafusion-max" };
      } } },
      async disconnect() { calls.push({ type: "disconnect" }); },
    };
  }
  async stop() { calls.push({ type: "stop" }); }
}
`
    );

    const engine = new CopilotSdkEngine({
      sdkPaths: [sdkPath],
      cliPath: process.execPath,
      env: { ...process.env, COPILOT_CLI_PATH: process.execPath },
    });
    await engine.initialize();
    const result = await engine.setSessionModel({
      sessionId: "session-model",
      selection: { model: "auto", autoTier: "balance" },
    });
    await engine.stop();

    const fakeSdk = (await import(pathToFileURL(sdkPath).href)) as {
      calls: Array<{ type: string; model?: string; autoTier?: string }>;
    };
    assert.equal(result.method, "copilot-sdk");
    assert.equal(result.model, "auto");
    assert.equal(result.autoTier, "hydrafusion-max");
    assert.ok(fakeSdk.calls.some((call) => call.type === "setModel" && call.model === "auto"));
    assert.ok(fakeSdk.calls.some((call) => call.type === "setAutoTier" && call.autoTier === "balance"));
    assert.ok(fakeSdk.calls.some((call) => call.type === "disconnect"));
  });
});
