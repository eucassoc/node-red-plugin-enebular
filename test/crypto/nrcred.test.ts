import { describe, it, expect } from "vitest";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { encryptNr, decryptNr } from "../../src/crypto/nrcred";

const VECTOR = "000102030405060708090a0b0c0d0e0faywIedo5UNhTEJdFYCwBHYBgUa42BPad5cAhIuuBA7QlPA==";

describe("nrcred", () => {
  it("roundtrip", () => {
    const o = { a: { user: "u", password: "p" }, b: { token: "日本語" } };
    expect(decryptNr("s", encryptNr("s", o))).toEqual(o);
  });
  it("decrypts fixed vector made with Node-RED's algorithm", () => {
    expect(decryptNr("test-secret", VECTOR)).toEqual({ n1: { user: "u", password: "p" } });
  });
  it("encryptNr output is decryptable by Node-RED's algorithm reimplemented inline", () => {
    const o = { x: { k: "v" } };
    const s = encryptNr("sec", o);
    const key = createHash("sha256").update("sec").digest();
    const iv = Buffer.from(s.substring(0, 32), "hex");
    const d = createDecipheriv("aes-256-ctr", key, iv);
    const plain = d.update(s.substring(32), "base64", "utf8") + d.final("utf8");
    expect(JSON.parse(plain)).toEqual(o);
    // and the reverse: inline-encrypted decodes with decryptNr
    const iv2 = randomBytes(16);
    const c = createCipheriv("aes-256-ctr", key, iv2);
    const s2 = iv2.toString("hex") + c.update(JSON.stringify(o), "utf8", "base64") + c.final("base64");
    expect(decryptNr("sec", s2)).toEqual(o);
  });
  it("uses a fresh iv each time", () => {
    expect(encryptNr("s", {}).slice(0, 32)).not.toBe(encryptNr("s", {}).slice(0, 32));
  });
  it("throws on wrong secret or malformed input", () => {
    expect(() => decryptNr("wrong", VECTOR)).toThrow();
    expect(() => decryptNr("test-secret", "zz")).toThrow();
    expect(() => decryptNr("test-secret", "")).toThrow();
  });
});
