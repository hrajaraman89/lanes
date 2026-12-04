// Bursts (settle window + consolidation), merge, and group agents. Runs against a throwaway database: `bun test`.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lanes-test-"));
process.env.LANES_DB ??= join(dir, "lanes.db");
process.env.LANES_CLAIM_DIR ??= join(dir, "claims");
process.env.LANES_CLAUDE_BIN ??= "/usr/bin/false"; // "not logged in": queued runs stay queued, nothing is launched
process.env.LANES_ANSWER_IDLE_SEC ??= "3600";

const store = await import("../src/db");
const agents = await import("../src/agents");
store.onEvent((e) => agents.onHumanAction(e));
const flush = () => Bun.sleep(5);

const P = "burst";
const MIN = 60_000;
const T0 = Date.now() + 5 * MIN; // in the future, so the server-clock tick never closes these bursts by itself
const iso = (ms: number) => new Date(ms).toISOString();

/** A TestFlight card from `from`, sent at `at`. */
async function tf(at: number, from = "hari@example.com", title = "feedback") {
  const c = await store.addBacklog({ text: `${title}\n\n**TestFlight feedback**\n- Tester: ${from}\n- Sent: ${iso(at)}`, project: P, source: "testflight", from, title });
  return store.getCard(c.id)!;
}
const triage = (id: number, needs: "yes" | "no" = "no") =>
  store.updateCard(id, { status: "Triaged: pointed. Fix it.", needs_hari: needs, needs_hari_reason: "pointed, from Hari" }, "claude");
const setPoll = (at: number | null) => {
  const p = store.getProject(P)!;
  store.upsertProject(P, undefined, undefined, { meta: { ...p.meta, testflight: { bundle_id: "com.x", ...(at ? { last_ok_poll_at: iso(at) } : {}) } } as any });
};
const err = (fn: () => unknown) => { try { fn(); } catch (e: any) { return { status: e.status as number, message: String(e.message) }; } return null; };
const burstRuns = (id: number) => store.db.query("SELECT state, reason FROM agents WHERE burst_id = ?").all(id) as any[];
const groupRuns = (key: string) => store.db.query("SELECT state, reason, resume_uuid FROM agents WHERE group_key = ? ORDER BY id").all(key) as any[];

beforeAll(() => {
  store.upsertProject(P, dir);
  agents.setAuto(P, true);
});

describe("settle window", () => {
  test("cards within 10 min of the previous one extend the burst; a later card or another sender starts a new one", async () => {
    const a = await tf(T0, "a@x");
    const b = await tf(T0 + 8 * MIN, "a@x");
    const c = await tf(T0 + 17 * MIN, "a@x"); // 9 min after b: still the same burst
    const late = await tf(T0 + 40 * MIN, "a@x");
    const other = await tf(T0 + 1 * MIN, "b@x");
    expect(a.submitted_at).toBe(iso(T0));
    expect(b.burst_id).toBe(a.burst_id);
    expect(store.getCard(c.id)!.burst_id).toBe(a.burst_id);
    const burst = store.getBurst(a.burst_id!)!;
    expect(burst.cards).toEqual([a.id, b.id, c.id]);
    expect(burst.settles_at).toBe(iso(T0 + 27 * MIN));
    expect(burst.source).toBe("testflight:a@x");
    expect(late.burst_id).not.toBe(a.burst_id);
    expect(other.burst_id).not.toBe(a.burst_id);
  });

  test("closes only after settle time, a TestFlight poll after it, and every card's triage", async () => {
    setPoll(null);
    const a = await tf(T0, "close@x"), b = await tf(T0 + 2 * MIN, "close@x");
    const id = a.burst_id!;
    const settles = T0 + 12 * MIN;
    expect(agents.checkBursts(settles - 1000)).toEqual([]);
    expect(store.burstBlocker(store.getBurst(id)!, settles - 1000)).toMatch(/settles at/);
    expect(store.burstBlocker(store.getBurst(id)!, settles + MIN)).toMatch(/TestFlight poll/);
    setPoll(settles - MIN); // a poll before it settled doesn't count
    expect(store.burstBlocker(store.getBurst(id)!, settles + MIN)).toMatch(/TestFlight poll/);
    setPoll(settles + 30_000);
    expect(store.burstBlocker(store.getBurst(id)!, settles + MIN)).toMatch(/triage still running on #/);
    triage(a.id);
    // A queued triage run keeps it open even with a status set.
    store.db.query("INSERT INTO agents (card_id, reason) VALUES (?, 'added')").run(b.id);
    triage(b.id, "yes");
    expect(store.burstBlocker(store.getBurst(id)!, settles + MIN)).toMatch(new RegExp(`#${b.id}`));
    store.db.query("UPDATE agents SET state = 'done' WHERE card_id = ?").run(b.id);
    // Consolidation trigger: the burst closes and its one consolidation run is queued.
    const closed = agents.checkBursts(settles + MIN);
    expect(closed.map((x) => x.id)).toEqual([id]);
    expect(store.getBurst(id)!.state).toBe("consolidating");
    expect(burstRuns(id)).toEqual([{ state: "queued", reason: "consolidate" }]);
    expect(agents.checkBursts(settles + 2 * MIN)).toEqual([]); // once
  });

  test("a burst whose cards Hari already moved on closes as done with no run", async () => {
    setPoll(T0 + 60 * MIN);
    const a = await tf(T0, "moved@x");
    store.updateCard(a.id, { lane: "Ready" }, "human");
    expect(agents.checkBursts(T0 + 11 * MIN)).toEqual([]);
    expect(store.getBurst(a.burst_id!)!.state).toBe("done");
    expect(burstRuns(a.burst_id!)).toEqual([]);
  });
});

describe("done sending", () => {
  test("settles now: skips the window and the TestFlight-poll wait, closes once triage ends, takes no new cards", async () => {
    setPoll(null);
    const a = await tf(T0, "done@x"), b = await tf(T0 + MIN, "done@x");
    const id = a.burst_id!;
    const now = T0 + 2 * MIN; // well before the 10-min window would end
    const s = store.settleBurstNow(id, "human", now);
    expect(s.settles_at).toBe(iso(now));
    expect(s.settled_by).toBe("human");
    // No TestFlight poll needed; a card still triaging keeps it open.
    expect(store.burstBlocker(store.getBurst(id)!, now)).toMatch(/triage still running/);
    expect(agents.checkBursts(now)).toEqual([]);
    // Feedback sent after "done sending" starts a new burst.
    const c = await tf(T0 + 3 * MIN, "done@x");
    expect(c.burst_id).not.toBe(id);
    expect(store.getBurst(id)!.cards).toEqual([a.id, b.id]);
    triage(a.id); triage(b.id);
    expect(agents.checkBursts(now).map((x) => x.id)).toEqual([id]);
    expect(store.getBurst(id)!.state).toBe("consolidating");
    expect(burstRuns(id)).toEqual([{ state: "queued", reason: "consolidate" }]);
    // Only an open burst can be settled.
    expect(err(() => store.settleBurstNow(id, "human", now))?.status).toBe(409);
    expect(err(() => store.settleBurstNow(999_999, "human", now))?.status).toBe(404);
  });
});

describe("forward moves during a burst", () => {
  test("agents get 409 while open; Hari is never blocked; only the consolidation run moves its cards", async () => {
    const a = await tf(T0, "gate@x"), h = await tf(T0 + MIN, "gate@x");
    triage(a.id);
    const e = err(() => store.updateCard(a.id, { lane: "Ready" }, "claude"));
    expect(e?.status).toBe(409);
    expect(e?.message).toContain(`burst open until ${store.getBurst(a.burst_id!)!.settles_at}; consolidation pending`);
    expect(err(() => store.updateCard(a.id, { lane: "Shipped", status: "Closed: no change needed (x)." }, "claude"))?.status).toBe(409);
    // Status, needs_hari and backward edits are fine.
    expect(store.updateCard(a.id, { status: "Triaged again." }, "claude").status).toBe("Triaged again.");
    expect(store.updateCard(h.id, { lane: "Ready" }, "human").lane).toBe("Ready");
    // Consolidating: only this burst's run (X-Lanes-Burst) may move it.
    store.db.query("UPDATE bursts SET state = 'consolidating' WHERE id = ?").run(a.burst_id);
    expect(err(() => store.updateCard(a.id, { lane: "Ready" }, "claude"))?.status).toBe(409);
    expect(err(() => store.updateCard(a.id, { lane: "Ready" }, "claude", { burstRun: a.burst_id! + 999 }))?.status).toBe(409);
    expect(store.updateCard(a.id, { lane: "Ready" }, "claude", { burstRun: a.burst_id! }).lane).toBe("Ready");
    // Done: normal rules again.
    const b = await tf(T0 + 100 * MIN, "gate2@x");
    store.finishBurst(b.burst_id!, "test", "claude");
    expect(store.updateCard(b.id, { lane: "Ready" }, "claude").lane).toBe("Ready");
  });

  test("Waiting on you: a settling card isn't listed; after consolidation only a held one is", async () => {
    const a = await tf(T0, "wait@x");
    triage(a.id, "no");
    const listed = () => store.waitingOnHuman(P).some((c) => c.id === a.id);
    expect(listed()).toBe(false);
    store.finishBurst(a.burst_id!, "skipped", "system");
    expect(listed()).toBe(false); // Lanes moves it to Ready itself
    store.updateCard(a.id, { hold: "contradicts another card" }, "claude");
    expect(listed()).toBe(true);
  });
});

describe("burst triage state (board chip)", () => {
  test("surfaces per-card triage during an open burst; bare Settling only before triage, nothing once settled", async () => {
    const a = await tf(T0 + 500 * MIN, "chip@x");
    const p = store.getProject(P)!;
    const bt = (id: number) => store.burstTriage(store.getCard(id)!, p);
    store.db.query("DELETE FROM agents WHERE card_id = ?").run(a.id);
    store.db.query("INSERT INTO agents (card_id, state, reason) VALUES (?, 'queued', 'added')").run(a.id);
    // Fresh: queued for triage, nothing produced yet → null (board still shows "Settling · until …").
    expect(store.getCard(a.id)!.burst_state).toBe("open");
    expect(bt(a.id)).toBeNull();
    // Triage running.
    store.db.query("UPDATE agents SET state = 'running' WHERE card_id = ?").run(a.id);
    expect(bt(a.id)).toBe("triaging");
    // Triage done, nothing holds it → triaged, waiting for the fan-in.
    store.db.query("UPDATE agents SET state = 'done' WHERE card_id = ?").run(a.id);
    triage(a.id, "no");
    expect(bt(a.id)).toBe("triaged");
    // Held for Hari → held (his call), even mid-burst.
    store.updateCard(a.id, { hold: "contradicts another card" }, "claude");
    expect(bt(a.id)).toBe("held");
    // Once the burst is done it's no longer a settle-window chip (the normal Backlog chips take over).
    store.finishBurst(a.burst_id!, "test", "system");
    expect(bt(a.id)).toBeNull();
  });
});

describe("merge", () => {
  test("copies files and spec, closes the duplicate, records merged on both, tells an in-flight kept card", async () => {
    const keep = store.createCard({ project: P, title: "rest digits seam", spec: "Seam between digits." }, "human");
    store.updateCard(keep.id, { lane: "Building" }, "human");
    const dup = await tf(T0 + 200 * MIN, "merge@x", "digit seam (two screenshots)");
    await store.addAttachments(dup.id, [new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" })], "human");
    const r = store.mergeCard(dup.id, keep.id, "claude");
    expect(r.notify).toBe(true);
    expect(r.dup).toMatchObject({ lane: "Shipped", status: `Closed: merged into #${keep.id}.` });
    expect(r.keep.spec).toContain(`Merged from #${dup.id}: digit seam (two screenshots)`);
    expect(store.listAttachments(keep.id).map((a) => a.filename)).toEqual(["shot.png"]);
    expect(await Bun.file(store.listAttachments(keep.id)[0].local_path).exists()).toBe(true);
    expect(store.eventsSince({ since: 0, card: dup.id, kinds: ["merged"] })[0].payload.into).toBe(keep.id);
    expect(store.eventsSince({ since: 0, card: keep.id, kinds: ["merged"] })[0].payload.from).toBe(dup.id);
    expect(store.eventsSince({ since: 0, card: keep.id, kinds: ["commented"] }).some((e) => /merged into this card/.test(e.payload.text))).toBe(true);
    // Not into a card that's already landed, not twice.
    const landed = store.createCard({ project: P, title: "landed", lane: "Review" }, "human");
    store.approveCard(landed.id, "human");
    const other = store.createCard({ project: P, title: "other" }, "human");
    expect(err(() => store.mergeCard(other.id, landed.id, "claude"))?.status).toBe(409);
    expect(err(() => store.mergeCard(dup.id, keep.id, "claude"))?.status).toBe(409);
  });

  test("merging into a card whose agent has a session resumes it", async () => {
    const keep = store.createCard({ project: P, title: "keep with agent" }, "human");
    store.updateCard(keep.id, { lane: "Building" }, "human");
    await flush();
    store.db.query("DELETE FROM agents WHERE card_id = ?").run(keep.id);
    store.db.query("INSERT INTO agents (card_id, state, session_uuid, reason) VALUES (?, 'done', ?, 'ready')").run(keep.id, crypto.randomUUID());
    const dup = store.createCard({ project: P, title: "dup" }, "human");
    const r = store.mergeCard(dup.id, keep.id, "claude");
    agents.onMerged(dup.id, keep.id, r.notify);
    const q = store.db.query("SELECT reason, prompt FROM agents WHERE card_id = ? AND state = 'queued'").get(keep.id) as any;
    expect(q.reason).toBe("merged");
    expect(q.prompt).toContain(`card #${dup.id}`);
  });
});

describe("group agent", () => {
  test("group start queues one group run; events on its cards resume it", async () => {
    const a = store.createCard({ project: P, title: "focus dial numeral" }, "human");
    const b = store.createCard({ project: P, title: "focus title" }, "human");
    store.createGroup({ key: "focus", project: P, title: "Focus Mode" }, "claude");
    agents.joinGroup("focus", [a.id, b.id], "claude");
    expect(store.groupLanesOwned("focus")).toBe(true);
    const r = agents.startGroup("focus", "claude");
    expect(r.agent).toMatchObject({ state: "queued", reason: "start", group_key: "focus", card_id: null });
    expect(agents.startGroup("focus", "claude").agent.id).toBe(r.agent.id); // no second run
    expect(store.getCard(a.id)!.agent_state).toBe("queued");
    // Pretend it ran: it owns the group's session now.
    const uuid = crypto.randomUUID();
    store.db.query("UPDATE agents SET state = 'done', session_uuid = ? WHERE id = ?").run(uuid, r.agent.id);
    store.updateGroup("focus", { session: uuid }, "system");
    expect(store.groupLanesOwned("focus")).toBe(true);
    store.comment(b.id, "make the title smaller", "human");
    await flush();
    const runs = groupRuns("focus");
    expect(runs.at(-1)).toMatchObject({ state: "queued", resume_uuid: uuid });
    expect(runs.at(-1).reason).toBe(`#${b.id} comment`);
    // The card's own agent never runs.
    expect(store.db.query("SELECT COUNT(*) AS n FROM agents WHERE card_id IN (?, ?)").get(a.id, b.id)).toEqual({ n: 0 });
  });

  test("Hari's Ready move on a Lanes group with no run yet starts the group agent", async () => {
    const a = store.createCard({ project: P, title: "g2 card" }, "human");
    store.createGroup({ key: "g2", project: P }, "claude");
    agents.joinGroup("g2", [a.id], "claude");
    store.updateCard(a.id, { lane: "Ready" }, "human");
    expect(store.getCard(a.id)!.status).toBe("Moved to Ready by Hari; group g2 agent notified.");
    await flush();
    expect(groupRuns("g2")).toEqual([{ state: "queued", reason: "ready", resume_uuid: null }]);
  });

  test("a group owned by a local_ session keeps today's behaviour: no start, no resume", async () => {
    const a = store.createCard({ project: P, title: "orchestrated" }, "human");
    store.createGroup({ key: "orch", project: P, session: "local_abc" }, "claude");
    agents.joinGroup("orch", [a.id], "claude");
    expect(store.groupLanesOwned("orch")).toBe(false);
    expect(err(() => agents.startGroup("orch", "claude"))?.status).toBe(409);
    store.comment(a.id, "hello", "human");
    store.updateCard(a.id, { lane: "Ready" }, "human");
    await flush();
    expect(groupRuns("orch")).toEqual([]);
  });
});
