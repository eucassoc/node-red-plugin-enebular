import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, readdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { decryptNr, encryptNr } from "../crypto/nrcred";

/** Reads/writes JSON under <userDir>/.enebular/ (dirs 0700, files 0600, atomic writes). */
export class LocalStore {
  readonly root: string;
  constructor(userDir: string, private readonly secret: string | false) {
    this.root = join(userDir, ".enebular");
  }

  get plaintext(): boolean {
    return this.secret === false;
  }

  private path(rel: string): string {
    const p = resolve(this.root, rel);
    if (!p.startsWith(resolve(this.root) + sep)) throw new Error(`path escapes store: ${rel}`);
    return p;
  }

  private mkdirs(dir: string): void {
    const root = resolve(this.root);
    const parts = resolve(dir).slice(root.length).split(sep).filter(Boolean);
    let cur = root;
    for (const part of ["", ...parts]) {
      cur = part ? join(cur, part) : cur;
      if (!existsSync(cur)) mkdirSync(cur, { mode: 0o700 });
      chmodSync(cur, 0o700);
    }
  }

  readJson<T>(rel: string): T | undefined {
    const p = this.path(rel);
    if (!existsSync(p)) return undefined;
    let parsed: any;
    try {
      parsed = JSON.parse(readFileSync(p, "utf8"));
    } catch {
      throw new Error(`cannot read ${rel}: file is not valid JSON`);
    }
    const encrypted = parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      Object.keys(parsed).length === 1 && "$" in parsed;
    if (this.secret === false) {
      if (encrypted) throw new Error(`cannot read ${rel}: file is encrypted but no credentialSecret is set`);
      return parsed as T;
    }
    if (!encrypted || typeof parsed.$ !== "string") {
      throw new Error(`cannot read ${rel}: missing encrypted payload`);
    }
    try {
      return decryptNr(this.secret, parsed.$) as T;
    } catch {
      throw new Error(`cannot read ${rel}: decryption failed (wrong credentialSecret or corrupt file)`);
    }
  }

  writeJson(rel: string, v: unknown): void {
    const p = this.path(rel);
    this.mkdirs(dirname(p));
    const body = this.secret === false ? v : { $: encryptNr(this.secret, v as object) };
    const tmp = `${p}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(body, null, 2), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, p);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    chmodSync(p, 0o600);
  }

  /** Removes a file (nothing if it is missing). */
  remove(rel: string): void {
    const p = this.path(rel);
    if (existsSync(p)) unlinkSync(p);
  }

  /** Names of entries in a directory (empty if missing). */
  list(rel: string): string[] {
    const p = this.path(rel);
    return existsSync(p) ? readdirSync(p) : [];
  }
}
