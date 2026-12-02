// "Needs Hari?": an agent's auto-approve of a card that doesn't need Hari, Hari's "Hold for me", and "Waiting on you".
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LANES_DB ??= join(mkdtempSync(join(tmpdir(), "lanes-test-")), "lanes.db");
const store = await import("../src/db");

const P = "needs";
let n = 0;
const png = () => new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], "after.png", { type: "image/png" });

/** A card built by an agent and moved to Review, with or without a screenshot from this build. */
async function inReview(opts: { needs?: "yes" | "no" | null; shot?: boolean; status?: string } = {}) {
  const c = store.createCard({ project: P, title: `needs card ${++n}` }, "human");
  if (opts.needs !== undefined) store.updateCard(c.id, { needs_hari: opts.needs, needs_hari_reason: "pointed fix from Hari's TestFlight feedback" }, "claude");
  store.updateCard(c.id, { lane: "Ready" }, "claude");
  store.updateCard(c.id, { lane: "Building" }, "claude");
  if (opts.shot !== false) await store.addAttachments(c.id, [png()], "claude");
  store.updateCard(c.id, { lane: "Review", status: opts.status ?? "Fixed the dial numeral." }, "claude");
  return c.id;
}
const card = (id: number) => store.getCard(id)!;
const status403 = (fn: () => unknown) => {
  try { fn(); } catch (e: any) { return { status: e.status, message: String(e.message) }; }
  return null;
};

beforeAll(() => { store.upsertProject(P, null); });

describe("auto-approve (actor=claude)", () => {
  test("refused when needs_hari isn't 'no' (unset or yes); the card stays in Review", async () => {
    for (const needs of [null, "yes"] as const) {
      const id = await inReview({ needs });
      const err = status403(() => store.approveCard(id, "claude"));
      expect(err?.status).toBe(403);
      expect(err?.message).toContain("needs Hari");
      expect(err?.message).toContain("wait for his Approve");
      expect(card(id).lane).toBe("Review");
      expect(card(id).approved_at).toBeNull();
    }
  });

  test("allowed when 'no' with a screenshot from this build: Approved, auto status and event payload", async () => {
    const id = await inReview({ needs: "no" });
    const c = store.approveCard(id, "claude");
    expect(c.lane).toBe("Approved");
    expect(c.approved_at).not.toBeNull();
    expect(c.status).toBe("Auto-approved (doesn't need Hari): pointed fix from Hari's TestFlight feedback; landing on main.");
    const ev = store.eventsSince({ since: 0, card: id, kinds: ["approved"] });
    expect(ev).toHaveLength(1);
    expect(ev[0].actor).toBe("claude");
    expect(ev[0].payload).toMatchObject({ to: "Approved", auto: true, reason: "pointed fix from Hari's TestFlight feedback" });
  });

  test("allowed with no screenshot when it entered Review with \"No screenshot: …\", even after a later status", async () => {
    const id = await inReview({ needs: "no", shot: false, status: "No screenshot: data-only fix. Unit tests green." });
    store.updateCard(id, { status: "Re-checked; approving." }, "claude");
    expect(store.approveCard(id, "claude").lane).toBe("Approved");
  });

  test("refused with no screenshot and no \"No screenshot:\" entry", async () => {
    const id = await inReview({ needs: "no", shot: false, status: "No screenshot: x" });
    // Simulate an older card whose evidence predates this build: drop the entry status event.
    store.db.query("DELETE FROM events WHERE card_id = ? AND kind = 'updated' AND json_extract(payload, '$.status') LIKE 'No screenshot:%'").run(id);
    store.updateCard(id, { status: "Fixed it." }, "claude");
    const err = status403(() => store.approveCard(id, "claude"));
    expect(err?.status).toBe(403);
    expect(err?.message).toContain("no screenshot");
  });

  test("refused while a question or a mockup is open", async () => {
    const id = await inReview({ needs: "no" });
    store.ask(id, "Blue or green? (default: blue)", ["blue", "green"], "claude");
    expect(status403(() => store.approveCard(id, "claude"))?.status).toBe(403);
    const id2 = await inReview({ needs: "no" });
    store.ask(id2, "Approve this mockup?", null, "claude", { kind: "mockup" });
    expect(status403(() => store.approveCard(id2, "claude"))?.message).toContain("mockup");
    expect(card(id2).lane).toBe("Review");
  });

  test("Hari's Approve is unchanged (no auto payload); Rework marks the card as needing him", async () => {
    const id = await inReview({ needs: null });
    const c = store.approveCard(id, "human");
    expect(c.status).toBe("Approved by Hari; landing on main.");
    expect(store.eventsSince({ since: 0, card: id, kinds: ["approved"] })[0].payload.auto).toBeUndefined();

    const r = await inReview({ needs: "no" });
    store.reworkCard(r, "make it bigger", "human");
    expect(card(r)).toMatchObject({ lane: "Building", needs_hari: "yes", needs_hari_by: "human" });
    expect(status403(() => store.updateCard(r, { needs_hari: "no" }, "claude"))?.status).toBe(403);
  });
});

describe("needs_hari writes", () => {
  test("Hari's 'yes' can't be lowered by an agent; an agent can always raise it", () => {
    const id = store.createCard({ project: P, title: "hold me" }, "human").id;
    store.updateCard(id, { needs_hari: "no", needs_hari_reason: "pointed" }, "claude");
    expect(card(id)).toMatchObject({ needs_hari: "no", needs_hari_by: "claude" });
    // Agent raises it and lowers it again: its own call, allowed.
    store.updateCard(id, { needs_hari: "yes" }, "claude");
    store.updateCard(id, { needs_hari: "no" }, "claude");
    expect(card(id).needs_hari).toBe("no");
    // Hari's "Hold for me".
    store.updateCard(id, { needs_hari: "yes", needs_hari_reason: "Hari: hold for me" }, "human");
    expect(card(id)).toMatchObject({ needs_hari: "yes", needs_hari_by: "human", needs_hari_reason: "Hari: hold for me" });
    for (const v of ["no", null]) {
      const err = status403(() => store.updateCard(id, { needs_hari: v }, "claude"));
      expect(err?.status).toBe(403);
      expect(err?.message).toContain("Hari set card");
    }
    expect(card(id).needs_hari).toBe("yes");
    // Re-stating yes is fine and keeps it Hari's.
    store.updateCard(id, { needs_hari: "yes", needs_hari_reason: "agent agrees" }, "claude");
    expect(card(id)).toMatchObject({ needs_hari: "yes", needs_hari_by: "human" });
    // Hari himself can lower it.
    store.updateCard(id, { needs_hari: "no" }, "human");
    expect(card(id).needs_hari).toBe("no");
  });

  test("bad values are a 400", () => {
    const id = store.createCard({ project: P, title: "bad" }, "human").id;
    expect(status403(() => store.updateCard(id, { needs_hari: "maybe" }, "claude"))?.status).toBe(400);
  });

  test("an agent may set 'no' and move Backlog → Ready in one call", () => {
    const id = store.createCard({ project: P, title: "auto ready" }, "human").id;
    const c = store.updateCard(id, { needs_hari: "no", lane: "Ready", status: "Doesn't need Hari: building it now." }, "claude");
    expect(c).toMatchObject({ lane: "Ready", needs_hari: "no" });
  });
});

describe("Waiting on you", () => {
  const waiting = (id: number) => store.waitingOnHuman(P).find((c) => c.id === id)?.reasons ?? [];

  test("a triaged Backlog card is listed only when something holds it (Lanes moves the rest)", () => {
    const yes = store.createCard({ project: P, title: "triaged yes" }, "human").id;
    const no = store.createCard({ project: P, title: "triaged no" }, "human").id;
    const held = store.createCard({ project: P, title: "triaged held" }, "human").id;
    store.updateCard(yes, { status: "Triaged: structural. New screen.", needs_hari: "yes" }, "claude");
    store.updateCard(no, { status: "Triaged: pointed. Fix the numeral width.", needs_hari: "no" }, "claude");
    store.updateCard(held, { status: "Triaged: pointed.", needs_hari: "yes", hold: "another tester's feedback" }, "claude");
    expect(waiting(yes)).toEqual([]);
    expect(waiting(no)).toEqual([]);
    expect(waiting(held)).toEqual(["held: another tester's feedback"]);
  });

  test("a Review card is listed unless it's needs_hari 'no'; Hold for me puts it back", async () => {
    const plain = await inReview({ needs: null });
    const auto = await inReview({ needs: "no" });
    expect(waiting(plain)).toEqual(["review: Approve or Rework"]);
    expect(waiting(auto)).toEqual([]);
    store.updateCard(auto, { needs_hari: "yes", needs_hari_reason: "Hari: hold for me" }, "human");
    expect(waiting(auto)).toEqual(["review: Approve or Rework"]);
  });

  test("questions and blocks still list an auto card", async () => {
    const id = await inReview({ needs: "no" });
    store.updateCard(id, { status: "Blocked: flaky test." }, "claude");
    expect(waiting(id)).toEqual(["blocked"]);
  });
});
