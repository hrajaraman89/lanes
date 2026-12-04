// Card #117: a server-only card (cloudflare/ only, no app code) ships when its worker deploy is live, not with the
// next TestFlight build; the TestFlight hooks leave it alone. `bun test`.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lanes-test-"));
process.env.LANES_DB ??= join(dir, "lanes.db");
process.env.LANES_CLAIM_DIR ??= join(dir, "claims");
process.env.LANES_CLAUDE_BIN ??= "/usr/bin/false";

const store = await import("../src/db");
const P = "workercards";
const origin = join(dir, "origin.git");
const repo = join(dir, "app");
const toolRepo = join(dir, "tool");

const git = (r: string, ...a: string[]) => {
  const x = Bun.spawnSync(["git", "-C", r, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  if (!x.success) throw new Error(`git ${a.join(" ")}: ${x.stderr}`);
  return x.stdout.toString().trim();
};
let n = 0;
/** Commit `files` (paths) in the app repo with message `msg`; push to origin/main unless `push` is false. */
function commit(msg: string, files: string[], push = true) {
  for (const f of files) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), `${++n}`); }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", msg);
  if (push) git(repo, "push", "-q", "origin", "HEAD:main");
  return git(repo, "rev-parse", "--short=8", "HEAD");
}
const approved = (title: string, status: string) => {
  const c = store.createCard({ project: P, title, lane: "Backlog" } as any, "claude");
  store.db.query("UPDATE cards SET lane = 'Approved', status = ? WHERE id = ?").run(status, c.id);
  return c.id;
};
const live = (sha: string, v = "693498f0") => `On main (${sha}), worker live (${v}); no app change.`;
const lane = (id: number) => store.getCard(id)!.lane;

beforeAll(() => {
  Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", origin]);
  Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
  git(repo, "remote", "add", "origin", origin);
  commit("base", ["README.md"]);
  Bun.spawnSync(["git", "init", "-q", "-b", "main", toolRepo]);
  git(toolRepo, "commit", "-q", "--allow-empty", "-m", "base");
  store.upsertProject(P, repo);
});

test("workerLive parses the landing status", () => {
  expect(store.workerLive("On main (6ff0444a), worker live (693498f0); no app change.")).toEqual({ sha: "6ff0444a", version: "693498f0" });
  expect(store.workerLive("On main (6ff0444a), waiting for next TestFlight.")).toBeNull();
  expect(store.workerLive("Landing on main.")).toBeNull();
});

test("a server-only card ships via the sweep; app, unpushed and plain landed cards stay in Approved", () => {
  const server = commit("#901 Coach summary prompt tweak", ["cloudflare/src/prompts.js", "tasks/coach.html"]);
  const appSha = commit("#902 Fix the meal list", ["ffft/Views/MealList.swift", "cloudflare/src/meals.js"]);
  const local = commit("#903 Unpushed worker change", ["cloudflare/src/x.js"], false);
  git(repo, "reset", "-q", "--hard", "origin/main");

  const a = approved("server only", live(server));
  const b = approved("app change mislabelled", live(appSha));
  const c = approved("not on main", live(local));
  const d = approved("app card", `On main (${appSha}), waiting for next TestFlight.`);

  const shipped = store.shipWorkerCards();
  expect(shipped.map((s) => s.id)).toEqual([a]);
  expect(lane(a)).toBe("Shipped");
  expect(store.getCard(a)!.status).toBe(`Live on the worker (693498f0), ${server}; server-only change, no TestFlight build needed.`);
  const kinds = (store.db.query("SELECT kind, payload FROM events WHERE card_id = ? ORDER BY id").all(a) as any[]).map((e) => [e.kind, JSON.parse(e.payload)]);
  expect(kinds).toContainEqual(["lane_moved", { from: "Approved", to: "Shipped", title: "server only", via: "worker" }]);
  expect(kinds).toContainEqual(["shipped", { build: "worker 693498f0", sha: server }]);

  expect(lane(b)).toBe("Approved");
  expect(lane(c)).toBe("Approved");
  expect(lane(d)).toBe("Approved");
  const skip = (id: number) => (store.db.query("SELECT payload FROM events WHERE card_id = ? AND kind = 'worker_ship_skipped'").all(id) as any[]).map((e) => JSON.parse(e.payload).why);
  expect(skip(b)).toEqual([expect.stringContaining("ffft/Views/MealList.swift")]);
  expect(skip(c)).toEqual([expect.stringContaining("isn't on origin/main")]);
  // Idempotent, and the skip reason is logged once, not every tick.
  expect(store.shipWorkerCards()).toEqual([]);
  expect(skip(b).length).toBe(1);
});

test("an app change in an earlier commit of the same landing blocks the sweep", () => {
  commit("#904 Watch payload field", ["Shared/Payload.swift"]);
  const tip = commit("#904 Worker reads the new field", ["cloudflare/src/watch.js"]);
  // Card #904's landing includes the earlier "#904 …" commit, which touched Shared/.
  expect(store.serverOnlyWhy(repo, 904, tip)).toContain("Shared/Payload.swift");
  // For another card id only the tip commit counts, and it is server-only.
  expect(store.serverOnlyWhy(repo, 999, tip)).toBeNull();
});

test("lanes building / shipped skip a worker-live card but still take app cards and mislabelled ones", () => {
  const server = commit("#905 Worker-only fix", ["cloudflare/src/a.js"]);
  const appSha = commit("#906 App fix", ["ffft/A.swift"]);
  const w = approved("worker live", live(server, "aa11bb22"));
  const app = approved("app", `On main (${appSha}), waiting for next TestFlight.`);
  const wrong = approved("mislabelled", live(appSha));

  const r = store.markBuilding(P, "2.23.0 (35)", appSha);
  expect(r.moved.map((m) => m.id)).toEqual(expect.arrayContaining([app, wrong]));
  expect(r.moved.map((m) => m.id)).not.toContain(w);
  expect(r.kept.find((k) => k.id === w)?.why).toContain("server-only");
  expect(lane(w)).toBe("Approved");

  const s = store.markShipped(P, "2.23.0 (35)", appSha);
  expect(s.moved.map((m) => m.id)).toEqual(expect.arrayContaining([app, wrong]));
  expect(s.moved.map((m) => m.id)).not.toContain(w);
  expect(lane(w)).toBe("Approved");

  // The sweep then ships it.
  expect(store.shipWorkerCards().map((x) => x.id)).toContain(w);
  expect(lane(w)).toBe("Shipped");
});

test("the Lanes-tool sweep doesn't touch a worker-live card", () => {
  const server = commit("#907 Another worker fix", ["cloudflare/src/b.js"]);
  const id = approved("worker live 2", live(server));
  expect(store.shipToolCards(toolRepo)).toEqual([]);
  expect(lane(id)).toBe("Approved");
});
