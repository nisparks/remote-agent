import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Only invoked by the authenticated, explicitly opened Desktop viewer. */
export class DesktopPreview {
  private pending: Promise<Buffer> | null = null;
  private cached: { pid: number; at: number; image: Buffer } | null = null;

  async capture(pid: number, executable: string): Promise<Buffer> {
    if (process.platform !== "win32") throw new Error("Desktop window viewing is supported on Windows hosts only.");
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("The Copilot Desktop app is not connected.");
    if (!fs.existsSync(executable)) throw new Error("Build or install the updated Remote Agent Desktop helper first.");
    if (this.cached?.pid === pid && Date.now() - this.cached.at < 1500) return this.cached.image;
    if (this.pending) return this.pending;
    this.pending = this.readWindow(pid, executable);
    try { return await this.pending; } finally { this.pending = null; }
  }

  private async readWindow(pid: number, executable: string): Promise<Buffer> {
    const file = path.join(os.tmpdir(), `remote-agent-window-${crypto.randomUUID()}.jpg`);
    try {
      try {
        await run(executable, ["--capture-copilot", String(pid), file], { timeout: 8000, windowsHide: true, maxBuffer: 8192 });
      } catch (error) {
        const detail = fs.existsSync(file + ".error") ? await fs.promises.readFile(file + ".error", "utf8")
          : "Desktop capture failed or timed out. Open the Copilot window and retry.";
        throw new Error(detail, { cause: error });
      }
      const image = await fs.promises.readFile(file);
      this.cached = { pid, at: Date.now(), image };
      return image;
    } finally {
      await Promise.all([file, file + ".error"].map((name) => fs.promises.rm(name, { force: true })));
    }
  }
}
