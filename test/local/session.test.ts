import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore } from "../../src/store/files";
import { Session } from "../../src/local/session";

const mk = () => new Session(new LocalStore(mkdtempSync(join(tmpdir(), "enb-s-")), "sec"));

describe("Session", () => {
  it("changing the project keeps the open flow in its own project", () => {
    const s = mk();
    s.setProject("P1");
    s.setOpenFlow("F1", "Demo", "P1", "Proj One");
    s.setProject("P1");
    expect(s.config()).toMatchObject({ projectId: "P1", openFlowId: "F1", openFlowTitle: "Demo", openFlowProjectId: "P1", openFlowProjectTitle: "Proj One" });
    s.setProject("P2");
    expect(s.config()).toMatchObject({ projectId: "P2", openFlowId: "F1", openFlowTitle: "Demo", openFlowProjectId: "P1", openFlowProjectTitle: "Proj One" });
    expect(s.projectOf("F1")).toBe("P1");
    expect(s.projectOf("F9")).toBe("P2");
  });

  it("a flow opened before 0.1.2 (no project recorded) keeps the project it was opened in", () => {
    const s = mk();
    s.setProject("P1");
    s.setOpenFlow("F1", "Demo");
    expect(s.config().openFlowProjectId).toBe("P1");
    const legacy = mk();
    legacy.setProject("P1");
    // as 0.1.1 wrote it
    (legacy as unknown as { save(c: object): void }).save({ ...legacy.config(), openFlowId: "F1", openFlowTitle: "Demo" });
    legacy.setProject("P2");
    expect(legacy.projectOf("F1")).toBe("P1");
  });

  it("clearOpenFlow keeps the project", () => {
    const s = mk();
    s.setProject("P1");
    s.setOpenFlow("F1", "Demo");
    s.clearOpenFlow();
    expect(s.config()).toEqual({ projectId: "P1" });
  });
});
