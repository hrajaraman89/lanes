// Backlog is triage, not a parking spot: triaged, unheld cards move to Ready on their own. `bun test`.
import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lanes-test-"));
process.env.LANES_DB ??= join(dir, "lanes.db");
process.env.LANES_CLAIM_DIR ??= join(dir, "claims");
process.env.LANES_CLAUDE_BIN ??= "/usr/bin/false";

const store = await import("../src/db");
const agents = await import("../src/agents");
const P = "promote";
const lane = (id: number) => store.getCard(id)!.lane;
const triaged = (title: string, needs: "yes" | "no", extra: Record<string, unknown> = {}) => {
  const c = store.createCard({ project: P, title, lane: "Backlog", ...extra } as any, "claude");
  store.updateCard(c.id, { needs_hari: needs, needs_hari_reason: "test", status: "Triaged: pointed." }, "claude");
  return c.id;
};

beforeAll(() => { store.upsertProject(P, dir); agents.setAuto(P, true); });

test("a triaged needs-Hari card moves to Ready and starts (needs Hari = his Approve, not a hold)", () => {
  const id = triaged("needs hari", "yes");
  store.db.query("UPDATE agents SET state = 'done' WHERE card_id = ?").run(id);
  agents.promoteBacklog();
  expect(lane(id)).toBe("Ready");
  agents.reconcileReady();
  expect(store.db.query("SELECT COUNT(*) n FROM agents WHERE card_id = ? AND state = 'queued'").get(id)).toEqual({ n: 1 });
});

test("untriaged, held, Hari-held, and blocking-question cards stay in Backlog", () => {
  const untriaged = store.createCard({ project: P, title: "untriaged", lane: "Backlog" } as any, "claude").id;
  const held = triaged("held", "yes");
  store.updateCard(held, { hold: "wrong board" }, "claude");
  const hariHeld = triaged("hari held", "no");
  store.updateCard(hariHeld, { needs_hari: "yes", needs_hari_reason: "Hari: hold for me" }, "human");
  const q = triaged("blocking q", "no");
  store.db.query("INSERT INTO questions (card_id, text, kind) VALUES (?, 'which?', 'question')").run(q);
  store.db.query("UPDATE agents SET state = 'done'").run();
  agents.promoteBacklog();
  for (const id of [untriaged, held, hariHeld, q]) expect(lane(id)).toBe("Backlog");
  expect(() => store.updateCard(hariHeld, { hold: "x" }, "human")).not.toThrow();
  expect(() => store.updateCard(hariHeld, { hold: "" }, "claude")).toThrow();
});

test("another tester's feedback stays for Hari", () => {
  const id = triaged("other tester", "no", { source: "testflight", source_from: "someone@else.com" });
  store.db.query("UPDATE agents SET state = 'done' WHERE card_id = ?").run(id);
  agents.promoteBacklog();
  expect(lane(id)).toBe("Backlog");
});

test("a hold waiting on a question lifts once it's answered", () => {
  const id = triaged("contradiction", "yes");
  const qid = Number(store.db.query("INSERT INTO questions (card_id, text, kind, default_answer) VALUES (?, 'a or b?', 'question', 'b') RETURNING id").get(id) as any as number ? (store.db.query("SELECT MAX(id) m FROM questions").get() as any).m : 0);
  store.updateCard(id, { hold: `Contradicts #1: waiting on Q${qid}` }, "claude");
  store.db.query("UPDATE agents SET state = 'done' WHERE card_id = ?").run(id);
  agents.promoteBacklog();
  expect(lane(id)).toBe("Backlog");
  store.db.query("UPDATE questions SET answer = 'b', answered_by = 'system' WHERE id = ?").run(qid);
  agents.promoteBacklog();
  expect(lane(id)).toBe("Ready");
});

test("a group moves only as a whole", () => {
  const a = triaged("g a", "no"), b = triaged("g b", "yes");
  store.createGroup({ key: "pg", project: P, title: "g" }, "claude"); store.addToGroup("pg", [a, b], "claude");
  store.updateCard(b, { hold: "depends on a held card" }, "claude");
  store.db.query("UPDATE agents SET state = 'done'").run();
  agents.promoteBacklog();
  expect([lane(a), lane(b)]).toEqual(["Backlog", "Backlog"]);
  store.updateCard(b, { hold: "" }, "claude");
  agents.promoteBacklog();
  expect([lane(a), lane(b)]).toEqual(["Ready", "Ready"]);
});
