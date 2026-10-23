import path from "node:path";
import { bootAgent } from "./agent/boot";
import { registerRoutes, resolveSecret } from "./local/routes";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default function (RED: any): void {
  if (RED.settings.enebular?.role === "agent") {
    // Must run synchronously: Node-RED reads flows_cred.json right after plugins load.
    const userDir: string = RED.settings.userDir;
    const credentialsFile: string | undefined = RED.settings.credentialsFile || undefined;
    bootAgent({
      userDir,
      flowFile: path.resolve(userDir, RED.settings.flowFile || "flows.json"),
      ...(credentialsFile ? { credentialsFile } : {}),
      secret: resolveSecret(RED),
      env: process.env,
      print: console.log,
    });
  } else {
    registerRoutes(RED);
  }
  RED.plugins.registerPlugin("enebular", { type: "enebular" });
}
