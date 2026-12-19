import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { NativeMethod } from "./codex-store.js";
import type { Store } from "./store.js";
import { AppError } from "./validation.js";

export type NativeAuthCheckpoint = { native?: Buffer; codex?: Buffer; apiKey?: Buffer };

export function nativeMethod(bytes: Buffer): NativeMethod | undefined {
  try {
    const value = JSON.parse(bytes.toString());
    if (value.auth_mode === "apikey" || value.auth_mode === "apiKey" || value.OPENAI_API_KEY) return "apiKey";
    if (value.auth_mode === "chatgpt" || value.tokens) return "codex";
  } catch { throw new AppError(503, "The native Codex credential file could not be read."); }
}

/** Only Codex's active auth.json is a file. Snapshot its opaque bytes after the child stops. */
export class CodexAuthState {
  private readonly nativePath: string;
  constructor(private readonly store: Store, homeDir: string) {
    this.nativePath = join(homeDir, "auth.json");
  }

  native() {
    const info = lstatSync(this.nativePath, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile() || info.nlink !== 1) throw new AppError(503, "The native Codex credential file is unsafe.");
    return readFileSync(this.nativePath);
  }

  private install(bytes: Buffer) {
    if (this.native()?.equals(bytes)) return;
    const temporary = `${this.nativePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.nativePath);
    } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }

  initialize(siwcConfigured: boolean) {
    const method = this.snapshot();
    const codex = this.store.codex;
    // Existing SIWC stays selected. Cached native ChatGPT never activates implicitly.
    if (!codex.selected) codex.select(!siwcConfigured && method === "apiKey" ? "apiKey" : "siwc");
    const selected = this.selected;
    if (selected === "siwc") this.clearNativeFile();
    else if (codex.configured(selected)) this.restore(selected);
  }

  get selected() {
    const method = this.store.codex.selected;
    if (!method) throw new AppError(503, "Codex authentication has not been initialized.");
    return method;
  }

  snapshot() {
    const bytes = this.native();
    if (!bytes) return;
    const method = nativeMethod(bytes);
    if (method && !this.store.codex.credential(method)?.equals(bytes)) this.store.codex.saveCredential(method, bytes);
    return method;
  }

  restore(method: NativeMethod) {
    const bytes = this.store.codex.credential(method);
    if (!bytes) throw new AppError(400, "Sign in to this Codex connection before using it.");
    this.install(bytes);
  }

  clearNativeFile() { if (existsSync(this.nativePath)) unlinkSync(this.nativePath); }

  checkpoint(): NativeAuthCheckpoint {
    return { native: this.native(), codex: this.store.codex.credential("codex"), apiKey: this.store.codex.credential("apiKey") };
  }

  restoreCheckpoint(checkpoint: NativeAuthCheckpoint) {
    if (checkpoint.native) this.install(checkpoint.native);
    else this.clearNativeFile();
    this.store.transaction(() => {
      for (const method of ["codex", "apiKey"] as const) this.store.codex.saveCredential(method, checkpoint[method]);
    });
  }
}
