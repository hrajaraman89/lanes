#!/usr/bin/env bun
// One-off: add the Shipping lane (Backlog → Ready → Building → Review → Shipping → Shipped). Writes the DB directly
// (LANES_DB or data/lanes.db), so it never triggers needs_session or auto-agent runs. Moves:
// - Shipped cards whose status says "On main … rides with next TestFlight" → Shipping ("On main (<sha>), waiting for next TestFlight.");
// - Review cards Hari already approved → Shipping.
// Queued resume runs on moved cards get their prompt rewritten for the new board (they stay queued).
// Usage: bun scripts/migrate-shipping-lane.ts [project=ffft] [--dry-run]
import * as store from "../src/db";
import { resumePrompt } from "../src/brief";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const key = args.find((a) => !a.startsWith("--")) ?? "ffft";
const p = store.getProject(key);
if (!p) { console.error(`no project ${key}`); process.exit(1); }

const lanes = p.lanes.some((l) => /^shipping$/i.test(l)) ? p.lanes
  : p.lanes.flatMap((l) => (/^shipped$/i.test(l) ? ["Shipping", l] : [l]));
console.log(`project ${p.key}: ${p.lanes.join(" → ")}  ⇒  ${lanes.join(" → ")}${dry ? "  (dry run)" : ""}`);

type Move = { id: number; title: string; from: string; to: string; status: string };
const moves: Move[] = [];
for (const c of store.listCards({ project: p.key })) {
  if (/^shipped$/i.test(c.lane) && /^On main\b/i.test(c.status) && /rides with next TestFlight/i.test(c.status)) {
    const sha = c.status.match(/\(([0-9a-f]{7,40})\)/i)?.[1] ?? c.status.match(/\b([0-9a-f]{7,40})\b/)?.[1];
    moves.push({ id: c.id, title: c.title, from: c.lane, to: "Shipping", status: sha ? `On main (${sha}), waiting for next TestFlight.` : c.status });
  } else if (/^review$/i.test(c.lane) && c.approved_at) {
    moves.push({ id: c.id, title: c.title, from: c.lane, to: "Shipping", status: /^On main \(/i.test(c.status) ? c.status : "Approved by Hari; landing on main." });
  }
}
console.log("| # | from | to | status | title |\n|---|---|---|---|---|");
for (const m of moves) console.log(`| ${m.id} | ${m.from} | ${m.to} | ${m.status} | ${m.title.slice(0, 60)} |`);
console.log(`${moves.length} card(s) move.`);
if (dry) process.exit(0);

const now = new Date().toISOString();
store.db.transaction(() => {
  store.db.query("UPDATE projects SET lanes = ? WHERE id = ?").run(JSON.stringify(lanes), p.id);
  for (const m of moves) {
    store.db.query("UPDATE cards SET lane = ?, status = ?, updated_at = ? WHERE id = ?").run(m.to, m.status, now, m.id);
    store.addCardEvent(m.id, "migrated", "system", { from: m.from, to: m.to, note: "Shipping lane added" });
  }
})();

const moved = new Set(moves.map((m) => m.id));
for (const a of store.db.query("SELECT * FROM agents WHERE state = 'queued' AND resume_uuid IS NOT NULL").all() as any[]) {
  if (!moved.has(a.card_id)) continue;
  const c = store.getCard(a.card_id)!;
  const what = /^On main \(/i.test(c.status)
    ? "the board gained a Shipping lane; this card is landed and now waits in Shipping for the next TestFlight build. Nothing to do unless a TestFlight push is due."
    : "he approved it (Approve), so it's now in Shipping: land it on main.";
  store.db.query("UPDATE agents SET prompt = ? WHERE id = ?").run(resumePrompt(c.id, what), a.id);
  console.log(`  rewrote queued run ${a.id} (card #${c.id})`);
}
console.log("done.");
