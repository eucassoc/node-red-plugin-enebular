import { describe, it, expect } from "vitest";
import { SerialQueue } from "../../src/ops/queue";

describe("SerialQueue", () => {
  it("serializes", async () => {
    const q = new SerialQueue();
    const log: string[] = [];
    const job = (n: string, ms: number) => async () => { log.push(`s${n}`); await new Promise((r) => setTimeout(r, ms)); log.push(`e${n}`); return n; };
    const res = await Promise.all([q.run(job("1", 20)), q.run(job("2", 1))]);
    expect(res).toEqual(["1", "2"]);
    expect(log).toEqual(["s1", "e1", "s2", "e2"]);
  });
  it("continues after a failure", async () => {
    const q = new SerialQueue();
    await expect(q.run(async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(q.run(async () => 5)).resolves.toBe(5);
  });
});
