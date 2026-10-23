import { describe, it, expect } from "vitest";
import { generateKeyPair, fingerprint, seal, open } from "../../src/crypto/sealed";

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
const dec = (s: string) => JSON.parse(Buffer.from(s, "base64").toString());

describe("sealed", () => {
  it("generateKeyPair + fingerprint", () => {
    const k = generateKeyPair();
    expect(Buffer.from(k.publicKey, "base64").length).toBe(44);
    expect(fingerprint(k.publicKey)).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint(k.publicKey)).toBe(fingerprint(k.publicKey));
    expect(fingerprint(generateKeyPair().publicKey)).not.toBe(fingerprint(k.publicKey));
  });
  it("seal/open roundtrip", () => {
    const k = generateKeyPair();
    const s = seal(k.publicKey, Buffer.from("secret data"), "aad1");
    expect(dec(s)).toMatchObject({ v: 1 });
    expect(Object.keys(dec(s)).sort()).toEqual(["ct", "epk", "iv", "tag", "v"]);
    expect(open(k.privateKey, s, "aad1").toString()).toBe("secret data");
    expect(seal(k.publicKey, Buffer.from("x"), "a")).not.toBe(seal(k.publicKey, Buffer.from("x"), "a"));
  });
  it("open fails with wrong aad", () => {
    const k = generateKeyPair();
    const s = seal(k.publicKey, Buffer.from("x"), "aad1");
    expect(() => open(k.privateKey, s, "aad2")).toThrow();
  });
  it("open fails with other private key", () => {
    const k = generateKeyPair();
    const s = seal(k.publicKey, Buffer.from("x"), "a");
    expect(() => open(generateKeyPair().privateKey, s, "a")).toThrow();
  });
  it("open rejects malformed, tampered and unsupported input", () => {
    const k = generateKeyPair();
    const s = seal(k.publicKey, Buffer.from("hello"), "a");
    const o = dec(s);
    expect(() => open(k.privateKey, "not base64 json", "a")).toThrow();
    expect(() => open(k.privateKey, enc({ ...o, v: 2 }), "a")).toThrow(/version/i);
    expect(() => open(k.privateKey, enc({ v: 1 }), "a")).toThrow();
    expect(() => open(k.privateKey, enc({ ...o, tag: "AAAA" }), "a")).toThrow();
    const ct = Buffer.from(o.ct, "base64"); ct[0] ^= 1;
    expect(() => open(k.privateKey, enc({ ...o, ct: ct.toString("base64") }), "a")).toThrow();
    expect(() => open(k.privateKey, enc({ ...o, epk: generateKeyPair().publicKey }), "a")).toThrow();
    expect(() => open(k.privateKey, enc({ ...o, iv: 5 }), "a")).toThrow();
  });
});
