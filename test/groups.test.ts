// Card groups: a grouped card's own agent never runs; its events go to the group's owner session.
// Runs against a throwaway database: `bun test`.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lanes-test-"));
process.env.LANES_DB = join(dir, "lanes.db");
process.env.LANES_CLAIM_DIR = join(dir, "claims");
process.env.LANES_CLAUDE_BIN = "/usr/bin/false"; // "not logged in": queued runs stay queued, nothing is launched
process.env.LANES_ANSWER_IDLE_SEC = "3600";

const store = await import("../src/db");
const agents = await import("../src/agents");

// What server.ts does with every event.
store.onEvent((e) => agents.onHumanAction(e));
const flush = () => Bun.sleep(5);

const runs = (cardId: number) =>
  store.db.query("SELECT state, reason FROM agents WHERE card_id = ? AND state IN ('queued','running')").all(cardId) as { state: string; reason: string }[];
const runCount = (cardId: number) => (store.db.query("SELECT COUNT(*) AS n FROM agents WHERE card_id = ?").get(cardId) as any).n as number;

let n = 0;
/** A Backlog card in an auto-agent project, with its queued triage run dropped (as if triage hasn't been picked up). */
function card(opts: { keepTriage?: boolean } = {}) {
  const c = store.createCard({ project: "t", title: `card ${++n}` }, "human");
  agents.onCardAdded(c.id); // server.ts does this for every human-created card
  if (!opts.keepTriage) store.db.query("DELETE FROM agents WHERE card_id = ?").run(c.id);
  return c.id;
}
/** A card whose agent already ran once (has a session to resume). */
function cardWithSession() {
  const id = card();
  store.db.query("INSERT INTO agents (card_id, state, session_uuid, reason) VALUES (?, 'done', ?, 'added')").run(id, crypto.randomUUID());
  return id;
}
const moveToReady = async (id: number) => { store.updateCard(id, { lane: "Ready" }, "human"); await flush(); };

beforeAll(() => {
  store.upsertProject("t", dir);
  agents.setAuto("t", true);
});

describe("ungrouped cards (unchanged)", () => {
  test("Ready move with no agent yet enqueues a build run", async () => {
    const id = card();
    await moveToReady(id);
    expect(runs(id)).toEqual([{ state: "queued", reason: "ready" }]);
    expect(store.getCard(id)!.status).toBe("Queued for the triage agent.");
  });

  test("Ready move with a session resumes it; status says agent starting", async () => {
    const id = cardWithSession();
    store.updateCard(id, { lane: "Ready" }, "human");
    expect(store.getCard(id)!.status).toBe("Moved to Ready by Hari; agent starting.");
    await flush();
    expect(runs(id)).toEqual([{ state: "queued", reason: "moved to Ready" }]);
  });

  test("a comment resumes the card's agent", async () => {
    const id = cardWithSession();
    store.comment(id, "use the blue one", "human");
    await flush();
    expect(runs(id)).toEqual([{ state: "queued", reason: "comment" }]);
  });
});

describe("grouped cards", () => {
  test("Ready move enqueues nothing and the status names the group", async () => {
    const a = card(), b = cardWithSession();
    store.createGroup({ key: "g-ready", project: "t", title: "Focus set card", session: "local_owner" }, "claude");
    agents.joinGroup("g-ready", [a, b], "claude");
    const before = [runCount(a), runCount(b)];
    store.updateCard(a, { lane: "Ready" }, "human");
    store.updateCard(b, { lane: "Ready" }, "human");
    await flush();
    expect([runCount(a), runCount(b)]).toEqual(before);
    expect(store.getCard(a)!.status).toBe("Moved to Ready by Hari; group g-ready owner notified.");
    expect(store.getCard(a)!.status).not.toContain("agent starting");
  });

  test("answers, comments, Approve and Rework resume nothing; no idle-answer timer", async () => {
    const id = cardWithSession();
    store.createGroup({ key: "g-events", project: "t", session: "local_owner" }, "claude");
    agents.joinGroup("g-events", [id], "claude");
    const before = runCount(id);
    // Hari's gates still apply: the move to Ready is his; an agent then builds and moves it on.
    await moveToReady(id);
    store.updateCard(id, { lane: "Building" }, "claude");
    const q1 = store.ask(id, "Step?", ["0.5", "1"], "claude", { default: "0.5" }) as any;
    store.ask(id, "Color?", ["red", "blue"], "claude", { default: "red" });
    store.answer(q1.id, "1", "human"); // one still open: would normally start the idle timer
    await flush();
    expect(agents.hasAnswerTimer(id)).toBe(false);
    store.comment(id, "looks good", "human");
    store.updateCard(id, { lane: "Review", status: "No screenshot: test" }, "claude");
    store.reworkCard(id, "bigger digits", "human");
    expect(store.getCard(id)!.status).toBe("Rework requested by Hari; group g-events owner notified.");
    store.updateCard(id, { lane: "Review", status: "No screenshot: test" }, "claude");
    store.approveCard(id, "human");
    await flush();
    agents.onDefaultsApplied(id);
    expect(runCount(id)).toBe(before);
    expect(() => agents.enqueue(id, "manual", "human")).toThrow(/group g-events/);
  });

  test("joining a group stops a queued triage run", () => {
    const id = card({ keepTriage: true });
    expect(runs(id)).toEqual([{ state: "queued", reason: "added" }]);
    store.createGroup({ key: "g-stop", project: "t", session: "local_owner" }, "claude");
    const r = agents.joinGroup("g-stop", [id], "claude");
    expect(r.agents_stopped[id].dequeued).toBe(1);
    expect(runs(id)).toEqual([]);
    expect(store.getCard(id)!.status).toBe("In group g-stop; its owner session handles this card.");
  });

  test("the owner sees the group's events (lanes wait --group); other cards' events are filtered out", async () => {
    const a = card(), other = card();
    store.createGroup({ key: "g-wait", project: "t", session: "local_owner" }, "claude");
    agents.joinGroup("g-wait", [a], "claude");
    const since = store.maxEventId();
    await moveToReady(a);
    await moveToReady(other);
    const ev = store.eventsSince({ since, group: "g-wait", actor: "human" });
    expect(new Set(ev.map((e) => e.card_id))).toEqual(new Set([a]));
    expect(ev.some((e) => e.kind === "lane_moved" && e.payload.to === "Ready")).toBe(true);
  });

  test("Hari's gates are unchanged for grouped cards", () => {
    const id = card();
    store.createGroup({ key: "g-gates", project: "t", session: "local_owner" }, "claude");
    agents.joinGroup("g-gates", [id], "claude");
    expect(() => store.updateCard(id, { lane: "Ready" }, "claude")).toThrow(/Hari's move/);
  });

  test("a card can't be in two groups; set-session changes the owner", () => {
    const id = card();
    store.createGroup({ key: "g-one", project: "t", session: "local_a" }, "claude");
    store.createGroup({ key: "g-two", project: "t", session: "local_b" }, "claude");
    agents.joinGroup("g-one", [id], "claude");
    expect(() => agents.joinGroup("g-two", [id], "claude")).toThrow(/already in group g-one/);
    store.updateGroup("g-one", { session: "local_c" }, "claude");
    expect(store.getCard(id)!.group_session).toBe("local_c");
  });
});

describe("leaving a group", () => {
  test("removing a card from its group returns it to normal auto-agent behaviour", async () => {
    const id = card();
    store.createGroup({ key: "g-leave", project: "t", session: "local_owner" }, "claude");
    agents.joinGroup("g-leave", [id], "claude");
    store.removeFromGroup("g-leave", [id], "claude");
    expect(store.getCard(id)!.group_key).toBeNull();
    store.updateCard(id, { lane: "Ready" }, "human");
    expect(store.getCard(id)!.status).toBe("Moved to Ready by Hari; agent starting.");
    await flush();
    expect(runs(id)).toEqual([{ state: "queued", reason: "ready" }]);
  });

  test("deleting a group ungroups its cards", () => {
    const id = card();
    store.createGroup({ key: "g-del", project: "t", session: "local_owner" }, "claude");
    agents.joinGroup("g-del", [id], "claude");
    expect(store.deleteGroup("g-del", "claude").ungrouped).toEqual([id]);
    expect(store.getCard(id)!.group_key).toBeNull();
    expect(store.getGroup("g-del")).toBeNull();
  });
});
