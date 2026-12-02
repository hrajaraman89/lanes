// Ready means "build it": every card or group in Ready gets one start per entry into Ready. `bun test`.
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
const P = "recon";
const runs = (id: number) => store.db.query("SELECT state, reason FROM agents WHERE card_id = ? ORDER BY id").all(id) as any[];

beforeAll(() => { store.upsertProject(P, dir); agents.setAuto(P, true); });

test("a card created straight into Ready gets a build run", () => {
  const c = store.createCard({ project: P, title: "made in Ready", lane: "Ready" } as any, "claude");
  expect(runs(c.id).length).toBe(0);
  agents.reconcileReady();
  expect(runs(c.id).length).toBe(1);
  agents.reconcileReady(); // still queued: no second run
  expect(runs(c.id).length).toBe(1);
});

test("a run that ended with the card still in Ready is not restarted until it re-enters Ready", async () => {
  const c = store.createCard({ project: P, title: "ended in Ready", lane: "Ready" } as any, "claude");
  agents.reconcileReady();
  store.db.query("UPDATE agents SET state = 'done', ended_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE card_id = ?").run(c.id);
  agents.reconcileReady();
  expect(runs(c.id).length).toBe(1);
  await Bun.sleep(5);
  store.updateCard(c.id, { lane: "Backlog" }, "claude");
  await Bun.sleep(5);
  store.updateCard(c.id, { lane: "Ready" }, "claude");
  agents.reconcileReady();
  expect(runs(c.id).length).toBe(2);
});

test("auto-agents off: nothing starts", () => {
  agents.setAuto(P, false);
  const c = store.createCard({ project: P, title: "auto off", lane: "Ready" } as any, "claude");
  agents.reconcileReady();
  expect(runs(c.id).length).toBe(0);
  agents.setAuto(P, true);
});
