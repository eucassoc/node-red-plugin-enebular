import { describe, it, expect } from "vitest";
import { stripCredentials, sameFlow } from "../../src/flow/sanitize";

describe("stripCredentials", () => {
  it("keeps order and numeric ids", () => {
    const input = [{ id: "1234", type: "tab" }, { id: "a", type: "mqtt-broker", credentials: { password: "x" } }];
    const out = stripCredentials(input);
    expect(out.map((n) => n.id)).toEqual(["1234", "a"]);
    expect(out.every((n) => !("credentials" in n))).toBe(true);
    expect("credentials" in input[1]).toBe(true);
  });
});
describe("sameFlow", () => {
  it("ignores credentials and order, compares deeply", () => {
    const a = [{ id: "1", type: "t", x: { y: [1] } }, { id: "2", type: "u", credentials: { p: "1" } }];
    const b = [{ id: "2", type: "u" }, { id: "1", type: "t", x: { y: [1] } }];
    expect(sameFlow(a, b)).toBe(true);
    expect(sameFlow(a, [{ id: "2", type: "u" }, { id: "1", type: "t", x: { y: [2] } }])).toBe(false);
    expect(sameFlow(a, [b[0]])).toBe(false);
  });
});
