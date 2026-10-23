import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore } from "../../src/store/files";
import { Session } from "../../src/local/session";

const mk = () => new Session(new LocalStore(mkdtempSync(join(tmpdir(), "enb-s-")), "sec"));

describe("Session", () => {
  it("changing the project clears the open flow; selecting the same project keeps it", () => {
    const s = mk();
    s.setProject("P1");
    s.setOpenFlow("F1", "Demo");
    s.setProject("P1");
    expect(s.config()).toMatchObject({ projectId: "P1", openFlowId: "F1", openFlowTitle: "Demo" });
    s.setProject("P2");
    expect(s.config().projectId).toBe("P2");
    expect(s.config().openFlowId).toBeUndefined();
    expect(s.config().openFlowTitle).toBeUndefined();
  });

  it("clearOpenFlow keeps the project", () => {
    const s = mk();
    s.setProject("P1");
    s.setOpenFlow("F1", "Demo");
    s.clearOpenFlow();
    expect(s.config()).toEqual({ projectId: "P1" });
  });
});
