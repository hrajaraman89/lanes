import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

export const DEFAULT_LANES = ["Backlog", "Ready", "Building", "Review", "Approved", "In Build", "Shipped"];

/** Hours an open question waits before Lanes answers it with its default (LANES_QUESTION_DEFAULT_HOURS, default 12). */
export const QUESTION_DEFAULT_HOURS = Number(process.env.LANES_QUESTION_DEFAULT_HOURS ?? 12);

export type Actor = "human" | "claude" | "system";

const path = process.env.LANES_DB ?? join(import.meta.dir, "..", "data", "lanes.db");
export const DATA_DIR = dirname(path);
export const ATTACH_DIR = join(DATA_DIR, "attachments");
mkdirSync(ATTACH_DIR, { recursive: true });
export const db = new Database(path, { create: true });
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  repo_path TEXT,
  lanes TEXT NOT NULL,            -- JSON array of lane names
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  spec TEXT NOT NULL DEFAULT '',
  lane TEXT NOT NULL,
  session_id TEXT,                -- desktop local_… id and/or CLI session UUID, space/comma separated
  status TEXT NOT NULL DEFAULT '',
  position REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  asked_by TEXT NOT NULL DEFAULT 'claude',
  text TEXT NOT NULL,
  choices TEXT,                   -- JSON array or NULL
  answer TEXT,
  answered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER REFERENCES cards(id) ON DELETE SET NULL,
  project_id INTEGER,
  kind TEXT NOT NULL,             -- lane_moved | answered | commented | created | updated | asked | linked
  actor TEXT NOT NULL,            -- human | claude
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  path TEXT NOT NULL,             -- relative to the data dir
  size INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY,
  card_id INTEGER REFERENCES cards(id) ON DELETE CASCADE, -- NULL for a group run (group_key) or a consolidation run (burst_id)
  state TEXT NOT NULL DEFAULT 'queued',
  session_uuid TEXT, pid INTEGER, log_path TEXT, reason TEXT, summary TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT, ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cards_project ON cards(project_id, lane);
CREATE INDEX IF NOT EXISTS idx_events_card ON events(card_id);
CREATE INDEX IF NOT EXISTS idx_events_actor ON events(actor, id);
CREATE INDEX IF NOT EXISTS idx_attachments_card ON attachments(card_id);
`);

// Agents: card_id became nullable (group runs and consolidation runs belong to a group / a burst, not one card).
MIGRATE_AGENTS: {
  for (const [col, def] of [["resume_uuid", "TEXT"], ["prompt", "TEXT"], ["group_key", "TEXT"], ["burst_id", "INTEGER"]]) {
    const cols = db.query("PRAGMA table_info(agents)").all() as { name: string }[];
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE agents ADD COLUMN ${col} ${def}`);
  }
  const cardCol = (db.query("PRAGMA table_info(agents)").all() as { name: string; notnull: number }[]).find((c) => c.name === "card_id");
  if (!cardCol?.notnull) break MIGRATE_AGENTS;
  const cols = "id, card_id, state, session_uuid, pid, log_path, reason, summary, created_at, started_at, ended_at, resume_uuid, prompt, group_key, burst_id";
  db.exec("PRAGMA foreign_keys = OFF");
  db.transaction(() => {
    db.exec(`CREATE TABLE agents_new (
      id INTEGER PRIMARY KEY,
      card_id INTEGER REFERENCES cards(id) ON DELETE CASCADE,
      state TEXT NOT NULL DEFAULT 'queued',
      session_uuid TEXT, pid INTEGER, log_path TEXT, reason TEXT, summary TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      started_at TEXT, ended_at TEXT, resume_uuid TEXT, prompt TEXT, group_key TEXT, burst_id INTEGER
    )`);
    db.exec(`INSERT INTO agents_new (${cols}) SELECT ${cols} FROM agents`);
    db.exec("DROP TABLE agents");
    db.exec("ALTER TABLE agents_new RENAME TO agents");
  })();
  db.exec("PRAGMA foreign_keys = ON");
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_card ON agents(card_id);
CREATE INDEX IF NOT EXISTS idx_agents_state ON agents(state);
CREATE INDEX IF NOT EXISTS idx_agents_group ON agents(group_key);`);

CREATE_SEQ: {
  db.exec("CREATE TABLE IF NOT EXISTS seq (name TEXT PRIMARY KEY, value INTEGER NOT NULL)");
  db.exec("INSERT OR IGNORE INTO seq (name, value) SELECT 'cards', COALESCE(MAX(id), 0) FROM cards");
}

// Additive migrations for databases created by earlier versions.
function addColumn(table: string, col: string, def: string) {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn("projects", "key", "TEXT");                 // short id used by the command/imports, e.g. "ffft"
addColumn("projects", "meta", "TEXT NOT NULL DEFAULT '{}'"); // {links:[{label,url}], sessions:{role: id}}
addColumn("cards", "key", "TEXT");                    // stable import key, unique per project
addColumn("cards", "branch", "TEXT");
addColumn("cards", "source", "TEXT");                 // ui | email | cli | import
addColumn("cards", "source_from", "TEXT");
addColumn("cards", "session_requested_at", "TEXT"); // set when a needs_session event was emitted
addColumn("projects", "playbook", "TEXT");           // markdown: what each lane means; null = default
addColumn("projects", "session_lane", "TEXT");       // lane where a card gets its own session; null = "Ready"
addColumn("cards", "approved_at", "TEXT");           // set when Hari taps Approve on a card in Review
addColumn("questions", "kind", "TEXT NOT NULL DEFAULT 'question'"); // question | mockup
addColumn("questions", "default_answer", "TEXT");    // applied by Lanes after QUESTION_DEFAULT_HOURS
addColumn("questions", "answered_by", "TEXT");       // human | system (default applied) | claude
addColumn("cards", "archived_at", "TEXT");           // set when Hari archives a card: hidden from the board, no agent runs
addColumn("cards", "group_key", "TEXT");             // card_groups.key: one owner session gets this card's events, no per-card agent
addColumn("cards", "feedback_resolved", "TEXT");     // TestFlight feedback card: the build it shipped in ("2.22.0 (104)")
addColumn("cards", "needs_hari", "TEXT");            // 'yes' | 'no' | NULL (undecided): does this card need Hari's Ready move and Approve?
addColumn("cards", "needs_hari_reason", "TEXT");     // why, one line (shown on the card page)
addColumn("cards", "needs_hari_by", "TEXT");         // actor that last set needs_hari: human = Hari's call, which an agent can't lower
addColumn("cards", "submitted_at", "TEXT");          // when the sender sent it: TestFlight's "Sent" time, else created_at
addColumn("cards", "burst_id", "INTEGER");           // bursts.id: the burst of feedback this Backlog card arrived in
addColumn("cards", "hold_reason", "TEXT");          // set: Lanes leaves this Backlog card for Hari (a specific pre-build need); NULL: it moves to Ready on its own
addColumn("cards", "hold_by", "TEXT");              // actor that set the hold: human = Hari's, which an agent can't clear
db.exec(`
CREATE TABLE IF NOT EXISTS bursts (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  source TEXT NOT NULL,             -- "<source>:<sender>", e.g. "testflight:someone@example.com"
  cards TEXT NOT NULL DEFAULT '[]', -- JSON array of card ids
  first_at TEXT NOT NULL,           -- earliest submission
  last_at TEXT NOT NULL,            -- newest submission
  settles_at TEXT NOT NULL,         -- last_at + LANES_SETTLE_MIN
  state TEXT NOT NULL DEFAULT 'open', -- open | consolidating | done
  summary TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at TEXT, done_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bursts_open ON bursts(project_id, source, state);
`);
addColumn("bursts", "settled_by", "TEXT");          // set when someone said "done sending": settles now, no TestFlight-poll wait, takes no new cards
db.exec(`
CREATE TABLE IF NOT EXISTS card_groups (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL DEFAULT '',
  owner_session TEXT,              -- the owner's local_… session id (and/or CLI uuid)
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_cards_group ON cards(group_key);
`);
db.exec(`
UPDATE projects SET key = name WHERE key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_key ON projects(key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_key ON cards(project_id, key) WHERE key IS NOT NULL;
`);

// Shipping split into Approved (landed, waiting for the next TestFlight) and In Build (in the build uploading now).
// Renames the lane on every project that has it, moves its cards, and rewrites a custom playbook's lane names.
// Events keep the names they were recorded with.
export function migrateShippingLane() {
  const rows = db.query("SELECT id, lanes, playbook FROM projects").all() as { id: number; lanes: string; playbook: string | null }[];
  for (const r of rows) {
    const lanes = JSON.parse(r.lanes) as string[];
    const i = lanes.findIndex((l) => l.toLowerCase() === "shipping");
    if (i < 0) continue;
    const next = [...lanes];
    next[i] = "Approved";
    if (/^shipped$/i.test(next[i + 1] ?? "") && !next.some((l) => /^in build$/i.test(l))) next.splice(i + 1, 0, "In Build");
    db.transaction(() => {
      db.query("UPDATE projects SET lanes = ?, playbook = ? WHERE id = ?").run(JSON.stringify(next), r.playbook ? migratePlaybook(r.playbook) : r.playbook, r.id);
      db.query("UPDATE cards SET lane = 'Approved' WHERE project_id = ? AND lane = ?").run(r.id, lanes[i]);
    })();
  }
}

/** A custom playbook written for the Shipping lane, rewritten for Approved → In Build → Shipped. */
export function migratePlaybook(pb: string): string {
  return pb
    .replace(/Approve moves the card to Shipping\./g, "Approve moves the card to Approved.")
    .replace(/\| \*\*Shipping\*\* \| Approved\. /g, "| **Approved** | Hari approved it. ")
    .replace(/\| \*\*The TestFlight build hook\*\* → Shipped \|\n(\| \*\*Shipped\*\* \|)/,
      "| **The TestFlight build hook** → In Build |\n" + IN_BUILD_ROW + "\n$1")
    .replace(/Never move a card into Shipping, never forward out of Review, never Shipping → Shipped \(push_to_testflight\.py does that when it uploads a build, or `lanes shipped --build "<version> \(<build>\)" --sha <sha>`\)/g, NEVER_MOVE)
    .replace(/\bShipping\b/g, "Approved");
}

const now = () => new Date().toISOString();

// ---------- projects ----------
export type Project = {
  id: number; key: string; name: string; repo_path: string | null; lanes: string[];
  playbook: string | null; session_lane: string | null;
  meta: { links?: { label: string; url: string }[]; sessions?: Record<string, string> }; created_at: string;
};
const rowToProject = (r: any): Project => ({ ...r, lanes: JSON.parse(r.lanes), meta: JSON.parse(r.meta || "{}") });

export function listProjects(): Project[] {
  return db.query("SELECT * FROM projects ORDER BY name").all().map(rowToProject);
}
/** Find by numeric id, key, or name (case-insensitive). */
export function getProject(ref: string | number): Project | null {
  const r =
    typeof ref === "number" || /^\d+$/.test(String(ref))
      ? db.query("SELECT * FROM projects WHERE id = ?").get(Number(ref))
      : db.query("SELECT * FROM projects WHERE key = ?1 COLLATE NOCASE OR name = ?1 COLLATE NOCASE ORDER BY key = ?1 DESC LIMIT 1").get(String(ref));
  return r ? rowToProject(r) : null;
}
export function upsertProject(
  ref: string, repo_path?: string | null, lanes?: string[],
  extra: { name?: string; meta?: Project["meta"]; playbook?: string | null; session_lane?: string | null } = {},
): Project {
  const existing = getProject(ref);
  if (existing) {
    db.query("UPDATE projects SET repo_path = COALESCE(?, repo_path), lanes = COALESCE(?, lanes), name = COALESCE(?, name), meta = COALESCE(?, meta) WHERE id = ?").run(
      repo_path ?? null,
      lanes ? JSON.stringify(lanes) : null,
      extra.name ?? null,
      extra.meta ? JSON.stringify(extra.meta) : null,
      existing.id,
    );
    if (extra.playbook !== undefined) db.query("UPDATE projects SET playbook = ? WHERE id = ?").run(extra.playbook || null, existing.id);
    if (extra.session_lane !== undefined) db.query("UPDATE projects SET session_lane = ? WHERE id = ?").run(extra.session_lane || null, existing.id);
    return getProject(existing.id)!;
  }
  const r = db
    .query("INSERT INTO projects (key, name, repo_path, lanes, meta) VALUES (?, ?, ?, ?, ?) RETURNING *")
    .get(ref, extra.name ?? ref, repo_path ?? null, JSON.stringify(lanes ?? DEFAULT_LANES), JSON.stringify(extra.meta ?? {}));
  return rowToProject(r);
}

// ---------- cards ----------
export type Card = {
  id: number; project_id: number; project: string; project_key: string; key: string | null; title: string; spec: string;
  lane: string; session_id: string | null; status: string; branch: string | null; source: string | null;
  source_from: string | null; session_requested_at: string | null; position: number; created_at: string; updated_at: string;
  approved_at: string | null; archived_at: string | null; open_questions: number; open_mockups: number; attachment_count: number;
  group_key: string | null; group_title: string | null; group_session: string | null; feedback_resolved: string | null;
  needs_hari: "yes" | "no" | null; needs_hari_reason: string | null; needs_hari_by: Actor | null;
  submitted_at: string | null; burst_id: number | null; hold_reason: string | null; hold_by: Actor | null; burst_state: string | null; burst_settles_at: string | null;
  agent_state?: string | null;
};
const CARD_SELECT = `
  SELECT c.*, p.name AS project, p.key AS project_key,
    (SELECT COUNT(*) FROM questions q WHERE q.card_id = c.id AND q.answer IS NULL) AS open_questions,
    (SELECT COUNT(*) FROM questions q WHERE q.card_id = c.id AND q.answer IS NULL AND q.kind = 'mockup') AS open_mockups,
    (SELECT COUNT(*) FROM attachments a WHERE a.card_id = c.id) AS attachment_count,
    (SELECT state FROM agents g WHERE g.card_id = c.id OR (c.group_key IS NOT NULL AND g.group_key = c.group_key) ORDER BY g.id DESC LIMIT 1) AS agent_state,
    cg.title AS group_title, cg.owner_session AS group_session, b.state AS burst_state, b.settles_at AS burst_settles_at
  FROM cards c JOIN projects p ON p.id = c.project_id LEFT JOIN card_groups cg ON cg.key = c.group_key LEFT JOIN bursts b ON b.id = c.burst_id`;

/** Archived cards are left out unless archived: true (then only archived cards). */
export function listCards(f: { project?: string; lane?: string; archived?: boolean } = {}): Card[] {
  const where: string[] = [f.archived ? "c.archived_at IS NOT NULL" : "c.archived_at IS NULL"];
  const args: any[] = [];
  if (f.project) {
    const p = getProject(f.project);
    if (!p) return [];
    where.push("c.project_id = ?");
    args.push(p.id);
  }
  if (f.lane) { where.push("c.lane = ? COLLATE NOCASE"); args.push(f.lane); }
  const sql = `${CARD_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.position DESC, c.updated_at DESC`;
  return db.query(sql).all(...args) as Card[];
}
export function getCard(id: number): Card | null {
  return (db.query(`${CARD_SELECT} WHERE c.id = ?`).get(id) as Card) ?? null;
}
export function getCardFull(id: number) {
  const card = getCard(id);
  if (!card) return null;
  const links = db.query("SELECT * FROM links WHERE card_id = ? ORDER BY id").all(id);
  const questions = db
    .query("SELECT * FROM questions WHERE card_id = ? ORDER BY (answer IS NOT NULL), id")
    .all(id)
    .map((q: any) => ({ ...q, choices: q.choices ? JSON.parse(q.choices) : null }));
  const events = db
    .query("SELECT * FROM events WHERE card_id = ? ORDER BY id DESC LIMIT 200")
    .all(id)
    .map(rowToEvent);
  const attachments = listAttachments(id);
  const project = getProject(card.project_id)!;
  return { ...card, lanes: project.lanes, repo_path: project.repo_path, links, questions, attachments, events, waiting: waitingReasons(card, project), burst_triage: burstTriage(card, project), evidence_since: evidenceSince(id, project), question_default_hours: QUESTION_DEFAULT_HOURS };
}

/** Old lane names that still resolve, so runs started before the five-lane board keep working. */
const LEGACY_LANES: Record<string, string> = { evidence: "Review", "on main": "Approved", shipping: "Approved" };

function resolveLane(p: Project, lane: string): string {
  const hit = p.lanes.find((l) => l.toLowerCase() === lane.toLowerCase())
    ?? p.lanes.find((l) => l === LEGACY_LANES[lane.toLowerCase()]);
  if (!hit) {
    const gone = /^(spec|design|decisions)$/i.test(lane)
      ? ` ${lane} is gone: the board is now ${p.lanes.join(" → ")}. Cards go Backlog → Ready → Building; Hari's gates are Approve / Rework in Review, mockup Approve and questions.`
      : "";
    throw new HttpError(400, `unknown lane "${lane}" for project ${p.name}; lanes: ${p.lanes.join(", ")}.${gone}`);
  }
  return hit;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

type NewCard = {
  project: string; title: string; lane?: string; spec?: string; session_id?: string; status?: string;
  key?: string; branch?: string; source?: string; source_from?: string;
};

export function createCard(input: NewCard, actor: Actor, eventKind: string | null = "created") {
  if (!input.project || !input.title) throw new HttpError(400, "project and title are required");
  const p = getProject(input.project) ?? upsertProject(input.project);
  const lane = resolveLane(p, input.lane ?? p.lanes[0]);
  return db.transaction(() => {
    const r: any = db
      .query(
        `INSERT INTO cards (id, project_id, title, spec, lane, session_id, status, key, branch, source, source_from, position)
         VALUES (MAX((SELECT value FROM seq WHERE name = 'cards'), (SELECT COALESCE(MAX(id), 0) FROM cards)) + 1,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM cards)) RETURNING id`,
      )
      .get(
        p.id, input.title, input.spec ?? "", lane, input.session_id ?? null, input.status ?? "",
        input.key ?? null, input.branch ?? null, input.source ?? null, input.source_from ?? null,
      );
    db.query("UPDATE seq SET value = MAX(value, ?) WHERE name = 'cards'").run(r.id);
    if (eventKind) addEvent(r.id, eventKind, actor, { title: input.title, lane, ...(input.source ? { source: input.source } : {}), ...(input.source_from ? { from: input.source_from } : {}) });
    // eventKind null = the caller emits its own events (and requests a session) afterwards.
    if (eventKind && input.source !== "import") maybeRequestSession(r.id, actor, "created");
    return getCard(r.id)!;
  })();
}

export function updateCard(
  id: number,
  patch: {
    lane?: string; status?: string; session_id?: string; spec?: string; title?: string; branch?: string; position?: number;
    needs_hari?: string | null; needs_hari_reason?: string | null; hold?: string | null;
  },
  actor: Actor,
  opts: { fromImport?: boolean; burstRun?: number | null } = {},
) {
  const card = getCard(id);
  if (!card) throw new HttpError(404, `card ${id} not found`);
  if (card.archived_at && actor === "claude" && !opts.fromImport)
    throw new HttpError(409, `card ${id} was archived by Hari (${card.status}). Leave it alone and stop.`);
  const p = getProject(card.project_id)!;
  if (patch.session_id !== undefined) patch.session_id = String(patch.session_id).trim() || (null as any);
  const needs = patch.needs_hari !== undefined ? checkNeedsHari(card, patch.needs_hari, actor) : undefined;
  return db.transaction(() => {
    const changed: Record<string, unknown> = {};
    // Set needs_hari before a lane move in the same call, so the move sees it (an agent's "no" + Backlog → Ready).
    if (needs !== undefined && needs !== card.needs_hari) {
      db.query("UPDATE cards SET needs_hari = ?, needs_hari_by = ? WHERE id = ?").run(needs, needs === null ? null : actor, id);
      changed.needs_hari = needs;
    } else if (needs !== undefined && needs === "yes" && actor === "human" && card.needs_hari_by !== "human") {
      db.query("UPDATE cards SET needs_hari_by = 'human' WHERE id = ?").run(id); // Hari confirms an agent's "yes": now it's his
    }
    if (patch.needs_hari_reason !== undefined) {
      const why = String(patch.needs_hari_reason ?? "").trim() || null;
      if (why !== card.needs_hari_reason) {
        db.query("UPDATE cards SET needs_hari_reason = ? WHERE id = ?").run(why, id);
        changed.needs_hari_reason = why;
      }
    }
    if (patch.hold !== undefined) {
      const why = String(patch.hold ?? "").trim() || null;
      if (!why && card.hold_by === "human" && actor !== "human")
        throw new HttpError(403, `Hari held card ${id} ("${card.hold_reason}"): an agent can't release it. Leave it and stop.`);
      if (why !== card.hold_reason) {
        db.query("UPDATE cards SET hold_reason = ?, hold_by = ? WHERE id = ?").run(why, why ? actor : null, id);
        changed.hold = why;
      }
    }
    if (patch.lane !== undefined) {
      const lane = resolveLane(p, patch.lane);
      if (lane !== card.lane) {
        if (actor === "claude") checkBurstGate(card, p, lane, opts.burstRun ?? null);
        if (actor === "claude") checkGates(card, p, lane, patch.status);
        if (actor === "claude") checkHariGates(card, p, lane);
        if (actor === "claude" && isLane(p, lane, REVIEW)) checkEvidenceGate(card, p, patch.status);
        db.query("UPDATE cards SET lane = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards) WHERE id = ?").run(lane, id);
        // Hari's Approve covers the build he reviewed: going back before Review clears it.
        if (laneIdx(p, REVIEW) >= 0 && laneIdx(p, lane) < laneIdx(p, REVIEW)) db.query("UPDATE cards SET approved_at = NULL WHERE id = ?").run(id);
        addEvent(id, "lane_moved", actor, { from: card.lane, to: lane, title: card.title });
        // Hari's move makes the old status stale ("Move to Building to start", other cards' states): replace it with a
        // neutral one right away. The card's agent overwrites it when it resumes.
        // An agent's move leaves the status alone unless it passes one (it owns the card's status).
        if (actor === "human" && patch.status === undefined) patch.status = movedStatus(card, p, lane);
      }
    }
    for (const k of ["status", "session_id", "spec", "title", "branch", "position"] as const) {
      if (patch[k] !== undefined && patch[k] !== (card as any)[k]) {
        db.query(`UPDATE cards SET ${k} = ? WHERE id = ?`).run(patch[k] as any, id);
        changed[k] = k === "spec" ? `${String(patch[k]).length} chars` : patch[k];
      }
    }
    if (Object.keys(changed).length && !(Object.keys(changed).length === 1 && "position" in changed)) {
      addEvent(id, "updated", actor, changed);
    }
    if ("session_id" in changed && !changed.session_id) db.query("UPDATE cards SET session_requested_at = NULL WHERE id = ?").run(id);
    db.query("UPDATE cards SET updated_at = ? WHERE id = ?").run(now(), id);
    if (patch.lane !== undefined && !opts.fromImport) maybeRequestSession(id, actor, "lane_moved");
    return getCard(id)!;
  })();
}

// ---------- "Needs Hari?" ----------
/**
 * Validates a needs_hari write and returns the value to store ('yes' | 'no' | null). Agents decide it at triage and
 * re-check it at Review; Hari can set it too (the card page's "Hold for me" sets 'yes'). Once Hari has set 'yes',
 * an agent may not lower it ('no' or clearing it); an agent may always raise it to 'yes'.
 */
function checkNeedsHari(card: Card, value: unknown, actor: Actor): "yes" | "no" | null {
  const v = value === null ? "" : String(value).trim().toLowerCase();
  const next = v === "" || v === "null" || v === "none" ? null : v === "yes" || v === "no" ? v : undefined;
  if (next === undefined) throw new HttpError(400, `needs_hari is "yes" or "no" (or empty to clear), not "${value}"`);
  if (actor !== "human" && card.needs_hari === "yes" && card.needs_hari_by === "human" && next !== "yes")
    throw new HttpError(403, `Hari set card ${card.id} to need him ("Hold for me"${card.needs_hari_reason ? `: ${card.needs_hari_reason}` : ""}). ` +
      `An agent can't change that back: leave needs_hari at yes, wait for his Approve in ${REVIEW} and stop.`);
  return next;
}

// ---------- lane names ----------
const REVIEW = "Review";
const APPROVED = "Approved";
const IN_BUILD = "In Build";
const laneIdx = (p: Project, name: string) => p.lanes.findIndex((l) => l.toLowerCase() === name.toLowerCase());
const isLane = (p: Project, lane: string, name: string) => lane.toLowerCase() === name.toLowerCase() && laneIdx(p, name) >= 0;

// ---------- the evidence gate (moving into Review) ----------
/** The lane a card is built in before Review: "Building" by name, else the lane just before Review. */
function buildLaneOf(p: Project): string | undefined {
  const i = laneIdx(p, REVIEW);
  return p.lanes.find((l) => l.toLowerCase() === "building") ?? (i > 0 ? p.lanes[i - 1] : undefined);
}

/** When the card last entered its build lane: evidence attached after this is the evidence for this build. */
export function evidenceSince(cardId: number, p: Project): string | null {
  const build = buildLaneOf(p);
  if (!build) return null;
  const r = db.query("SELECT created_at FROM events WHERE card_id = ? AND kind = 'lane_moved' AND json_extract(payload, '$.to') = ? ORDER BY id DESC LIMIT 1")
    .get(cardId, build) as { created_at: string } | null;
  return r?.created_at ?? null;
}

/**
 * An agent may move a card into Review only with a screenshot attached during this build, or with a status
 * that starts "No screenshot:" and says why (a change with nothing visible to show). Hari's moves aren't gated.
 */
function hasEvidence(card: Card, p: Project, status?: string): boolean {
  const s = (status ?? card.status ?? "").trim();
  if (/^no screenshot:/i.test(s)) return true;
  const since = evidenceSince(card.id, p) ?? "";
  return !!db.query("SELECT 1 FROM attachments WHERE card_id = ? AND mime LIKE 'image/%' AND created_at >= ? LIMIT 1").get(card.id, since);
}

function checkEvidenceGate(card: Card, p: Project, status?: string) {
  if (hasEvidence(card, p, status)) return;
  throw new HttpError(409,
    `card ${card.id} can't move to ${REVIEW}: no screenshot attached since it entered ${buildLaneOf(p) ?? "building"}. ` +
    `Capture the changed screen with a UI test that saves a PNG, run it with ./run_ui_test.sh, then \`lanes attach ${card.id} <png>\`. ` +
    `A launch or home screen isn't evidence. If the change has nothing visible, or the state can't be reached in the simulator even with a test-only launch-argument override, move it with --status "No screenshot: <why>. <what the tests show; what to check on device>". ` +
    `If you can't capture it, leave it in ${buildLaneOf(p) ?? "building"} with --status "Blocked: <why>".`);
}

// ---------- Hari's gates (enforced for actor=claude) ----------
/**
 * Agents (the orchestrator, a card's agent) move cards through the lanes: Backlog → Ready → Building → Review.
 * Lanes keeps only the gates where Hari is explicitly needed. For actor=claude:
 * - never forward out of Review (his Approve moves the card to Approved; moving back to Building is fine);
 * - never into Approved (only Approve puts a card there), never into In Build or Approved/In Build → Shipped
 *   (only the TestFlight build hooks: `lanes building` before the upload, `lanes shipped` after it);
 * - nothing reaches Shipped without passing Review, except a no-change close ("Closed: …" status);
 * - into Review only with evidence (checkEvidenceGate), no forward move past an open question without a default,
 *   and no move into Building or later while a mockup waits for his Approve (checkHariGates).
 * Projects without these lane names aren't gated.
 */
function checkGates(card: Card, p: Project, to: string, status?: string) {
  const from = card.lane;
  const last = p.lanes[p.lanes.length - 1];
  const r = laneIdx(p, REVIEW);
  const ap = laneIdx(p, APPROVED);
  const s = (status ?? card.status ?? "").trim();
  const noChangeClose = to === last && /^closed:/i.test(s);
  if (r < 0) return;
  const toIdx = laneIdx(p, to);
  if (from === p.lanes[r] && toIdx > r)
    throw new HttpError(403, `${REVIEW} → ${to} is Hari's Approve button (it moves the card to ${ap >= 0 ? APPROVED : to} itself). Leave card ${card.id} in ${REVIEW} and stop.`);
  const hooks = `push_to_testflight.py moves it: \`lanes building\` when the archive/upload starts (→ ${IN_BUILD}), \`lanes shipped\` after the upload (→ ${last}).`;
  if (isLane(p, to, IN_BUILD))
    throw new HttpError(403, `Only the TestFlight build hook moves a card into ${IN_BUILD}: ${hooks} ` +
      `Leave card ${card.id} in ${card.lane}${isLane(p, card.lane, APPROVED) ? ` with --status "On main (<sha>), waiting for next TestFlight."` : ""} and stop.`);
  if ((ap >= 0 && isLane(p, from, APPROVED) || isLane(p, from, IN_BUILD)) && to === last)
    throw new HttpError(403, `${from} → ${to} happens only when a TestFlight build containing the card is uploaded: ${hooks} ` +
      `Leave card ${card.id} in ${from}${isLane(p, from, APPROVED) ? ` with --status "On main (<sha>), waiting for next TestFlight."` : ""} and stop.`);
  if (ap >= 0 && isLane(p, to, APPROVED))
    throw new HttpError(403, `Only Hari's Approve moves a card into ${APPROVED}. Move it to ${REVIEW} with its evidence and stop.`);
  if (to !== last) return;
  if (laneIdx(p, from) < r) {
    if (noChangeClose) return;
    throw new HttpError(403, `${from} → ${to} skips ${REVIEW}. Every code change, test-only included, goes to ${REVIEW} with its evidence and waits for Hari's Approve. ` +
      `Only a card closed with no change at all may go straight to ${to}: --status "Closed: no change needed (<why>)."`);
  }
}

/** Hari's open gates on the card itself: a mockup waiting for his Approve, a question with no default. */
function checkHariGates(card: Card, p: Project, to: string) {
  const forward = laneIdx(p, to) > laneIdx(p, card.lane);
  if (!forward || to === p.lanes[p.lanes.length - 1]) return; // moving back, or a no-change close
  const build = buildLaneOf(p);
  if (card.open_mockups && build && laneIdx(p, to) >= laneIdx(p, build))
    throw new HttpError(409, `card ${card.id} has a mockup waiting for Hari's Approve: no app code until he approves it, so it can't move to ${to} yet. Leave it in ${card.lane} and stop.`);
  const blocking = db.query("SELECT id, text FROM questions WHERE card_id = ? AND answer IS NULL AND kind = 'question' AND (default_answer IS NULL OR default_answer = '')").all(card.id) as { id: number; text: string }[];
  if (blocking.length)
    throw new HttpError(409, `card ${card.id} has ${blocking.length} open question${blocking.length > 1 ? "s" : ""} with no default (Q${blocking.map((q) => q.id).join(", Q")}): it waits for Hari's answer before moving to ${to}. Leave it in ${card.lane} and stop.`);
}

// ---------- status on Hari's lane moves ----------
/** The status a human lane move leaves on the card until its agent writes a fresh one. */
function movedStatus(card: Card, p: Project, to: string): string {
  const auto = !!(p.meta as any).auto_agent?.enabled;
  // A grouped card has no agent of its own: the group's owner session gets the move through `lanes wait --group`.
  if (card.group_key) return `Moved to ${to} by Hari; group ${card.group_key} ${groupLanesOwned(card.group_key) ? "agent notified" : "owner notified"}.`;
  if (auto && isLane(p, to, "Ready")) return "Moved to Ready by Hari; agent starting.";
  const agent = db.query("SELECT 1 FROM agents WHERE card_id = ? AND session_uuid IS NOT NULL LIMIT 1").get(card.id);
  const resuming = auto && agent && !/^backlog$/i.test(to) && laneIdx(p, to) !== p.lanes.length - 1;
  return `Moved to ${to} by Hari${resuming ? "; agent resuming." : "."}`;
}

// ---------- Hari's buttons on a card in Review ----------
function reviewCard(id: number) {
  const card = getCard(id);
  if (!card) throw new HttpError(404, `card ${id} not found`);
  const p = getProject(card.project_id)!;
  if (!isLane(p, card.lane, REVIEW)) throw new HttpError(409, `card ${id} is in ${card.lane}, not ${REVIEW}`);
  return { card, p };
}

/** The status a card entered Review with (the move's own --status), if it was set in the same call. */
function reviewEntryStatus(cardId: number, p: Project): string | null {
  const moved = db.query("SELECT id FROM events WHERE card_id = ? AND kind = 'lane_moved' AND json_extract(payload, '$.to') = ? ORDER BY id DESC LIMIT 1")
    .get(cardId, p.lanes[laneIdx(p, REVIEW)]) as { id: number } | null;
  if (!moved) return null;
  const r = db.query("SELECT json_extract(payload, '$.status') AS s FROM events WHERE card_id = ? AND kind = 'updated' AND id > ? AND json_extract(payload, '$.status') IS NOT NULL ORDER BY id LIMIT 1")
    .get(cardId, moved.id) as { s: string | null } | null;
  return r?.s ?? null;
}

/**
 * Why an agent (actor=claude) may not approve this card itself, or null when it may: the card is in Review,
 * needs_hari is 'no', it has this build's screenshot or entered Review with "No screenshot: …", and no question or
 * mockup is open. Anything else waits for Hari's Approve.
 */
export function autoApproveBlocker(card: Card, p: Project): string | null {
  if (!isLane(p, card.lane, REVIEW)) return `card ${card.id} is in ${card.lane}, not ${REVIEW}`;
  if (card.needs_hari !== "no")
    return `card ${card.id} needs Hari (needs_hari is ${card.needs_hari ?? "unset"}${card.needs_hari_reason ? `: ${card.needs_hari_reason}` : ""}): wait for his Approve`;
  if (card.open_mockups) return `card ${card.id} has a mockup waiting for Hari: needs Hari, wait for his Approve`;
  if (card.open_questions) return `card ${card.id} has ${card.open_questions} open question${card.open_questions > 1 ? "s" : ""}: needs Hari, wait for his answers and his Approve`;
  if (!hasEvidence(card, p) && !/^no screenshot:/i.test(reviewEntryStatus(card.id, p) ?? ""))
    return `card ${card.id} has no screenshot attached since it entered ${buildLaneOf(p) ?? "building"} and didn't enter ${REVIEW} with "No screenshot: …": needs Hari, wait for his Approve`;
  return null;
}

/**
 * Approve: Lanes moves the card to Approved right away (so an approved card never sits in Review); the agent lands it.
 * actor=human is Hari's button. actor=claude is the auto-approve of a card that doesn't need Hari (autoApproveBlocker).
 */
export function approveCard(id: number, actor: Actor) {
  const { card, p } = reviewCard(id);
  const auto = actor !== "human";
  if (auto) {
    const why = autoApproveBlocker(card, p);
    if (why) throw new HttpError(403, `Only Hari can approve this card: ${why}. Leave it in ${REVIEW} and stop.`);
  }
  const reason = (card.needs_hari_reason ?? "").trim() || "pointed fix with screenshot evidence";
  const status = auto ? `Auto-approved (doesn't need Hari): ${reason.replace(/[.;\s]+$/, "")}; landing on main.` : "Approved by Hari; landing on main.";
  const to = p.lanes[laneIdx(p, APPROVED)] ?? null;
  db.transaction(() => {
    db.query("UPDATE cards SET approved_at = COALESCE(approved_at, ?), status = ?, updated_at = ? WHERE id = ?").run(now(), status, now(), id);
    if (to) {
      db.query("UPDATE cards SET lane = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards) WHERE id = ?").run(to, id);
      // The move is recorded as system (it's part of the Approve); the approved event is his and wakes the agent.
      addEvent(id, "lane_moved", "system", { from: card.lane, to, title: card.title, via: "approve" });
    }
    addEvent(id, "approved", actor, { title: card.title, ...(to ? { to } : {}), ...(auto ? { auto: true, reason } : {}) });
  })();
  return getCard(id)!;
}

// ---------- the TestFlight build hooks (Approved → In Build → Shipped) ----------
/** The sha in an "On main (<sha>) …" status, or null while the card is still landing. */
export function onMainSha(status: string): string | null {
  return status.match(/^On main \(([0-9a-f]{7,40})\)/i)?.[1] ?? null;
}

/** The landed sha of a card: its "On main (<sha>)" status, else the one `lanes building` recorded when it entered In Build. */
function landedSha(c: Card): string | null {
  const s = onMainSha(c.status);
  if (s) return s;
  const r = db.query("SELECT json_extract(payload, '$.sha') AS sha FROM events WHERE card_id = ? AND kind = 'in_build' ORDER BY id DESC LIMIT 1").get(c.id) as { sha: string | null } | null;
  return r?.sha ?? null;
}

/** Project, build label and the build's commit for a hook call. Without `sha`, the build's tag (v<version>-<build>) is used. */
function buildHookSetup(projectRef: string, build: string, sha?: string | null) {
  const p = getProject(projectRef);
  if (!p) throw new HttpError(404, `project ${projectRef} not found`);
  const label = build.trim();
  if (!label) throw new HttpError(400, 'build is required, e.g. "2.22.0 (31)"');
  if (!p.repo_path) throw new HttpError(400, `project ${p.key} has no repo path`);
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", p.repo_path!, ...a], { timeout: 10_000 });
  let buildSha = String(sha ?? "").trim();
  if (!buildSha) {
    const m = label.match(/^(\d+(?:\.\d+)*)\s*\((\d+)\)$/);
    const tag = m ? `v${m[1]}-${m[2]}` : "";
    const r = tag ? git("rev-parse", "--verify", "-q", `${tag}^{commit}`) : null;
    buildSha = r?.success ? r.stdout.toString().trim() : "";
    if (!buildSha) throw new HttpError(400, `no --sha given and no tag ${tag || "v<version>-<build>"} in ${p.repo_path}: pass the build's commit with --sha`);
  }
  if (!git("cat-file", "-e", `${buildSha}^{commit}`).success) git("fetch", "-q", "origin");
  if (!git("cat-file", "-e", `${buildSha}^{commit}`).success) throw new HttpError(400, `commit ${buildSha} not found in ${p.repo_path}`);
  const inBuild = (cs: string) => git("merge-base", "--is-ancestor", cs, buildSha).success;
  return { p, label, buildSha, inBuild };
}

// ---------- Lanes-tool cards: no TestFlight ever ships them ----------
/** The Lanes repo itself (this server's checkout); a card whose change landed here never appears in an app build. */
export const TOOL_REPO = process.env.LANES_TOOL_REPO ?? join(import.meta.dir, "..");

/**
 * Approved cards whose change landed in the Lanes repo, not the project's app repo, close to Shipped on their own
 * (card #108: they used to sit in Approved forever, since only the TestFlight `shipped` hook moves cards there and it
 * only sees app commits). A card qualifies when a "(<sha>)" in its status is on the Lanes repo's main and is not a
 * commit in the project's repo. Recorded as actor=system. Runs every agent tick.
 */
export function shipToolCards(toolRepo = TOOL_REPO): { id: number; sha: string }[] {
  const shipped: { id: number; sha: string }[] = [];
  const git = (repo: string, ...a: string[]) => Bun.spawnSync(["git", "-C", repo, ...a], { timeout: 10_000 }).success;
  for (const p of listProjects()) {
    const ap = laneIdx(p, APPROVED);
    if (ap < 0 || !p.repo_path) continue;
    const last = p.lanes[p.lanes.length - 1];
    for (const c of listCards({ project: p.key, lane: p.lanes[ap] })) {
      const shas = [...(c.status ?? "").matchAll(/\(([0-9a-f]{7,40})\)/gi)].map((m) => m[1]);
      const sha = shas.find((s) => !git(p.repo_path!, "cat-file", "-e", `${s}^{commit}`) &&
        git(toolRepo, "cat-file", "-e", `${s}^{commit}`) && git(toolRepo, "merge-base", "--is-ancestor", s, "main"));
      if (!sha) continue;
      db.transaction(() => {
        db.query("UPDATE cards SET lane = ?, status = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards), updated_at = ? WHERE id = ?")
          .run(last, `Live in Lanes (${sha}); Lanes-tool change, no TestFlight build needed.`, now(), c.id);
        addEvent(c.id, "lane_moved", "system", { from: c.lane, to: last, title: c.title, via: "lanes-tool" });
        addEvent(c.id, "shipped", "system", { build: "Lanes", sha });
      })();
      shipped.push({ id: c.id, sha });
    }
  }
  return shipped;
}

// ---------- Server-only cards: shipped when their worker deploy is live (card #117) ----------
/** The sha and worker version in an "On main (<sha>), worker live (<version>)" status, else null. */
export function workerLive(status: string | null | undefined): { sha: string; version: string } | null {
  const m = (status ?? "").match(/^On main \(([0-9a-f]{7,40})\),\s*worker live \(([^)\s]+)\)/i);
  return m ? { sha: m[1], version: m[2] } : null;
}

/** Paths no app build compiles or bundles. A server-only change touches only these. */
const NON_APP_PATHS = [/^cloudflare\//, /^tasks\//, /^docs-for-md\//, /^docs\//, /^scripts\//, /^\.claude\//, /^\.github\//, /^[^/]+\.(md|txt)$/, /^\.gitignore$/];
export const isNonAppPath = (f: string) => NON_APP_PATHS.some((r) => r.test(f));

const lastFetch = new Map<string, number>();
/**
 * Why a worker-live card can't skip TestFlight, or null when it can: its sha must be on the project repo's
 * origin/main, and its landing (the sha itself plus every earlier "#<card id> …" commit up to it) must touch
 * only non-app paths. A mislabelled card fails here and ships with a TestFlight build like any other.
 */
export function serverOnlyWhy(repo: string, cardId: number, sha: string): string | null {
  const run = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, ...a], { timeout: 10_000 });
  const onMain = () => run("merge-base", "--is-ancestor", sha, "origin/main").success;
  if (!onMain()) {
    // Fetch at most every 5 min per repo, so a stuck card doesn't hit the network every tick.
    if (Date.now() - (lastFetch.get(repo) ?? 0) > 5 * 60_000) { lastFetch.set(repo, Date.now()); run("fetch", "-q", "origin"); }
    if (!onMain()) return `${sha} isn't on origin/main`;
  }
  const full = run("rev-parse", `${sha}^{commit}`).stdout.toString().trim();
  const log = run("log", "-n", "200", "--format=%H %s", sha);
  if (!full || !log.success) return `can't read the history of ${sha}`;
  const commits = log.stdout.toString().split("\n").filter(Boolean).map((l) => {
    const i = l.indexOf(" ");
    return { h: l.slice(0, i), s: l.slice(i + 1) };
  }).filter((c) => c.h === full || c.s.startsWith(`#${cardId} `)).map((c) => c.h);
  const app = new Set<string>();
  for (const h of commits) {
    const d = run("diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--root", h);
    if (!d.success) return `can't list the files ${h.slice(0, 8)} changed`;
    for (const f of d.stdout.toString().split("\n").filter(Boolean)) if (!isNonAppPath(f)) app.add(f);
  }
  if (app.size) return `the landing touches app paths (${[...app].slice(0, 3).join(", ")}${app.size > 3 ? ", …" : ""})`;
  return null;
}

const workerSkipLogged = new Map<number, string>();
/**
 * Approved cards whose server-only change is live on the worker ("On main (<sha>), worker live (<version>)")
 * close to Shipped on their own; no TestFlight build is needed (card #117, like shipToolCards for #108).
 * A card failing serverOnlyWhy stays in Approved and ships with the next TestFlight build; the reason is logged
 * once (console and a system event). Recorded as actor=system. Runs every agent tick.
 */
export function shipWorkerCards(): { id: number; sha: string; version: string }[] {
  const shipped: { id: number; sha: string; version: string }[] = [];
  for (const p of listProjects()) {
    const ap = laneIdx(p, APPROVED);
    if (ap < 0 || !p.repo_path) continue;
    const last = p.lanes[p.lanes.length - 1];
    for (const c of listCards({ project: p.key, lane: p.lanes[ap] })) {
      const w = workerLive(c.status);
      if (!w) continue;
      const why = serverOnlyWhy(p.repo_path, c.id, w.sha);
      if (why) {
        if (workerSkipLogged.get(c.id) !== why) {
          workerSkipLogged.set(c.id, why);
          console.log(`worker card #${c.id} not shipped: ${why}; it ships with the next TestFlight build`);
          addEvent(c.id, "worker_ship_skipped", "system", { sha: w.sha, version: w.version, why });
        }
        continue;
      }
      db.transaction(() => {
        db.query("UPDATE cards SET lane = ?, status = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards), updated_at = ? WHERE id = ?")
          .run(last, `Live on the worker (${w.version}), ${w.sha}; server-only change, no TestFlight build needed.`, now(), c.id);
        addEvent(c.id, "lane_moved", "system", { from: c.lane, to: last, title: c.title, via: "worker" });
        addEvent(c.id, "shipped", "system", { build: `worker ${w.version}`, sha: w.sha });
      })();
      workerSkipLogged.delete(c.id);
      shipped.push({ id: c.id, sha: w.sha, version: w.version });
    }
  }
  return shipped;
}

// ---------- TestFlight feedback cards: resolved once the fix is in an uploaded build ----------
/** The App Store Connect submission behind a card the TestFlight import made (key tf-shot-<id> / tf-crash-<id>). */
export function feedbackOf(key: string | null | undefined): { id: string; type: "betaFeedbackScreenshotSubmissions" | "betaFeedbackCrashSubmissions" } | null {
  const m = (key ?? "").match(/^tf-(shot|crash)-(.+)$/);
  if (!m) return null;
  return { id: m[2], type: m[1] === "shot" ? "betaFeedbackScreenshotSubmissions" : "betaFeedbackCrashSubmissions" };
}

/** What `lanes shipped` does to App Store Connect feedback: "off" (default, never touched) or "delete" (Hari's opt-in). */
export function resolveFeedbackMode(p: Project): "off" | "delete" {
  return (p.meta as any).resolve_feedback === "delete" ? "delete" : "off";
}

export function setResolveFeedback(ref: string, mode: string) {
  const p = getProject(ref);
  if (!p) throw new HttpError(404, `project ${ref} not found`);
  if (mode !== "off" && mode !== "delete") throw new HttpError(400, `resolve-feedback is "off" or "delete", not "${mode}"`);
  const { resolve_feedback: _old, ...rest } = p.meta as any;
  upsertProject(p.key, undefined, undefined, { meta: (mode === "delete" ? { ...rest, resolve_feedback: "delete" } : rest) as any });
  return { project: p.key, resolve_feedback: mode };
}

/**
 * Marks a TestFlight-feedback card resolved in `build` (an uploaded build): sets the "Resolved in TestFlight …" marker
 * and logs it on the card (actor=system, so no agent wakes). Idempotent per build. Returns false for other cards.
 */
export function markFeedbackResolved(cardId: number, build: string): boolean {
  const c = getCard(cardId);
  const fb = feedbackOf(c?.key);
  if (!c || !fb || c.feedback_resolved === build) return false;
  const p = getProject(c.project_id)!;
  const asc = resolveFeedbackMode(p) === "delete"
    ? "Lanes is deleting the submission in App Store Connect (project setting resolve_feedback=delete)."
    : "App Store Connect has no resolved state for beta feedback (only delete), so it's left there untouched.";
  db.transaction(() => {
    db.query("UPDATE cards SET feedback_resolved = ?, updated_at = ? WHERE id = ?").run(build, now(), cardId);
    addEvent(cardId, "feedback_resolved", "system", { build, feedback_id: fb.id, feedback_type: fb.type });
    addEvent(cardId, "commented", "system", { text: `Resolved in TestFlight ${build}: this TestFlight feedback (${fb.id}) is fixed in that build. ${asc}` });
  })();
  return true;
}

type HookResult = {
  project: string; build: string; build_sha: string;
  moved: { id: number; title: string; sha: string; from: string }[]; kept: { id: number; title: string; why: string; lane: string }[];
  feedback?: { id: number; feedback_id: string; feedback_type: string }[];
};

function runBuildHook(
  projectRef: string, build: string, sha: string | null | undefined, fromLanes: string[], toLane: (p: Project) => string | undefined,
  status: (label: string) => string, kind: string,
): HookResult {
  const { p, label, buildSha, inBuild } = buildHookSetup(projectRef, build, sha);
  const to = toLane(p);
  const from = fromLanes.map((l) => p.lanes[laneIdx(p, l)]).filter(Boolean) as string[];
  if (!to || !from.length) throw new HttpError(400, `project ${p.key} has no ${fromLanes.join("/")} → ${to ?? "?"} lanes (lanes: ${p.lanes.join(", ")})`);
  const moved: HookResult["moved"] = [];
  const kept: HookResult["kept"] = [];
  const st = status(label);
  // Snapshot first: a card moved Approved → In Build mustn't be visited again as an In Build card.
  const cards = from.flatMap((lane) => listCards({ project: p.key, lane }).map((c) => ({ c, lane })));
  for (const { c, lane } of cards) {
    const cs = landedSha(c);
    if (!cs) { kept.push({ id: c.id, title: c.title, lane, why: "not on main yet (status has no \"On main (<sha>)\")" }); continue; }
    if (!inBuild(cs)) { kept.push({ id: c.id, title: c.title, lane, why: `${cs} isn't in this build` }); continue; }
    // A server-only Approved card ships via shipWorkerCards, not with this build (card #117).
    const w = isLane(p, lane, APPROVED) ? workerLive(c.status) : null;
    if (w && !serverOnlyWhy(p.repo_path!, c.id, w.sha)) {
      kept.push({ id: c.id, title: c.title, lane, why: `server-only, live on the worker (${w.version}); no TestFlight build needed` });
      continue;
    }
    db.transaction(() => {
      db.query("UPDATE cards SET lane = ?, status = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards), updated_at = ? WHERE id = ?")
        .run(to, st, now(), c.id);
      if (lane !== to) addEvent(c.id, "lane_moved", "system", { from: lane, to, title: c.title, via: "testflight", build: label });
      addEvent(c.id, kind, "system", { build: label, sha: cs, build_sha: buildSha });
    })();
    moved.push({ id: c.id, title: c.title, sha: cs, from: lane });
  }
  return { project: p.key, build: label, build_sha: buildSha, moved, kept };
}

/**
 * A TestFlight build is being archived/uploaded (push_to_testflight.py calls `lanes building` before it starts):
 * every Approved card whose "On main (<sha>)" commit is in the build's commit moves to In Build with
 * "In TestFlight build <build>, uploading." In Build cards from an earlier attempt that never uploaded are
 * relabelled with this build. Recorded as actor=system.
 */
export function markBuilding(projectRef: string, build: string, sha?: string | null) {
  return runBuildHook(projectRef, build, sha, [APPROVED, IN_BUILD], (p) => p.lanes[laneIdx(p, IN_BUILD)],
    (l) => `In TestFlight build ${l}, uploading.`, "in_build");
}

/**
 * A TestFlight build was uploaded: every In Build or Approved card whose landed commit is in the build moves to
 * Shipped with "In TestFlight build <build>." (Approved too, so builds made without `lanes building` still ship
 * their cards.) Recorded as actor=system. Cards still landing, or landed after the build's commit, stay put.
 */
export function markShipped(projectRef: string, build: string, sha?: string | null) {
  const r = runBuildHook(projectRef, build, sha, [IN_BUILD, APPROVED], (p) => p.lanes[p.lanes.length - 1],
    (l) => `In TestFlight build ${l}.`, "shipped");
  // TestFlight feedback the build fixes: resolved now that it's uploaded (never at Approve or In Build). Best-effort.
  r.feedback = [];
  for (const m of r.moved) {
    try {
      if (!markFeedbackResolved(m.id, r.build)) continue;
      const fb = feedbackOf(getCard(m.id)!.key)!;
      r.feedback.push({ id: m.id, feedback_id: fb.id, feedback_type: fb.type });
    } catch (e) { console.error(`feedback marker for #${m.id} failed:`, e); }
  }
  return r;
}

// ---------- TestFlight push stages (the live status strip) ----------
//
// A push to TestFlight moves through stages: bump → waiting-for-build-lane → archive → export →
// upload → processing (at Apple) → ready | failed. scripts/push_to_testflight.py reports each one
// with `lanes testflight stage` (best-effort; a Lanes failure never fails the push), and after the
// upload the Lanes server polls App Store Connect for the build's processingState (→ ready/failed).
// The current push and the last PUSH_HISTORY_MAX are kept in the project's meta.push and shown on the
// board's TestFlight strip. This is push *status*; the Approved → In Build → Shipped card moves are
// the separate `building`/`shipped` hooks above.

export const PUSH_STAGES = ["bump", "waiting-for-build-lane", "archive", "export", "upload", "processing", "ready", "failed"] as const;
export type PushStage = (typeof PUSH_STAGES)[number];
const PUSH_TERMINAL = new Set<PushStage>(["ready", "failed"]);
const PUSH_HISTORY_MAX = 10;

export type PushUpload = { percent?: number | null; bytes?: number | null; total?: number | null; eta_sec?: number | null; source?: string | null };
export type PushStageEntry = { stage: PushStage; at: string; detail?: string | null };
export type PushRecord = {
  id: string;
  build: string;
  started_at: string;
  updated_at: string;
  started_by?: string | null;
  stage: PushStage;
  detail?: string | null;
  error?: string | null;
  stages: PushStageEntry[];
  upload?: PushUpload | null;
  processing_state?: string | null;
  done_at?: string | null;
  ok?: boolean | null;
};
export type PushState = { current: PushRecord | null; history: PushRecord[] };

function pushMeta(p: Project): PushState {
  const m = (p.meta as any).push;
  return { current: m?.current ?? null, history: Array.isArray(m?.history) ? m.history : [] };
}

/** Re-read the project so a concurrent meta write (e.g. testflight settings) isn't clobbered, then save push state. */
function savePush(p: Project, st: PushState) {
  const fresh = getProject(p.id)!;
  upsertProject(fresh.key, undefined, undefined, { meta: { ...fresh.meta, push: st } as any });
}

export function pushState(projectRef: string): PushState {
  const p = getProject(projectRef);
  if (!p) throw new HttpError(404, `project ${projectRef} not found`);
  return pushMeta(p);
}

/**
 * Records a stage of the current TestFlight push for a project (idempotent-friendly: the same stage
 * reported twice just refreshes its detail/upload). A build label different from the current push
 * retires that push into history and starts a fresh one. `ready`/`failed` mark the push done.
 */
export function recordStage(
  projectRef: string,
  build: string,
  stage: string,
  opts: { detail?: string | null; by?: string | null; upload?: PushUpload | null; error?: string | null; processing_state?: string | null } = {},
): PushState {
  const p = getProject(projectRef);
  if (!p) throw new HttpError(404, `project ${projectRef} not found`);
  const label = String(build ?? "").trim();
  if (!label) throw new HttpError(400, 'build is required, e.g. "2.23.0 (4)"');
  if (!PUSH_STAGES.includes(stage as PushStage)) throw new HttpError(400, `unknown stage "${stage}" (one of ${PUSH_STAGES.join(", ")})`);
  const s = stage as PushStage;
  const t = now();
  const st = pushMeta(p);
  let cur = st.current;
  // A new build label starts a fresh push; the previous one drops into history (newest first, capped).
  if (!cur || cur.build !== label) {
    if (cur) st.history = [cur, ...st.history].slice(0, PUSH_HISTORY_MAX);
    cur = { id: `${Date.now()}-${label}`, build: label, started_at: t, updated_at: t, started_by: opts.by ?? null, stage: s, detail: null, error: null, stages: [], upload: null, processing_state: null, done_at: null, ok: null };
  }
  cur.stage = s;
  cur.updated_at = t;
  if (opts.by && !cur.started_by) cur.started_by = opts.by;
  if (opts.detail !== undefined) cur.detail = opts.detail;
  if (opts.upload !== undefined) cur.upload = opts.upload;
  if (opts.processing_state !== undefined) cur.processing_state = opts.processing_state;
  if (s === "failed") cur.error = opts.error ?? opts.detail ?? "failed";
  // One entry per stage change; progress within a stage (e.g. upload %) just updates detail/upload.
  const last = cur.stages[cur.stages.length - 1];
  if (!last || last.stage !== s) cur.stages.push({ stage: s, at: t, detail: opts.detail ?? null });
  else if (opts.detail !== undefined) last.detail = opts.detail;
  if (PUSH_TERMINAL.has(s)) { cur.done_at = t; cur.ok = s === "ready"; }
  st.current = cur;
  savePush(p, st);
  return st;
}

/** Seconds a (finished) push spent in `stage`: from its entry to the next stage's entry. null if not reached. */
export function pushStageSeconds(push: PushRecord, stage: PushStage): number | null {
  const i = push.stages.findIndex((e) => e.stage === stage);
  if (i < 0) return null;
  const start = new Date(push.stages[i].at).getTime();
  const nextEntry = push.stages[i + 1];
  const end = nextEntry ? new Date(nextEntry.at).getTime() : (push.done_at ? new Date(push.done_at).getTime() : Date.now());
  return Math.max(0, Math.round((end - start) / 1000));
}

/** Median seconds the `upload` stage took across finished pushes in history (for the elapsed-vs-median meter). null if none. */
export function medianUploadSeconds(st: PushState): number | null {
  const samples = st.history
    .map((h) => pushStageSeconds(h, "upload"))
    .filter((n): n is number => typeof n === "number" && n > 0)
    .sort((a, b) => a - b);
  if (!samples.length) return null;
  const mid = Math.floor(samples.length / 2);
  return samples.length % 2 ? samples[mid] : Math.round((samples[mid - 1] + samples[mid]) / 2);
}

/** Rework: back to the build lane with Hari's comment; the agent reworks it and returns it to Review. */
export function reworkCard(id: number, text: string, actor: Actor) {
  const { card, p } = reviewCard(id);
  if (!text.trim()) throw new HttpError(400, "Rework needs a comment: say what to change");
  const build = buildLaneOf(p) ?? p.lanes[laneIdx(p, REVIEW) - 1];
  db.transaction(() => {
    // He reviewed it and wants changes: the reworked build waits for his Approve too (an agent can't lower this).
    db.query("UPDATE cards SET needs_hari = 'yes', needs_hari_by = 'human', needs_hari_reason = ? WHERE id = ?").run("Hari asked for rework", id);
    db.query("UPDATE cards SET lane = ?, approved_at = NULL, status = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards), updated_at = ? WHERE id = ?")
      .run(build, card.group_key ? `Rework requested by Hari; group ${card.group_key} owner notified.` : "Rework requested by Hari; agent resuming.", now(), id);
    // The move is recorded as system (it isn't a lane move Hari made); the rework event is his and wakes waiters.
    addEvent(id, "lane_moved", "system", { from: card.lane, to: build, title: card.title, via: "rework" });
    addEvent(id, "rework", actor, { text, from: card.lane, to: build, title: card.title });
  })();
  return getCard(id)!;
}

// ---------- archive (Hari's action) ----------
/** Hides a card from the board. The caller (server) stops its agent runs and releases its lane claims. */
export function archiveCard(id: number, reason: string, actor: Actor) {
  if (actor !== "human") throw new HttpError(403, "Only Hari archives a card. Leave it as it is and stop.");
  const card = getCard(id);
  if (!card) throw new HttpError(404, `card ${id} not found`);
  if (card.archived_at) return card;
  const why = reason.trim() || "no longer applicable";
  db.transaction(() => {
    db.query("UPDATE cards SET archived_at = ?, status = ?, updated_at = ? WHERE id = ?").run(now(), `Archived: ${why}`, now(), id);
    addEvent(id, "archived", actor, { title: card.title, lane: card.lane, reason: why });
  })();
  return getCard(id)!;
}

/** Puts an archived card back in Backlog. */
export function unarchiveCard(id: number, actor: Actor) {
  if (actor !== "human") throw new HttpError(403, "Only Hari unarchives a card.");
  const card = getCard(id);
  if (!card) throw new HttpError(404, `card ${id} not found`);
  if (!card.archived_at) return card;
  const p = getProject(card.project_id)!;
  const backlog = p.lanes.find((l) => /^backlog$/i.test(l)) ?? p.lanes[0];
  db.transaction(() => {
    db.query("UPDATE cards SET archived_at = NULL, approved_at = NULL, lane = ?, status = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards), updated_at = ? WHERE id = ?")
      .run(backlog, "Unarchived by Hari; back in Backlog.", now(), id);
    addEvent(id, "unarchived", actor, { title: card.title, from: card.lane, to: backlog });
  })();
  return getCard(id)!;
}

// ---------- bursts: feedback that arrives together settles, then one consolidation run sorts it ----------
/** Minutes of quiet from a sender before their burst can close (LANES_SETTLE_MIN, default 10). */
export const SETTLE_MIN = Number(process.env.LANES_SETTLE_MIN ?? 10);

export type Burst = {
  id: number; project_id: number; project_key: string; source: string; cards: number[]; first_at: string; last_at: string;
  settles_at: string; state: "open" | "consolidating" | "done"; summary: string | null; created_at: string;
  closed_at: string | null; done_at: string | null; settled_by: Actor | null;
};
const rowToBurst = (r: any): Burst => ({ ...r, cards: JSON.parse(r.cards || "[]") });

export function getBurst(id: number): Burst | null {
  const r = db.query("SELECT b.*, p.key AS project_key FROM bursts b JOIN projects p ON p.id = b.project_id WHERE b.id = ?").get(id);
  return r ? rowToBurst(r) : null;
}
export function listBursts(f: { project?: string; state?: string } = {}): Burst[] {
  const where: string[] = [];
  const args: any[] = [];
  if (f.project) { const p = getProject(f.project); if (!p) return []; where.push("b.project_id = ?"); args.push(p.id); }
  if (f.state) { where.push("b.state = ?"); args.push(f.state); }
  return db.query(`SELECT b.*, p.key AS project_key FROM bursts b JOIN projects p ON p.id = b.project_id ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY b.id DESC LIMIT 100`)
    .all(...args).map(rowToBurst);
}
export const anyOpenBurst = () => !!db.query("SELECT 1 FROM bursts WHERE state = 'open' LIMIT 1").get();

/** When the sender sent it: the "- Sent: <ISO>" line TestFlight cards carry, else now. */
export function submittedAt(spec: string, source: string | null | undefined, fallback = now()): string {
  if (source === "testflight") {
    const m = spec.match(/^- Sent:\s*(\S+)/m);
    if (m && !Number.isNaN(Date.parse(m[1]))) return new Date(m[1]).toISOString();
  }
  return fallback;
}

/**
 * Puts a new Backlog card in its sender's burst: the open burst from the same source and sender whose newest
 * submission is at most SETTLE_MIN before this one (each card within SETTLE_MIN of the previous), else a new burst.
 * The burst then settles SETTLE_MIN after its newest submission.
 */
export function assignBurst(cardId: number): Burst {
  const c = getCard(cardId);
  if (!c) throw new HttpError(404, `card ${cardId} not found`);
  const source = `${c.source ?? "api"}:${c.source_from ?? ""}`;
  const at = c.submitted_at ?? c.created_at;
  const t = Date.parse(at);
  const win = SETTLE_MIN * 60_000;
  return db.transaction(() => {
    const open = db.query("SELECT * FROM bursts WHERE project_id = ? AND source = ? AND state = 'open' AND settled_by IS NULL ORDER BY id DESC").all(c.project_id, source) as any[];
    const b = open.find((r) => t <= Date.parse(r.last_at) + win && t >= Date.parse(r.first_at) - win);
    let id: number;
    if (b) {
      const cards = [...new Set([...JSON.parse(b.cards), cardId])];
      const first = t < Date.parse(b.first_at) ? at : b.first_at;
      const last = t > Date.parse(b.last_at) ? at : b.last_at;
      db.query("UPDATE bursts SET cards = ?, first_at = ?, last_at = ?, settles_at = ? WHERE id = ?")
        .run(JSON.stringify(cards), first, last, new Date(Date.parse(last) + win).toISOString(), b.id);
      id = b.id;
    } else {
      id = (db.query("INSERT INTO bursts (project_id, source, cards, first_at, last_at, settles_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
        .get(c.project_id, source, JSON.stringify([cardId]), at, at, new Date(t + win).toISOString()) as any).id;
    }
    db.query("UPDATE cards SET burst_id = ? WHERE id = ?").run(id, cardId);
    return getBurst(id)!;
  })();
}

/** A burst card whose triage is over: a status is set (not the queue placeholder) and no run is queued or running on it. */
function triageOver(c: Card): boolean {
  if (!c.status.trim() || /^Queued/i.test(c.status)) return false;
  return !db.query("SELECT 1 FROM agents WHERE card_id = ? AND state IN ('queued','running') LIMIT 1").get(c.id);
}

/** Burst cards still waiting on the burst: in Backlog and not archived (Hari moving a card on takes it out). */
export function burstBacklog(b: Burst): Card[] {
  return b.cards.map((id) => getCard(id)).filter((c): c is Card => !!c && !c.archived_at && /^backlog$/i.test(c.lane) && c.burst_id === b.id);
}

/**
 * Why an open burst can't close yet, or null when it can: its settle time hasn't passed, no TestFlight poll has
 * completed since (TestFlight bursts in projects that poll), or a card's triage isn't over.
 */
export function burstBlocker(b: Burst, nowMs = Date.now()): string | null {
  if (nowMs < Date.parse(b.settles_at)) return `settles at ${b.settles_at}`;
  const p = getProject(b.project_id)!;
  const tf = (p.meta as any).testflight;
  if (b.source.startsWith("testflight:") && tf && !b.settled_by) {
    const polled = tf.last_ok_poll_at as string | undefined;
    if (!polled || Date.parse(polled) < Date.parse(b.settles_at)) return "waiting for a TestFlight poll after it settles";
  }
  const busy = burstBacklog(b).filter((c) => !triageOver(c));
  if (busy.length) return `triage still running on #${busy.map((c) => c.id).join(", #")}`;
  return null;
}

/**
 * Closes every open burst that can close (burstBlocker). A burst with cards left in Backlog moves to
 * "consolidating" (the caller starts its consolidation run); one with none left (Hari moved or archived them all)
 * is done. Returns the bursts that need a consolidation run.
 */
export function closeDueBursts(nowMs = Date.now()): Burst[] {
  const out: Burst[] = [];
  for (const b of listBursts({ state: "open" })) {
    if (burstBlocker(b, nowMs)) continue;
    const left = burstBacklog(b);
    const at = new Date(nowMs).toISOString();
    if (!left.length) {
      db.query("UPDATE bursts SET state = 'done', closed_at = ?, done_at = ?, summary = ? WHERE id = ?").run(at, at, "No cards left in Backlog.", b.id);
      continue;
    }
    db.query("UPDATE bursts SET state = 'consolidating', closed_at = ? WHERE id = ?").run(at, b.id);
    for (const c of left) addEvent(c.id, "burst_closed", "system", { burst: b.id, cards: b.cards });
    out.push(getBurst(b.id)!);
  }
  return out;
}

/**
 * "Done sending": the sender says the burst is complete, so it settles now instead of after SETTLE_MIN of quiet.
 * It also skips the wait for a TestFlight poll and takes no more cards (later feedback starts a new burst). Cards
 * still being triaged keep it open until their triage ends: consolidation needs their triage. The caller runs
 * checkBursts so it closes right away when nothing else blocks it.
 */
export function settleBurstNow(id: number, actor: Actor, nowMs = Date.now()): Burst {
  const b = getBurst(id);
  if (!b) throw new HttpError(404, `burst ${id} not found`);
  if (b.state !== "open") throw new HttpError(409, `burst ${id} is already ${b.state}`);
  const at = new Date(nowMs).toISOString();
  db.query("UPDATE bursts SET settles_at = ?, settled_by = ? WHERE id = ?").run(at, actor, id);
  for (const c of b.cards) if (getCard(c)) addEvent(c, "burst_settled", actor, { burst: id });
  return getBurst(id)!;
}

/** The consolidation run (or Lanes, when the run ends) marks the burst done. */
export function finishBurst(id: number, summary: string | null, actor: Actor) {
  const b = getBurst(id);
  if (!b) throw new HttpError(404, `burst ${id} not found`);
  if (b.state === "done") return b;
  db.query("UPDATE bursts SET state = 'done', done_at = ?, summary = COALESCE(?, summary), closed_at = COALESCE(closed_at, ?) WHERE id = ?")
    .run(now(), summary, now(), id);
  for (const c of b.cards) if (getCard(c)) addEvent(c, "burst_done", actor, { burst: id, summary });
  return getBurst(id)!;
}

/**
 * Agents can't move a Backlog card on while its burst is open or being consolidated: more feedback may still arrive,
 * and the consolidation run decides duplicates, contradictions and groups first. Only the consolidation run of that
 * burst (opts.burstRun, sent by the CLI as X-Lanes-Burst) moves its cards. Hari's moves are never blocked.
 */
function checkBurstGate(card: Card, p: Project, to: string, burstRun: number | null) {
  if (!card.burst_id || !/^backlog$/i.test(card.lane) || laneIdx(p, to) <= laneIdx(p, card.lane)) return;
  const b = getBurst(card.burst_id);
  if (!b || b.state === "done") return;
  if (b.state === "consolidating" && burstRun === b.id) return;
  throw new HttpError(409, `burst open until ${b.settles_at}; consolidation pending. Card ${card.id} arrived in burst ${b.id} ` +
    `(${b.cards.length} card${b.cards.length > 1 ? "s" : ""} from ${b.source}): leave it in ${card.lane} and stop. ` +
    `Once the burst settles, a consolidation run merges duplicates, groups related cards and moves them on.`);
}

// ---------- merge: a duplicate folds into the card that's kept ----------
/**
 * Merges card `dupId` into `keepId`: copies its attachments and appends its spec ("Merged from #N: …") to the kept
 * card, closes the duplicate in the last lane with "Closed: merged into #keep" (like a no-change close; recorded as
 * system, so no gate applies), and records a `merged` event on both. Merging into a card in flight (Building or
 * Review) is allowed and leaves a comment there for its owner; returns notify=true for the caller to resume it.
 */
export function mergeCard(dupId: number, keepId: number, actor: Actor) {
  if (dupId === keepId) throw new HttpError(400, "a card can't be merged into itself");
  const dup = getCard(dupId), keep = getCard(keepId);
  if (!dup) throw new HttpError(404, `card ${dupId} not found`);
  if (!keep) throw new HttpError(404, `card ${keepId} not found`);
  if (dup.project_id !== keep.project_id) throw new HttpError(400, `cards ${dupId} and ${keepId} are in different projects`);
  if (dup.archived_at || keep.archived_at) throw new HttpError(409, "an archived card can't be merged");
  const p = getProject(keep.project_id)!;
  const last = p.lanes[p.lanes.length - 1];
  if (dup.lane === last) throw new HttpError(409, `card ${dupId} is already in ${last}`);
  if (laneIdx(p, REVIEW) >= 0 && laneIdx(p, keep.lane) > laneIdx(p, REVIEW))
    throw new HttpError(409, `card ${keepId} is already ${keep.lane}: merge into a card at or before ${REVIEW}, or leave #${dupId} as its own card`);
  const inFlight = laneIdx(p, keep.lane) >= laneIdx(p, buildLaneOf(p) ?? REVIEW) && laneIdx(p, keep.lane) <= laneIdx(p, REVIEW);
  const atts = listAttachments(dupId);
  const dir = join(ATTACH_DIR, String(keepId));
  mkdirSync(dir, { recursive: true });
  db.transaction(() => {
    const copied: string[] = [];
    for (const a of atts) {
      const r: any = db.query("INSERT INTO attachments (card_id, filename, mime, path, size, created_at) VALUES (?, ?, ?, '', ?, ?) RETURNING id")
        .get(keepId, a.filename, a.mime, a.size, a.created_at);
      const rel = join("attachments", String(keepId), `${r.id}-${a.filename}`);
      try { copyFileSync(a.local_path, join(DATA_DIR, rel)); } catch { /* file missing on disk: keep the row so the gap is visible */ }
      db.query("UPDATE attachments SET path = ? WHERE id = ?").run(rel, r.id);
      copied.push(a.filename);
    }
    const spec = `${keep.spec.trimEnd()}\n\n---\n\n**Merged from #${dupId}: ${dup.title}**\n\n${dup.spec.trim() || "(no text)"}\n`;
    db.query("UPDATE cards SET spec = ?, updated_at = ? WHERE id = ?").run(spec, now(), keepId);
    if (dup.group_key) {
      db.query("UPDATE cards SET group_key = NULL WHERE id = ?").run(dupId);
      addEvent(dupId, "ungrouped", "system", { group: dup.group_key, title: dup.title });
    }
    db.query("UPDATE cards SET lane = ?, status = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards), updated_at = ? WHERE id = ?")
      .run(last, `Closed: merged into #${keepId}.`, now(), dupId);
    addEvent(dupId, "lane_moved", "system", { from: dup.lane, to: last, title: dup.title, via: "merge" });
    addEvent(dupId, "merged", actor, { into: keepId, title: dup.title, keep_title: keep.title });
    addEvent(keepId, "merged", actor, { from: dupId, title: dup.title, attachments: copied });
    if (inFlight) addEvent(keepId, "commented", "system", {
      text: `Card #${dupId} ("${dup.title}") was merged into this card as a duplicate while it's in ${keep.lane}. Its report is appended to the spec${copied.length ? ` and its files are attached (${copied.join(", ")})` : ""}: check the fix covers it.`,
    });
  })();
  return { dup: getCard(dupId)!, keep: getCard(keepId)!, notify: inFlight };
}

// ---------- waiting on Hari ----------
/** Why a card is waiting on Hari (empty = it isn't). */
export function waitingReasons(c: Card & { agent_state?: string | null }, p: Project): string[] {
  const reasons: string[] = [];
  const qs = c.open_questions - (c.open_mockups ?? 0);
  if (qs > 0) reasons.push(`${qs} question${qs > 1 ? "s" : ""}`);
  if (c.open_mockups) reasons.push("approve mockup");
  if (/^Blocked:/i.test(c.status)) reasons.push("blocked");
  const agentBusy = c.agent_state === "running" || c.agent_state === "queued";
  // needs_hari 'no': the agent moves it to Ready and approves it itself, so neither waits on him.
  const auto = c.needs_hari === "no";
  if (isLane(p, c.lane, REVIEW) && !c.approved_at && !agentBusy && !auto) reasons.push("review: Approve or Rework");
  // A card in a burst that hasn't been consolidated yet isn't his move yet. After consolidation, a "no" card still in
  // Backlog didn't get moved on (the run failed or skipped it), so it's his again.
  // Otherwise Lanes moves a triaged Backlog card to Ready itself (promoteBacklog): it's his only when held.
  const settling = c.burst_state === "open" || c.burst_state === "consolidating";
  if (isLane(p, c.lane, "Backlog") && !agentBusy && !settling && triaged(c)) {
    const held = backlogHold(c);
    if (held) reasons.push(`held: ${held}`);
    else if (!c.needs_hari) reasons.push("triaged: move to Ready to build");
  }
  return reasons;
}

/**
 * Why a triaged Backlog card stays for Hari instead of moving to Ready on its own (null = it moves). Only specific,
 * pre-build needs hold a card: an explicit hold (the triage agent's or the consolidation run's, or Hari's), Hari's
 * own "Hold for me", or an open question with no default. "Needs Hari" alone doesn't: that's his Approve in Review.
 */
export function backlogHold(c: Card): string | null {
  if (c.hold_reason) {
    // "… waiting on Q12": the hold lifts once that question is answered (by Hari or its default).
    const q = /waiting on Q(\d+)/i.exec(c.hold_reason);
    const answered = q && db.query("SELECT 1 FROM questions WHERE id = ? AND answer IS NOT NULL").get(Number(q[1]));
    if (!answered) return c.hold_reason;
  }
  if (c.needs_hari === "yes" && c.needs_hari_by === "human") return c.needs_hari_reason || "Hari: hold for me";
  const q = db.query("SELECT id FROM questions WHERE card_id = ? AND answer IS NULL AND kind = 'question' AND (default_answer IS NULL OR default_answer = '') LIMIT 1").get(c.id) as { id: number } | null;
  return q ? `question Q${q.id} has no default` : null;
}

/** Triage finished on a Backlog card: an agent run ended on it, or a triage status is set (not a placeholder). */
function triaged(c: Card): boolean {
  if (c.status.trim() && !/^(Queued|Moved to|Blocked:)/i.test(c.status)) return true;
  return !!db.query("SELECT 1 FROM agents WHERE card_id = ? AND state = 'done' LIMIT 1").get(c.id);
}

/**
 * How far per-card triage has got while a Backlog card's burst is still open — so the board can show the card's
 * own state instead of a bare "Settling" that hides it. Each card is triaged right away; the single consolidation
 * run (the fan-in) only sorts the burst once it settles. null until triage has produced something (then the card
 * still reads "Settling · until …"), or outside an open Backlog burst.
 */
export function burstTriage(c: Card & { agent_state?: string | null }, p: Project): "triaging" | "held" | "triaged" | null {
  if (!isLane(p, c.lane, "Backlog") || c.burst_state !== "open") return null;
  if (c.agent_state === "running") return "triaging";
  if (!triaged(c)) return null;
  return backlogHold(c) ? "held" : "triaged";
}

export function waitingOnHuman(projectRef?: string) {
  const projects = projectRef ? [getProject(projectRef)].filter(Boolean) as Project[] : listProjects();
  const out: (Card & { reasons: string[] })[] = [];
  for (const p of projects) {
    for (const c of listCards({ project: p.key })) {
      const reasons = waitingReasons(c, p);
      if (reasons.length) out.push({ ...c, reasons });
    }
  }
  // Questions, mockups and blocks first, then reviews, then triaged Backlog cards; newest first within each.
  const rank = (c: { reasons: string[] }) => (c.reasons.some((r) => /question|mockup|blocked/.test(r)) ? 0 : c.reasons.some((r) => /^review/.test(r)) ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || b.updated_at.localeCompare(a.updated_at));
}

// ---------- one session per card ----------
/** The lane where a card gets its own Claude session (project setting, default "Ready"). */
export function sessionLane(p: Project): string {
  const want = p.session_lane ?? "Ready";
  return p.lanes.find((l) => l.toLowerCase() === want.toLowerCase()) ?? p.lanes[Math.min(1, p.lanes.length - 1)];
}

/**
 * Emits one `needs_session` (actor=system) when a card is at or past the session lane, before the
 * last lane, and has no session yet. The dispatcher listens for these with `lanes wait --kind needs_session`.
 */
function maybeRequestSession(cardId: number, by: Actor, reason: string) {
  const c = getCard(cardId)!;
  if (c.session_id || c.session_requested_at || c.group_key) return; // a grouped card's session is the group owner
  const p = getProject(c.project_id)!;
  // With auto-agents on, Lanes runs the card's agent itself; no dispatcher session is needed.
  if ((p.meta as any).auto_agent?.enabled) return;
  const i = p.lanes.indexOf(c.lane);
  if (i < p.lanes.indexOf(sessionLane(p)) || i === p.lanes.length - 1) return;
  requestSession(cardId, by, reason);
}

/** Ask the dispatcher for a session now (also the card page's "Start session" button). */
export function requestSession(cardId: number, by: Actor, reason = "requested") {
  const c = getCard(cardId);
  if (!c) throw new HttpError(404, `card ${cardId} not found`);
  if (c.session_id) throw new HttpError(409, `card ${cardId} already has session ${c.session_id}`);
  const p = getProject(c.project_id)!;
  db.query("UPDATE cards SET session_requested_at = ? WHERE id = ?").run(now(), cardId);
  return addEvent(cardId, "needs_session", "system", {
    title: c.title, lane: c.lane, repo_path: p.repo_path, requested_by: by, reason,
  });
}

/** A session takes ownership of a card: records its ids. */
export function claimCard(cardId: number, session: string, actor: Actor) {
  const c = getCard(cardId);
  if (!c) throw new HttpError(404, `card ${cardId} not found`);
  const ids = session.split(/[\s,]+/).filter(Boolean).join(" ");
  if (!ids) throw new HttpError(400, "session id is required");
  db.query("UPDATE cards SET session_id = ?, updated_at = ? WHERE id = ?").run(ids, now(), cardId);
  addEvent(cardId, "claimed", actor, { session_id: ids, previous: c.session_id });
  return getCard(cardId)!;
}

const IN_BUILD_ROW = `| **In Build** | A TestFlight build containing your "On main (<sha>)" commit is archiving or uploading ("In TestFlight build <version> (<build>), uploading."). Nothing to do. | **The TestFlight build hook** → Shipped |`;
const NEVER_MOVE = `Never move a card into Approved or In Build, never Approved/In Build → Shipped, never forward out of Review (push_to_testflight.py moves landed cards: \`lanes building\` → In Build when the archive starts, \`lanes shipped\` → Shipped after the upload; by hand: \`lanes shipped --build "<version> (<build>)" --sha <sha>\`)`;

/**
 * "Needs Hari?": the rules every agent applies at triage (and re-checks at Review). 'no' lets the agent move the card
 * Backlog → Ready itself and approve it in Review with `lanes card approve` (autoApproveBlocker); 'yes' keeps both of
 * Hari's steps. Shared by the default playbook and the briefs (brief.ts), so a custom playbook still gets them.
 */
export const NEEDS_HARI_RULES = `**Two calls at triage, both recorded on the card.**

**1. Hold? (does anything stop it being built without Hari?)** Almost never. A triaged card moves Backlog → Ready on its own (Lanes moves it once triage and any burst consolidation are done) and gets built. Questions with a default, a mockup to approve, a structural change, a risk area: none of these hold a card. The agent asks the question or posts the mockup while building, and Hari answers when he gets to it. Hold only for a specific reason Hari must settle **before any work**: \`lanes card update <id> --hold "<the specific thing only Hari can decide, one line>"\`. Hold when:
- the feedback came from another tester, not Hari;
- two reports contradict each other (the consolidation run asks him);
- it can't be built until a card that's held (or needs Hari's call) settles: say which;
- it isn't this project's code (wrong board);
- the report is too unclear to build anything without asking.
Hari's own "Hold for me" holds it too. Release your own hold when its reason is gone: \`--hold ""\`.

**2. Needs Hari? (does he approve it in Review, or does it auto-ship?)** \`lanes card update <id> --needs-hari no --needs-hari-reason "<why, one line>"\` (or \`--needs-hari yes\`). It's **no** (auto-ship) when the evidence will settle it without him: it came from Hari (his TestFlight feedback, his "+ Add", or an orchestrator acting on his chat); the report states the wanted outcome and the fix does exactly that; no redesign, new screen or mockup; not a risk area (persisted data, SwiftData models or migrations, backup or sync, purchases/subscriptions, AI prompts or the Cloudflare worker, watch connectivity, anything that deletes user data); and a screenshot plus green tests will show it fixed. Otherwise **yes**: it's still built, and waits for his Approve in Review. Re-decide it as the work goes: once his answers or his mockup Approve settle the open choice, an agent-set yes can become no. A change that grew or shaky evidence makes it yes. Once Hari sets yes ("Hold for me", or a Rework), you can't set it back to no.

**Moving on.** A card in an open **burst** (new feedback from one sender within ${SETTLE_MIN} min of the previous card) stops in Backlog after triage. Lanes refuses agent moves out of Backlog until the burst settles and its consolidation run is done. Otherwise, unless you set a hold, move it Backlog → Ready yourself (\`lanes card update <id> --lane Ready\`, no --start-agent: you're already running) and build it in the same run. If you leave it, Lanes moves it and resumes you. In Review, needs_hari **no**: re-check (did it grow? is the evidence shaky? then set yes and wait), then approve it yourself with \`lanes card approve <id>\` and land and ship it in the same run. Needs_hari **yes**: wait for his Approve.`;

export const DEFAULT_PLAYBOOK = `| Lane | What the card's session does | Who moves it on |
|---|---|---|
| **Backlog** | Triage, read-only: retitle the card, log the root cause and whether it's pointed or structural, ask any real product/UX questions (each with a default), and make both calls below: **Hold?** (almost never) and **Needs Hari?** (auto-ship or his Approve). | **You** → Ready (unless held or in an open burst); **Lanes** moves any triaged, unheld card itself |
| **Ready** | The go-ahead to build (the orchestrator's or Hari's). Claim a build lane and move the card to Building. | **You** → Building |
| **Building** | New screens or redesigns only: first attach an HTML mockup and \`lanes ask <id> "…" --mockup\`, then wait for Hari's Approve before writing app code. Then build it on a branch per the repo's rules, run the tests, attach screenshots of the changed screen. | **You** → Review with the evidence |
| **Review** | Your evidence waits for Hari's **Approve** or **Rework** button. Approve moves the card to Approved. Rework moves it back to Building with his comment. Needs Hari = no: re-check it (change grew, evidence shaky → set yes and wait), then \`lanes card approve <id>\` approves it yourself and you carry on as after his Approve. | **Hari's buttons**; **you**, with \`lanes card approve\` when needs_hari is no |
| **Approved** | Hari approved it. Land it on main (status "Landing on main", then "On main (<sha>), waiting for next TestFlight."). Push TestFlight unless another card is mid-landing or a push is running (cards in Ready/Building/Review don't block it). | **The TestFlight build hook** → In Build |
${IN_BUILD_ROW}
| **Shipped** | In a TestFlight build ("In TestFlight build <version> (<build>).") or closed with no change. | — |

${NEVER_MOVE}, and never skip Review for a code change (test-only too); Lanes refuses all of these.

${NEEDS_HARI_RULES}`;


// ---------- card groups ----------
/**
 * A group is cards (same screen / same files) that one owner session handles: Lanes never starts or resumes a
 * grouped card's own agent; every human event on it reaches the owner through `lanes wait --group <key>`.
 * Each card keeps its own questions, evidence, Review and Approve / Rework. Gates are unchanged.
 */
export type Group = { id: number; key: string; project_id: number; project_key: string; title: string; owner_session: string | null; created_at: string; updated_at: string; cards: { id: number; title: string; lane: string; status: string }[] };

/**
 * A group Lanes runs itself (`lanes group start`): no owner session yet, or the owner is one of the group's own
 * Lanes runs. A group owned by a desktop session (local_…) or other orchestrator keeps today's behaviour: its owner
 * hears events through `lanes wait --group` and Lanes never starts or resumes anything for it.
 */
export function groupLanesOwned(key: string): boolean {
  const g: any = db.query("SELECT owner_session FROM card_groups WHERE key = ?").get(key);
  if (!g) return false;
  const ids = String(g.owner_session ?? "").split(/[\s,]+/).filter(Boolean);
  if (!ids.length) return true;
  return ids.every((id) => !!db.query("SELECT 1 FROM agents WHERE group_key = ? AND session_uuid = ? LIMIT 1").get(key, id));
}

export function getGroup(key: string): Group | null {
  const g: any = db.query("SELECT g.*, p.key AS project_key FROM card_groups g JOIN projects p ON p.id = g.project_id WHERE g.key = ?").get(key);
  if (!g) return null;
  const cards = db.query("SELECT id, title, lane, status FROM cards WHERE group_key = ? ORDER BY id").all(key) as Group["cards"];
  return { ...g, cards };
}
export function listGroups(projectRef?: string): Group[] {
  const p = projectRef ? getProject(projectRef) : null;
  if (projectRef && !p) return [];
  const keys = (p ? db.query("SELECT key FROM card_groups WHERE project_id = ? ORDER BY id").all(p.id) : db.query("SELECT key FROM card_groups ORDER BY id").all()) as { key: string }[];
  return keys.map((k) => getGroup(k.key)!);
}
const mustGroup = (key: string) => getGroup(key) ?? (() => { throw new HttpError(404, `group ${key} not found (lanes group list)`); })();
const normSession = (s?: string | null) => (s ?? "").split(/[\s,]+/).filter(Boolean).join(" ") || null;

export function createGroup(input: { key: string; project: string; title?: string; session?: string | null }, actor: Actor) {
  const key = String(input.key ?? "").trim();
  if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(key)) throw new HttpError(400, "group key: letters, digits, . _ - (max 64), e.g. focus-set-card");
  const p = getProject(input.project ?? "");
  if (!p) throw new HttpError(404, `project ${input.project} not found`);
  if (getGroup(key)) throw new HttpError(409, `group ${key} already exists (lanes group add ${key} <card...>)`);
  db.query("INSERT INTO card_groups (key, project_id, title, owner_session) VALUES (?, ?, ?, ?)").run(key, p.id, input.title ?? "", normSession(input.session));
  return getGroup(key)!;
}

/** Puts cards in a group. Returns the ids that joined (the caller stops their own agent runs). */
export function addToGroup(key: string, ids: number[], actor: Actor): { group: Group; added: number[] } {
  const g = mustGroup(key);
  const added: number[] = [];
  db.transaction(() => {
    for (const id of ids) {
      const c = getCard(id);
      if (!c) throw new HttpError(404, `card ${id} not found`);
      if (c.project_id !== g.project_id) throw new HttpError(400, `card ${id} is in project ${c.project_key}, group ${key} is in ${g.project_key}`);
      if (c.group_key === key) continue;
      if (c.group_key) throw new HttpError(409, `card ${id} is already in group ${c.group_key}; lanes group remove ${c.group_key} ${id} first`);
      db.query("UPDATE cards SET group_key = ?, updated_at = ? WHERE id = ?").run(key, now(), id);
      addEvent(id, "grouped", actor, { group: key, title: c.title, owner_session: g.owner_session });
      added.push(id);
    }
  })();
  return { group: getGroup(key)!, added };
}

export function removeFromGroup(key: string, ids: number[], actor: Actor) {
  mustGroup(key);
  const removed: number[] = [];
  db.transaction(() => {
    for (const id of ids) {
      const c = getCard(id);
      if (!c || c.group_key !== key) continue;
      db.query("UPDATE cards SET group_key = NULL, updated_at = ? WHERE id = ?").run(now(), id);
      addEvent(id, "ungrouped", actor, { group: key, title: c.title });
      removed.push(id);
    }
  })();
  return { group: getGroup(key)!, removed };
}

export function updateGroup(key: string, patch: { session?: string | null; title?: string }, actor: Actor) {
  const g = mustGroup(key);
  if (patch.session !== undefined) db.query("UPDATE card_groups SET owner_session = ?, updated_at = ? WHERE key = ?").run(normSession(patch.session), now(), key);
  if (patch.title !== undefined) db.query("UPDATE card_groups SET title = ?, updated_at = ? WHERE key = ?").run(patch.title, now(), key);
  const after = getGroup(key)!;
  if (patch.session !== undefined && after.owner_session !== g.owner_session)
    for (const c of after.cards) addEvent(c.id, "group_owner", actor, { group: key, owner_session: after.owner_session, previous: g.owner_session });
  return after;
}

/** Deletes a group; its cards go back to normal (ungrouped). */
export function deleteGroup(key: string, actor: Actor) {
  const g = mustGroup(key);
  removeFromGroup(key, g.cards.map((c) => c.id), actor);
  db.query("DELETE FROM card_groups WHERE key = ?").run(key);
  return { deleted: key, ungrouped: g.cards.map((c) => c.id) };
}

export function deleteCard(id: number) {
  db.query("DELETE FROM cards WHERE id = ?").run(id);
}

// ---------- links / questions / comments ----------
export function addLink(cardId: number, label: string, url: string, actor: Actor) {
  if (!getCard(cardId)) throw new HttpError(404, `card ${cardId} not found`);
  if (!/^(https?|claude):\/\//i.test(url)) throw new HttpError(400, "url must be http(s):// or claude://");
  const r = db.query("INSERT INTO links (card_id, label, url) VALUES (?, ?, ?) RETURNING *").get(cardId, label, url);
  addEvent(cardId, "linked", actor, { label, url });
  touch(cardId);
  return r;
}

/**
 * A question on a card. kind "question": a product/UX choice with a default (from `default`, or "(default: X)" in
 * the text) that Lanes applies after QUESTION_DEFAULT_HOURS. kind "mockup": Approve / Rework on an attached
 * mockup; never auto-answered.
 */
export function ask(cardId: number, text: string, choices: string[] | null, actor: Actor, opts: { kind?: string; default?: string | null; variants?: string[] | null } = {}) {
  if (!getCard(cardId)) throw new HttpError(404, `card ${cardId} not found`);
  if (!text?.trim()) throw new HttpError(400, "question text is required");
  const kind = opts.kind === "mockup" ? "mockup" : "question";
  let def: string | null = null;
  if (kind === "mockup") {
    // A mockup showing variants (A/B/C) gets one "Approve variant X" choice per variant; Hari's buttons come from these.
    const variants = [...new Set((opts.variants ?? []).map((v) => String(v).trim()).filter(Boolean))];
    if (variants.some((v) => v.includes(":"))) throw new HttpError(400, "variant names can't contain ':'");
    choices = variants.length ? [...variants.map((v) => `Approve variant ${v}`), "Rework"] : ["Approve", "Rework"];
  }
  else {
    def = String(opts.default ?? "").trim() || text.match(/\(default:\s*([^)]+)\)/i)?.[1]?.trim() || null;
    if (!def && actor === "claude")
      throw new HttpError(400, `every question needs a default: add --default "<choice>" (or "(default: <choice>)" in the text). ` +
        `Lanes applies it if Hari hasn't answered within ${QUESTION_DEFAULT_HOURS} h. Ask only real product/UX choices.`);
  }
  const r: any = db
    .query("INSERT INTO questions (card_id, asked_by, text, choices, kind, default_answer) VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
    .get(cardId, actor, text, choices?.length ? JSON.stringify(choices) : null, kind, def);
  addEvent(cardId, "asked", actor, { question_id: r.id, text, choices, kind, default: def });
  touch(cardId);
  return { ...r, choices };
}

/**
 * A mockup Approve, parsed: "Approve", "Approve with comments: <notes>", "Approve variant B" (optionally ": <notes>").
 * null for a Rework (or anything that isn't an Approve).
 */
export function parseMockupApproval(answer: string): { variant: string | null; note: string } | null {
  let t = (answer ?? "").trim();
  if (!/^approve\b/i.test(t)) return null;
  t = t.replace(/^approve\b/i, "");
  const v = t.match(/^\s+variant\s+([^:]+?)\s*(?::|$)/i);
  if (v) t = t.slice(v[0].length);
  t = t.replace(/^\s*with\s+comments\b/i, "").replace(/^\W*/, "").trim();
  return { variant: v ? v[1].trim() : null, note: t };
}

/** Hari's notes on a mockup Approve ("Approve with comments: <notes>"); "" for a plain Approve or a Rework. */
export function mockupApprovalNote(answer: string): string {
  return parseMockupApproval(answer)?.note ?? "";
}

export function answer(questionId: number, text: string, actor: Actor) {
  const q: any = db.query("SELECT * FROM questions WHERE id = ?").get(questionId);
  if (!q) throw new HttpError(404, `question ${questionId} not found`);
  if (!text.trim()) throw new HttpError(400, "answer is empty");
  if (q.kind === "mockup") {
    if (actor === "claude") throw new HttpError(403, "Only Hari approves a mockup. Leave the question open and stop.");
    if (!/^(approve|rework)\b/i.test(text.trim())) throw new HttpError(400, 'a mockup answer is "Approve", "Approve with comments: <notes>" or "Rework: <what to change>"');
    if (/^approve with comments\b/i.test(text.trim()) && !mockupApprovalNote(text)) throw new HttpError(400, "Approve with comments needs a comment: say what to change while building");
    const variant = parseMockupApproval(text)?.variant;
    const variants = (q.choices ? JSON.parse(q.choices) as string[] : []).filter((c) => /^approve variant /i.test(c)).map((c) => c.replace(/^approve variant /i, ""));
    if (variant && variants.length && !variants.some((v) => v.toLowerCase() === variant.toLowerCase()))
      throw new HttpError(400, `this mockup's variants are ${variants.join(", ")}: there's no variant "${variant}"`);
    if (/^rework\b/i.test(text.trim()) && !text.trim().replace(/^rework\W*/i, "")) throw new HttpError(400, "Rework needs a comment: say what to change");
  }
  db.transaction(() => {
    db.query("UPDATE questions SET answer = ?, answered_at = ?, answered_by = ? WHERE id = ?").run(text, now(), actor, questionId);
    addEvent(q.card_id, "answered", actor, { question_id: questionId, question: q.text, answer: text, kind: q.kind });
    touch(q.card_id);
  })();
  return db.query("SELECT * FROM questions WHERE id = ?").get(questionId);
}

/**
 * Questions left unanswered for QUESTION_DEFAULT_HOURS get their default, recorded as actor=system.
 * Mockup approvals never default. Returns the cards it answered on.
 */
export function applyDueDefaults(hours = QUESTION_DEFAULT_HOURS): number[] {
  const cutoff = new Date(Date.now() - hours * 3600_000).toISOString();
  const due = db.query(`SELECT * FROM questions WHERE answer IS NULL AND kind = 'question' AND default_answer IS NOT NULL
                        AND created_at <= ? ORDER BY id`).all(cutoff) as any[];
  const cards = new Set<number>();
  for (const q of due) {
    answer(q.id, `${q.default_answer} (default applied after ${+hours.toFixed(4)} h)`, "system");
    cards.add(q.card_id);
  }
  return [...cards];
}

export function comment(cardId: number, text: string, actor: Actor) {
  if (!getCard(cardId)) throw new HttpError(404, `card ${cardId} not found`);
  if (!text.trim()) throw new HttpError(400, "comment is empty");
  const e = addEvent(cardId, "commented", actor, { text });
  touch(cardId);
  return e;
}

// ---------- attachments ----------
export type Attachment = { id: number; card_id: number; filename: string; mime: string; path: string; size: number; created_at: string; url: string; local_path: string };
const isHtml = (mime: string) => /^text\/html\b/i.test(mime);
// HTML URLs carry a version: responses are cached as immutable, and v2 changed the HTML sandbox header.
const rowToAttachment = (r: any): Attachment => ({ ...r, url: `/api/attachments/${r.id}${isHtml(r.mime) ? "?v=2" : ""}`, local_path: join(DATA_DIR, r.path) });

/**
 * Response headers for an attachment. Everything is sandboxed (unique opaque origin, no same-origin access to Lanes
 * or its API). HTML mockups may run their own scripts, since many build their DOM in JS, but still get no
 * allow-same-origin, no network requests (connect-src 'none') and no form posts.
 */
export function attachmentHeaders(a: { mime: string; filename: string }): Record<string, string> {
  return {
    "content-type": a.mime,
    "content-disposition": `inline; filename="${a.filename}"`,
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": isHtml(a.mime) ? "sandbox allow-scripts; connect-src 'none'; form-action 'none'" : "sandbox",
  };
}

export function listAttachments(cardId: number): Attachment[] {
  return db.query("SELECT * FROM attachments WHERE card_id = ? ORDER BY id").all(cardId).map(rowToAttachment);
}
export function getAttachment(id: number): Attachment | null {
  const r = db.query("SELECT * FROM attachments WHERE id = ?").get(id);
  return r ? rowToAttachment(r) : null;
}

const MIME_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", "video/mp4": "mp4", "video/quicktime": "mov", "application/pdf": "pdf", "text/plain": "txt" };

/** Writes files to data/attachments/<card>/ and records them. Emits one event unless quiet. */
export async function addAttachments(cardId: number, files: File[], actor: Actor, quiet = false): Promise<Attachment[]> {
  if (!getCard(cardId)) throw new HttpError(404, `card ${cardId} not found`);
  const dir = join(ATTACH_DIR, String(cardId));
  mkdirSync(dir, { recursive: true });
  const out: Attachment[] = [];
  for (const f of files) {
    if (!f || typeof f === "string" || !f.size) continue;
    const mime = f.type || "application/octet-stream";
    let name = basename(f.name || "file").replace(/[^\w.\-]+/g, "_").slice(-80) || "file";
    if (!extname(name) && MIME_EXT[mime]) name += "." + MIME_EXT[mime];
    const r: any = db
      .query("INSERT INTO attachments (card_id, filename, mime, path, size) VALUES (?, ?, ?, '', ?) RETURNING id")
      .get(cardId, name, mime, f.size);
    const rel = join("attachments", String(cardId), `${r.id}-${name}`);
    await Bun.write(join(DATA_DIR, rel), f);
    db.query("UPDATE attachments SET path = ? WHERE id = ?").run(rel, r.id);
    out.push(getAttachment(r.id)!);
  }
  if (out.length && !quiet) {
    addEvent(cardId, "attached", actor, { files: out.map((a) => a.filename) });
    touch(cardId);
  }
  return out;
}

// ---------- backlog capture ----------
/** Quick capture: text (+ files) becomes a card in the project's Backlog lane and emits a human `backlog_added` event. */
export async function addBacklog(input: { text: string; project?: string; source?: string; from?: string; files?: File[]; lane?: string; key?: string; title?: string }) {
  const text = (input.text ?? "").replace(/\r\n?/g, "\n").trim();
  const files = (input.files ?? []).filter((f) => f && typeof f !== "string" && f.size);
  if (!text && !files.length) throw new HttpError(400, "text or a file is required");
  const ref = input.project || process.env.LANES_DEFAULT_PROJECT;
  const p = ref ? getProject(ref) ?? upsertProject(ref) : listProjects().sort((a, b) => a.id - b.id)[0] ?? upsertProject("inbox");
  const backlogLane = p.lanes.find((l) => l.toLowerCase() === "backlog") ?? p.lanes[0];
  const lane = input.lane ? resolveLane(p, input.lane) : backlogLane;
  const firstLine = text.split("\n").find((l) => l.trim())?.trim() ?? "";
  const title = input.title ? input.title : firstLine ? (firstLine.length > 90 ? firstLine.slice(0, 87) + "…" : firstLine) : `Image${files.length > 1 ? "s" : ""} ${new Date().toLocaleString()}`;
  const source = ["ui", "email", "cli"].includes(input.source ?? "") ? input.source : input.source ? String(input.source).slice(0, 20) : "api";
  // Create quietly, attach, then emit a single backlog_added event so a waiter sees the files too.
  const card = createCard({ project: p.key, title, lane, spec: text, source, source_from: input.from?.slice(0, 200), key: input.key }, "human", null);
  const atts = await addAttachments(card.id, files, "human", true);
  addEvent(card.id, lane === backlogLane ? "backlog_added" : "created", "human", {
    title, lane, text, source, from: input.from ?? null,
    attachments: atts.map((a) => ({ id: a.id, filename: a.filename, mime: a.mime, url: a.url, local_path: a.local_path })),
  });
  db.query("UPDATE cards SET submitted_at = ? WHERE id = ?").run(submittedAt(text, source, card.created_at), card.id);
  // With auto-agents on, Lanes runs the card's agent itself (triage in Backlog, the build once it's in Ready), and
  // a Backlog card joins its sender's burst: nothing moves on until the burst settles and is consolidated.
  if (!(p.meta as any).auto_agent?.enabled) maybeRequestSession(card.id, "human", "created");
  else if (lane === backlogLane) assignBurst(card.id);
  return getCardFull(card.id)!;
}

// ---------- import ----------
type ImportFile = {
  projects?: { id: string; name?: string; repoPath?: string; lanes?: string[]; links?: { label: string; url: string }[]; sessions?: Record<string, string> }[];
  cards?: {
    key: string; project: string; lane?: string; title: string; status?: string; spec?: string; branch?: string;
    session?: string; links?: { label: string; url: string }[]; question?: { text: string; choices?: string[] };
  }[];
};

/** Idempotent on project id and card key: re-running updates in place, never duplicates. Recorded as actor=claude. */
export function importData(data: ImportFile) {
  const summary = { projects: 0, created: 0, updated: 0, unchanged: 0, links_added: 0, questions_added: 0 };
  db.transaction(() => {
    for (const p of data.projects ?? []) {
      if (!p.id) throw new HttpError(400, "every project needs an id");
      const existing = getProject(p.id);
      const meta = { ...(existing?.meta ?? {}), ...(p.links ? { links: p.links } : {}), ...(p.sessions ? { sessions: p.sessions } : {}) };
      upsertProject(p.id, p.repoPath ?? null, p.lanes, { name: p.name ?? p.id, meta });
      summary.projects++;
    }
    for (const c of data.cards ?? []) {
      if (!c.key || !c.project || !c.title) throw new HttpError(400, `card needs key, project and title: ${JSON.stringify(c).slice(0, 120)}`);
      const p = getProject(c.project) ?? upsertProject(c.project);
      const row: any = db.query("SELECT id FROM cards WHERE project_id = ? AND key = ?").get(p.id, c.key);
      let id: number;
      if (!row) {
        id = createCard({ project: p.key, title: c.title, lane: c.lane, spec: c.spec, status: c.status, key: c.key, branch: c.branch, session_id: c.session, source: "import" }, "claude").id;
        summary.created++;
      } else {
        id = row.id;
        const before = getCard(id)!;
        const after = updateCard(id, { title: c.title, lane: c.lane, status: c.status, branch: c.branch, spec: c.spec, session_id: c.session }, "claude", { fromImport: true });
        const same = ["title", "lane", "status", "branch", "spec", "session_id"].every((k) => (before as any)[k] === (after as any)[k]);
        same ? summary.unchanged++ : summary.updated++;
      }
      const have = new Set((db.query("SELECT url FROM links WHERE card_id = ?").all(id) as any[]).map((l) => l.url));
      for (const l of c.links ?? []) if (!have.has(l.url)) { addLink(id, l.label, l.url, "claude"); summary.links_added++; }
      if (c.question?.text && !db.query("SELECT 1 FROM questions WHERE card_id = ? AND text = ?").get(id, c.question.text)) {
        ask(id, c.question.text, c.question.choices ?? null, "claude", { default: (c.question as any).default ?? c.question.choices?.[0] ?? "as Claude recommends" });
        summary.questions_added++;
      }
    }
  })();
  return summary;
}

function touch(cardId: number) {
  db.query("UPDATE cards SET updated_at = ? WHERE id = ?").run(now(), cardId);
}

// ---------- events ----------
export type Event = {
  id: number; card_id: number | null; project_id: number | null; project?: string; card_title?: string;
  kind: string; actor: Actor; payload: any; created_at: string;
};
const rowToEvent = (r: any): Event => ({ ...r, payload: JSON.parse(r.payload) });

type Listener = (e: Event) => void;
const listeners = new Set<Listener>();
export function onEvent(fn: Listener) { listeners.add(fn); return () => listeners.delete(fn); }

export function addEvent(cardId: number, kind: string, actor: Actor, payload: unknown): Event {
  const card = getCard(cardId);
  const r = db
    .query("INSERT INTO events (card_id, project_id, kind, actor, payload) VALUES (?, ?, ?, ?, ?) RETURNING *")
    .get(cardId, card?.project_id ?? null, kind, actor, JSON.stringify(payload ?? {}));
  const e = { ...rowToEvent(r), project: card?.project, card_title: card?.title };
  // Notify after the surrounding transaction has committed.
  queueMicrotask(() => listeners.forEach((fn) => fn(e)));
  return e;
}

export const addCardEvent = (cardId: number, kind: string, actor: Actor, payload: unknown) => addEvent(cardId, kind, actor, payload);

export function maxEventId(): number {
  return (db.query("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as any).m;
}

export function eventsSince(f: { since: number; project?: string; actor?: string; card?: number; group?: string; kinds?: string[]; limit?: number }): Event[] {
  const where = ["e.id > ?"];
  const args: any[] = [f.since];
  // A group's events: those on cards in it now, plus its own grouped/ungrouped events (payload.group).
  if (f.group) { where.push("(c.group_key = ? OR json_extract(e.payload, '$.group') = ?)"); args.push(f.group, f.group); }
  if (f.actor) { where.push("e.actor = ?"); args.push(f.actor); }
  if (f.card) { where.push("e.card_id = ?"); args.push(f.card); }
  if (f.kinds?.length) { where.push(`e.kind IN (${f.kinds.map(() => "?").join(",")})`); args.push(...f.kinds); }
  if (f.project) {
    const p = getProject(f.project);
    if (!p) return [];
    where.push("e.project_id = ?");
    args.push(p.id);
  }
  args.push(f.limit ?? 100);
  return db
    .query(
      `SELECT e.*, p.name AS project, p.key AS project_key, c.title AS card_title FROM events e
       LEFT JOIN projects p ON p.id = e.project_id LEFT JOIN cards c ON c.id = e.card_id
       WHERE ${where.join(" AND ")} ORDER BY e.id LIMIT ?`,
    )
    .all(...args)
    .map(rowToEvent);
}

migrateShippingLane(); // after the playbook constants it uses
