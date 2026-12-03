// Card #108: Approved cards whose change landed in the Lanes repo never left Approved (only the TestFlight
// `shipped` hook moves cards to Shipped, and it only sees app commits). They now close themselves. `bun test`.
import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lanes-test-"));
process.env.LANES_DB ??= join(dir, "lanes.db");
process.env.LANES_CLAIM_DIR ??= join(dir, "claims");
process.env.LANES_CLAUDE_BIN ??= "/usr/bin/false";

const store = await import("../src/db");
const P = "toolcards";
const appRepo = join(dir, "app");
const toolRepo = join(dir, "tool");

const git = (repo: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", repo, ...a]);
  if (!r.success) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
function commit(repo: string, msg: string, branch = "main") {
  writeFileSync(join(repo, `${msg.replace(/\W/g, "")}.txt`), msg);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", msg);
  return git(repo, "rev-parse", "--short=7", "HEAD");
}
function initRepo(repo: string) {
  Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  commit(repo, "base");
}
const approved = (title: string, status: string) => {
  const c = store.createCard({ project: P, title, lane: "Backlog" } as any, "claude");
  store.db.query("UPDATE cards SET lane = 'Approved', status = ? WHERE id = ?").run(status, c.id);
  return c.id;
};
const lane = (id: number) => store.getCard(id)!.lane;

beforeAll(() => { initRepo(appRepo); initRepo(toolRepo); store.upsertProject(P, appRepo); });

test("a card landed on Lanes main closes to Shipped; app cards and unmerged Lanes branches stay in Approved", () => {
  const toolSha = commit(toolRepo, "lanes fix");
  const appSha = commit(appRepo, "app fix");
  git(toolRepo, "switch", "-q", "-c", "side");
  const sideSha = commit(toolRepo, "unmerged");
  git(toolRepo, "switch", "-q", "main");

  // The real wordings of the stuck cards (#83, #101, #105).
  const a = approved("lanes landed", `Landed on Lanes main (${toolSha}), pushed and live after a service restart.`);
  const b = approved("lanes on main", `On main (${toolSha}) in the Lanes repo, pushed and live (service restarted).`);
  const app = approved("app card", `On main (${appSha}), waiting for next TestFlight.`);
  const side = approved("lanes unmerged", `On Lanes main (${sideSha}), live.`);
  const landing = approved("still landing", "Landing on main.");

  const shipped = store.shipToolCards(toolRepo).map((s) => s.id);
  expect(shipped.sort()).toEqual([a, b].sort());
  expect(lane(a)).toBe("Shipped");
  expect(store.getCard(a)!.status).toBe(`Live in Lanes (${toolSha}); Lanes-tool change, no TestFlight build needed.`);
  expect(lane(b)).toBe("Shipped");
  expect(lane(app)).toBe("Approved");
  expect(lane(side)).toBe("Approved");
  expect(lane(landing)).toBe("Approved");
  // Idempotent: nothing left to move.
  expect(store.shipToolCards(toolRepo)).toEqual([]);
});
