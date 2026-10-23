import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
} from "node:crypto";

const INFO = "enebular-plugin/v1";

export function generateKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

export function fingerprint(publicKey: string): string {
  return createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex").slice(0, 16);
}

const pub = (b64: string) => createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
const priv = (b64: string) => createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" });

function deriveKey(shared: Buffer, epk: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, epk, INFO, 32));
}

export function seal(publicKey: string, plaintext: Buffer, aad: string): string {
  const eph = generateKeyPairSync("x25519");
  const epk = eph.publicKey.export({ type: "spki", format: "der" });
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: pub(publicKey) });
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deriveKey(shared, epk), iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  const body = {
    v: 1,
    epk: epk.toString("base64"),
    iv: iv.toString("base64"),
    ct: ct.toString("base64"),
    tag: c.getAuthTag().toString("base64"),
  };
  return Buffer.from(JSON.stringify(body)).toString("base64");
}

export function open(privateKey: string, sealed: string, aad: string): Buffer {
  let o: any;
  try {
    o = JSON.parse(Buffer.from(sealed, "base64").toString("utf8"));
  } catch {
    throw new Error("malformed sealed box");
  }
  if (!o || typeof o !== "object") throw new Error("malformed sealed box");
  if (o.v !== 1) throw new Error("unsupported sealed box version");
  for (const f of ["epk", "iv", "ct", "tag"]) {
    if (typeof o[f] !== "string") throw new Error(`malformed sealed box: ${f}`);
  }
  const epk = Buffer.from(o.epk, "base64");
  const iv = Buffer.from(o.iv, "base64");
  const tag = Buffer.from(o.tag, "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("malformed sealed box");
  const shared = diffieHellman({
    privateKey: priv(privateKey),
    publicKey: createPublicKey({ key: epk, format: "der", type: "spki" }),
  });
  const d = createDecipheriv("aes-256-gcm", deriveKey(shared, epk), iv);
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(Buffer.from(o.ct, "base64")), d.final()]);
}
