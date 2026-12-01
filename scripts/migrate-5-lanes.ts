#!/usr/bin/env bun
// One-off: move a project from the old eight/nine-lane board (Spec, Design, Decisions, Evidence, Approved,
// On main) to Backlog → Ready → Building → Review → Shipped. Writes the DB directly (LANES_DB or data/lanes.db),
// so it never triggers needs_session or auto-agent runs. Prints each card's from → to.
// Usage: bun scripts/migrate-5-lanes.ts [project=ffft] [--dry-run]
import * as store from "../src/db";
import { resumePrompt } from "../src/brief";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const key = args.find((a) => !a.startsWith("--")) ?? "ffft";
const p = store.getProject(key);
if (!p) { console.error(`no project ${key}`); process.exit(1); }
const NEW = store.DEFAULT_LANES;
const MAP: Record<string, string> = { spec: "Ready", design: "Ready", decisions: "Ready", evidence: "Review", approved: "Review", "on main": "Shipped" };

console.log(`project ${p.key}: ${p.lanes.join(" → ")}  ⇒  ${NEW.join(" → ")}${dry ? "  (dry run)" : ""}`);
const cards = store.listCards({ project: p.key });
const moves: { id: number; title: string; from: string; to: string; note: string }[] = [];
for (const c of cards) {
  const to = MAP[c.lane.toLowerCase()] ?? (NEW.includes(c.lane) ? c.lane : "Backlog");
  let note = "";
  if (/^approved$/i.test(c.lane)) note = "approved by Hari (flag set)";
  if (/^on main$/i.test(c.lane)) note = "status: On main, rides with next TestFlight";
  if (to === "Ready" && c.open_questions) note = `${c.open_questions} open question(s): badge`;
  if (to !== c.lane || note) moves.push({ id: c.id, title: c.title, from: c.lane, to, note });
}
for (const m of moves) console.log(`  #${m.id}  ${m.from} → ${m.to}${m.note ? `  [${m.note}]` : ""}  ${m.title.slice(0, 60)}`);
console.log(`${moves.length} card(s) change; ${cards.length - moves.length} keep their lane.`);
if (dry) process.exit(0);

const now = new Date().toISOString();
store.db.transaction(() => {
  store.db.query("UPDATE projects SET lanes = ?, session_lane = NULL WHERE id = ?").run(JSON.stringify(NEW), p.id);
  for (const m of moves) {
    const c = store.getCard(m.id)!;
    let status = c.status;
    if (/^on main$/i.test(m.from)) {
      const sha = c.status.match(/\(([0-9a-f]{7,40})\)/)?.[1] ?? c.status.match(/\b([0-9a-f]{8,40})\b/)?.[1];
      status = `On main${sha ? ` (${sha})` : ""}, rides with next TestFlight.`;
    }
    if (/^approved$/i.test(m.from)) status = "Approved by Hari; landing it.";
    store.db.query("UPDATE cards SET lane = ?, status = ?, approved_at = CASE WHEN ? THEN ? ELSE approved_at END, updated_at = ? WHERE id = ?")
      .run(m.to, status, /^approved$/i.test(m.from) ? 1 : 0, now, now, m.id);
    store.addCardEvent(m.id, "migrated", "system", { from: m.from, to: m.to, ...(m.note ? { note: m.note } : {}) });
  }
})();

// Queued resume runs carry prompts written for the old lanes: rewrite them for the new board (they stay queued;
// nothing new is started).
const queued = store.db.query("SELECT * FROM agents WHERE state = 'queued' AND resume_uuid IS NOT NULL").all() as any[];
for (const a of queued) {
  const c = store.getCard(a.card_id);
  if (!c || c.project_id !== p.id) continue;
  const lastWhat = (store.db.query("SELECT payload FROM events WHERE card_id = ? AND kind = 'agent_queued' ORDER BY id DESC LIMIT 1").get(c.id) as any)?.payload;
  const what = c.approved_at && /approved/i.test(a.reason ?? "") ? "he approved it (Approve): land it and ship it."
    : JSON.parse(lastWhat ?? "{}").what ?? "carry on with this card on the new board.";
  store.db.query("UPDATE agents SET prompt = ? WHERE id = ?").run(resumePrompt(c.id, what), a.id);
  console.log(`  rewrote queued run ${a.id} (card #${c.id}): ${what}`);
}
console.log("done.");
