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
function withMockup(variants?: string[]) {
  const c = store.createCard({ project: P, title: `mockup card ${++n}` }, "human");
  store.updateCard(c.id, { lane: "Ready" }, "claude");
  const q: any = store.ask(c.id, "Approve this mockup?", null, "claude", { kind: "mockup", variants });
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
    expect(d).toContain("with his comments folded in");
    expect(d).toContain("build variant B");
    expect(d).toContain("no new mockup round");
    expect(agents.describe(ev("Rework: redo it"))).toContain("asked for mockup changes");
  });
});

describe("mockup variants", () => {
  test("--variants gives one 'Approve variant X' choice per variant plus Rework", () => {
    const { id } = withMockup(["A", "B", "C"]);
    const q = (store.getCardFull(id) as any).questions.find((x: any) => x.kind === "mockup")!;
    expect(q.choices).toEqual(["Approve variant A", "Approve variant B", "Approve variant C", "Rework"]);
    const plain = withMockup();
    expect((store.getCardFull(plain.id) as any).questions.find((x: any) => x.kind === "mockup")!.choices).toEqual(["Approve", "Rework"]);
  });

  test("approving one variant unblocks Building; an unknown variant is refused", () => {
    const { id, qid } = withMockup(["A", "B"]);
    expect(() => store.answer(qid, "Approve variant Z", "human")).toThrow(/no variant "Z"/);
    store.answer(qid, "Approve variant B", "human");
    expect(store.getCard(id)!.open_mockups).toBe(0);
    store.updateCard(id, { lane: "Building" }, "claude");
  });

  test("parseMockupApproval reads the variant and any notes", () => {
    expect(store.parseMockupApproval("Approve variant B")).toEqual({ variant: "B", note: "" });
    expect(store.parseMockupApproval("Approve variant B (compact): smaller header")).toEqual({ variant: "B (compact)", note: "smaller header" });
    expect(store.parseMockupApproval("Approve")).toEqual({ variant: null, note: "" });
    expect(store.parseMockupApproval("Rework: no")).toBeNull();
  });

  test("the resume prompt names the approved variant", () => {
    const ev = (answer: string) => ({ kind: "answered", actor: "human", payload: { kind: "mockup", answer } });
    expect(agents.describe(ev("Approve variant B"))).toBe("he approved variant B of your mockup: build that variant (not the others).");
    expect(agents.describe(ev("Approve variant A: tighter spacing"))).toContain('His comments: "tighter spacing"');
  });
});
