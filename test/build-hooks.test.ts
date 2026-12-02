// The TestFlight build hooks (`lanes building` / `lanes shipped`) and the Shipping → Approved / In Build migration.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LANES_DB ??= join(mkdtempSync(join(tmpdir(), "lanes-test-")), "lanes.db");
const store = await import("../src/db");

const repo = mkdtempSync(join(tmpdir(), "lanes-repo-"));
const git = (...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  if (!r.success) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
const commit = (msg: string) => { git("commit", "-q", "--allow-empty", "-m", msg); return git("rev-parse", "--short", "HEAD"); };

let n = 0;
/** A card approved by Hari and landed at `sha` (or still landing when sha is null). */
function landed(sha: string | null) {
  const c = store.createCard({ project: "hooks", title: `hook card ${++n}`, lane: "Review" }, "human");
  store.approveCard(c.id, "human");
  if (sha) store.updateCard(c.id, { status: `On main (${sha}), waiting for next TestFlight.` }, "claude");
  return c.id;
}
const lane = (id: number) => store.getCard(id)!.lane;

beforeAll(() => {
  git("init", "-q");
  store.upsertProject("hooks", repo);
});

describe("build hooks", () => {
  test("building moves landed Approved cards in the build to In Build; shipped moves them to Shipped", () => {
    const a = commit("a");
    const inA = landed(a);
    const stillLanding = landed(null);
    const b = commit("b");
    const later = landed(b);

    const r = store.markBuilding("hooks", "2.22.0 (104)", a);
    expect(r.moved.map((c) => c.id)).toEqual([inA]);
    expect(lane(inA)).toBe("In Build");
    expect(store.getCard(inA)!.status).toBe("In TestFlight build 2.22.0 (104), uploading.");
    expect(lane(stillLanding)).toBe("Approved");
    expect(lane(later)).toBe("Approved");

    const s = store.markShipped("hooks", "2.22.0 (104)", a);
    expect(s.moved.map((c) => c.id)).toEqual([inA]);
    expect(lane(inA)).toBe("Shipped");
    expect(store.getCard(inA)!.status).toBe("In TestFlight build 2.22.0 (104).");
    expect(lane(later)).toBe("Approved");
  });

  test("shipped without building (an older push script) still ships Approved cards", () => {
    const c = commit("c");
    const id = landed(c);
    const r = store.markShipped("hooks", "2.22.0 (105)", c);
    expect(r.moved.find((m) => m.id === id)).toEqual({ id, title: store.getCard(id)!.title, sha: c, from: "Approved" });
    expect(lane(id)).toBe("Shipped");
  });

  test("an In Build card from a failed upload is relabelled by the next build, then shipped", () => {
    const d = commit("d");
    const id = landed(d);
    store.markBuilding("hooks", "2.22.0 (106)", d);
    const e = commit("e");
    store.markBuilding("hooks", "2.22.0 (107)", e);
    expect(store.getCard(id)!.status).toBe("In TestFlight build 2.22.0 (107), uploading.");
    store.markShipped("hooks", "2.22.0 (107)", e);
    expect(lane(id)).toBe("Shipped");
  });

  test("unknown commit is a 400", () => {
    expect(() => store.markBuilding("hooks", "2.22.0 (108)", "deadbeef")).toThrow(/not found/);
  });
});

describe("Shipping lane migration", () => {
  test("renames Shipping to Approved, adds In Build, keeps cards and events, rewrites a custom playbook", () => {
    const legacy = `| **Review** | x. Approve moves the card to Shipping. y |
| **Shipping** | Approved. Hotfix check. Land it. | **The TestFlight build hook** → Shipped |
| **Shipped** | In a TestFlight build. | — |

Never move a card into Shipping, never forward out of Review, never Shipping → Shipped (push_to_testflight.py does that when it uploads a build, or \`lanes shipped --build "<version> (<build>)" --sha <sha>\`), and never skip Review.`;
    store.upsertProject("legacy", repo, ["Backlog", "Ready", "Building", "Review", "Shipping", "Shipped"]);
    store.upsertProject("legacy", repo, undefined, { playbook: legacy });
    const c = store.createCard({ project: "legacy", title: "old shipping card", lane: "Shipping" }, "human");
    expect(lane(c.id)).toBe("Shipping");
    const events = store.getCardFull(c.id)!.events.length;

    store.migrateShippingLane();
    const p = store.getProject("legacy")!;
    expect(p.lanes).toEqual(["Backlog", "Ready", "Building", "Review", "Approved", "In Build", "Shipped"]);
    expect(lane(c.id)).toBe("Approved");
    expect(store.getCardFull(c.id)!.events.length).toBe(events);
    expect(p.playbook).not.toContain("Shipping");
    expect(p.playbook).toContain("| **Approved** | Hari approved it. Hotfix check.");
    expect(p.playbook).toContain("| **In Build** |");
    expect(p.playbook).toContain("Never move a card into Approved or In Build");

    store.migrateShippingLane(); // idempotent
    expect(store.getProject("legacy")!.lanes).toEqual(p.lanes);
  });

  test("new projects get the seven default lanes", () => {
    expect(store.DEFAULT_LANES).toEqual(["Backlog", "Ready", "Building", "Review", "Approved", "In Build", "Shipped"]);
  });
});
