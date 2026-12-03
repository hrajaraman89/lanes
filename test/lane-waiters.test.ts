// Cards that ended a run waiting for a build lane get resumed once one is READY. `bun test`.
import { beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lanes-test-"));
process.env.LANES_DB ??= join(dir, "lanes.db");
process.env.LANES_CLAIM_DIR ??= join(dir, "claims");
process.env.LANES_CLAUDE_BIN ??= "/usr/bin/false";
process.env.LANES_LANE_CHECK_SEC = "0";

const store = await import("../src/db");
const agents = await import("../src/agents");
const P = "waiters";
const laneFreeRuns = (id: number) =>
  (store.db.query("SELECT id FROM agents WHERE card_id = ? AND reason = 'lane free'").all(id) as any[]).length;

beforeAll(() => {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  const script = join(dir, "scripts/lane_ready.sh");
  writeFileSync(script, "#!/bin/bash\necho 'lane-1: READY'\necho 'lane-2: READY'\necho 'lane-3: READY'\n");
  chmodSync(script, 0o755);
  store.upsertProject(P, dir);
  agents.setAuto(P, true);
});

function cardWithEndedRun(lane: string, status: string) {
  const c = store.createCard({ project: P, title: `${lane}: ${status}`, lane } as any, "claude");
  store.updateCard(c.id, { status } as any, "claude");
  store.db.query("INSERT INTO agents (card_id, reason, state, session_uuid, ended_at) VALUES (?, 'test', 'done', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
    .run(c.id, crypto.randomUUID());
  return c;
}

test("Approved cards that found no lane to land in are woken, whatever the wording", async () => {
  const exact = cardWithEndedRun("Approved", "Waiting for lane to land: item/x abc123.");
  const loose = cardWithEndedRun("Approved", "Approved; waiting for a free lane to land item/y (3d3a8d04) on main, then TestFlight.");
  const review = cardWithEndedRun("Review", "Evidence attached; waiting for a build lane later.");
  const landed = cardWithEndedRun("Approved", "On main (abc1234), waiting for next TestFlight.");
  await agents.wakeLaneWaiters();
  expect(laneFreeRuns(exact.id)).toBe(1);
  expect(laneFreeRuns(loose.id)).toBe(1);
  expect(laneFreeRuns(review.id)).toBe(0);
  expect(laneFreeRuns(landed.id)).toBe(0);
});

test("Building cards waiting for a lane are still woken", async () => {
  const c = cardWithEndedRun("Building", "Waiting for lane. Work is on item/z.");
  await agents.wakeLaneWaiters();
  expect(laneFreeRuns(c.id)).toBe(1);
});
