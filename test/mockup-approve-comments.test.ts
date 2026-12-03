// Mockup "Approve with comments": approves the mockup (unblocks Building) and hands Hari's notes to the building agent.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LANES_DB ??= join(mkdtempSync(join(tmpdir(), "lanes-test-")), "lanes.db");
const store = await import("../src/db");
const agents = await import("../src/agents");

const P = "mockcomments";
let n = 0;
function withMockup() {
  const c = store.createCard({ project: P, title: `mockup card ${++n}` }, "human");
  store.updateCard(c.id, { lane: "Ready" }, "claude");
  const q: any = store.ask(c.id, "Approve this mockup?", null, "claude", { kind: "mockup" });
  return { id: c.id, qid: q.id };
}

beforeAll(() => { store.upsertProject(P, null); });

describe("mockupApprovalNote", () => {
  test("extracts the notes; empty for plain Approve and Rework", () => {
    expect(store.mockupApprovalNote("Approve")).toBe("");
    expect(store.mockupApprovalNote("Approve with comments: build B, smaller header")).toBe("build B, smaller header");
    expect(store.mockupApprovalNote("approve: tweak spacing")).toBe("tweak spacing");
    expect(store.mockupApprovalNote("Rework: start over")).toBe("");
  });
});

describe("answering a mockup with comments", () => {
  test("approves it: the card can move into Building", () => {
    const { id, qid } = withMockup();
    expect(() => store.updateCard(id, { lane: "Building" }, "claude")).toThrow(/mockup/);
    store.answer(qid, "Approve with comments: build variant B", "human");
    expect(store.getCard(id)!.open_mockups).toBe(0);
    store.updateCard(id, { lane: "Building" }, "claude");
    expect(store.getCard(id)!.lane).toBe("Building");
  });

  test("needs a comment", () => {
    const { qid } = withMockup();
    expect(() => store.answer(qid, "Approve with comments:  ", "human")).toThrow(/needs a comment/);
  });

  test("the resume prompt carries his comments; a plain Approve stays as before", () => {
    const ev = (answer: string) => ({ kind: "answered", actor: "human", payload: { kind: "mockup", answer } });
    expect(agents.describe(ev("Approve"))).toBe("he approved your mockup: build it.");
    const d = agents.describe(ev("Approve with comments: build variant B"));
    expect(d).toContain("approved your mockup with comments");
    expect(d).toContain("build variant B");
    expect(d).toContain("no new mockup round");
    expect(agents.describe(ev("Rework: redo it"))).toContain("asked for mockup changes");
  });
});
