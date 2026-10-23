import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const ALGO = "aes-256-ctr";
const key = (secret: string) => createHash("sha256").update(secret).digest();

/** Same format as Node-RED's flows_cred.json "$" value. */
export function encryptNr(secret: string, obj: object): string {
  const iv = randomBytes(16);
  const c = createCipheriv(ALGO, key(secret), iv);
  return iv.toString("hex") + c.update(JSON.stringify(obj), "utf8", "base64") + c.final("base64");
}

export function decryptNr(secret: string, s: string): object {
  if (typeof s !== "string" || !/^[0-9a-f]{32}/i.test(s)) throw new Error("invalid credential string");
  const iv = Buffer.from(s.substring(0, 32), "hex");
  const d = createDecipheriv(ALGO, key(secret), iv);
  const plain = d.update(s.substring(32), "base64", "utf8") + d.final("utf8");
  const v = JSON.parse(plain);
  if (v === null || typeof v !== "object") throw new Error("invalid credential payload");
  return v;
}
