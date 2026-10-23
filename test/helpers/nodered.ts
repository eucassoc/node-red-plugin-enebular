import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

/** Starts a real Node-RED process in userDir. `extraSettingsJs` is appended verbatim inside the settings object literal. */
export async function startNodeRed(o: {
  userDir: string;
  settings?: Record<string, unknown>;
  extraSettingsJs?: string;
  env?: Record<string, string>;
}): Promise<{ port: number; stop: () => Promise<void>; log: () => string }> {
  const port = await freePort();
  const settingsFile = join(o.userDir, "settings.js");
  const body = JSON.stringify({ uiHost: "127.0.0.1", ...(o.settings ?? {}) }, null, 2).replace(/\n}$/, "");
  const extra = o.extraSettingsJs ? `,\n${o.extraSettingsJs}\n` : "\n";
  writeFileSync(settingsFile, `module.exports = ${body}${extra}};\n`);
  const bin = resolve(__dirname, "../../node_modules/.bin/node-red");
  const child = spawn(bin, ["-u", o.userDir, "-s", settingsFile, "-p", String(port)], {
    env: { ...process.env, ...(o.env ?? {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); rej(new Error("node-red start timeout\n" + log)); }, 60_000);
    const onData = (d: Buffer) => {
      log += d.toString();
      if (log.includes("Server now running at")) { clearTimeout(timer); res(); }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", (d) => { log += d.toString(); });
    child.once("exit", (c) => { clearTimeout(timer); rej(new Error(`node-red exited (${c})\n` + log)); });
  });
  return {
    port,
    log: () => log,
    stop: async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      const t = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(t);
    },
  };
}
