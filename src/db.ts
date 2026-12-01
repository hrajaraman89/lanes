import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

export const DEFAULT_LANES = ["Backlog", "Spec", "Design", "Decisions", "Building", "Evidence", "Approved", "Shipped"];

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
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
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
addColumn("projects", "session_lane", "TEXT");       // lane where a card gets its own session; null = "Spec"
db.exec(`
UPDATE projects SET key = name WHERE key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_key ON projects(key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_key ON cards(project_id, key) WHERE key IS NOT NULL;
`);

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
  open_questions: number; attachment_count: number;
};
const CARD_SELECT = `
  SELECT c.*, p.name AS project, p.key AS project_key,
    (SELECT COUNT(*) FROM questions q WHERE q.card_id = c.id AND q.answer IS NULL) AS open_questions,
    (SELECT COUNT(*) FROM attachments a WHERE a.card_id = c.id) AS attachment_count,
    (SELECT state FROM agents g WHERE g.card_id = c.id ORDER BY g.id DESC LIMIT 1) AS agent_state
  FROM cards c JOIN projects p ON p.id = c.project_id`;

export function listCards(f: { project?: string; lane?: string } = {}): Card[] {
  const where: string[] = [];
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
  return { ...card, lanes: project.lanes, repo_path: project.repo_path, links, questions, attachments, events, waiting: waitingReasons(card, project), evidence_since: evidenceSince(id, project) };
}

function resolveLane(p: Project, lane: string): string {
  const hit = p.lanes.find((l) => l.toLowerCase() === lane.toLowerCase());
  if (!hit) throw new HttpError(400, `unknown lane "${lane}" for project ${p.name}; lanes: ${p.lanes.join(", ")}`);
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
  patch: { lane?: string; status?: string; session_id?: string; spec?: string; title?: string; branch?: string; position?: number },
  actor: Actor,
  opts: { fromImport?: boolean } = {},
) {
  const card = getCard(id);
  if (!card) throw new HttpError(404, `card ${id} not found`);
  const p = getProject(card.project_id)!;
  if (patch.session_id !== undefined) patch.session_id = String(patch.session_id).trim() || (null as any);
  return db.transaction(() => {
    const changed: Record<string, unknown> = {};
    if (patch.lane !== undefined) {
      const lane = resolveLane(p, patch.lane);
      if (lane !== card.lane) {
        if (actor === "claude" && lane.toLowerCase() === "evidence") checkEvidenceGate(card, p, patch.status);
        db.query("UPDATE cards SET lane = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards) WHERE id = ?").run(lane, id);
        addEvent(id, "lane_moved", actor, { from: card.lane, to: lane, title: card.title });
        // Hari's move makes the old status stale ("Move to Building to start", other cards' states): replace it with a
        // neutral one right away. The card's agent overwrites it when it resumes.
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

// ---------- the Evidence gate ----------
/** The lane a card is built in before Evidence: "Building" by name, else the lane just before Evidence. */
function buildLaneOf(p: Project): string | undefined {
  const i = p.lanes.findIndex((l) => l.toLowerCase() === "evidence");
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
 * An agent may move a card into Evidence only with a screenshot attached during this build, or with a status
 * that starts "No screenshot:" and says why (a change with nothing visible to show). Hari's moves aren't gated.
 */
function checkEvidenceGate(card: Card, p: Project, status?: string) {
  const s = (status ?? card.status ?? "").trim();
  if (/^no screenshot:/i.test(s)) return;
  const since = evidenceSince(card.id, p) ?? "";
  const shot = db.query("SELECT 1 FROM attachments WHERE card_id = ? AND mime LIKE 'image/%' AND created_at >= ? LIMIT 1").get(card.id, since);
  if (shot) return;
  throw new HttpError(409,
    `card ${card.id} can't move to Evidence: no screenshot attached since it entered ${buildLaneOf(p) ?? "building"}. ` +
    `Capture the changed screen with a UI test that saves a PNG, run it with ./run_ui_test.sh, then \`lanes attach ${card.id} <png>\`. ` +
    `A launch or home screen isn't evidence. If the change has nothing visible, or the state can't be reached in the simulator even with a test-only launch-argument override, move it with --status "No screenshot: <why>. <what the tests show; what to check on device>". ` +
    `If you can't capture it, leave it in ${buildLaneOf(p) ?? "building"} with --status "Blocked: <why>".`);
}

// ---------- status on Hari's lane moves ----------
const laneIdx = (p: Project, name: string) => p.lanes.findIndex((l) => l.toLowerCase() === name.toLowerCase());

/** The status a human lane move leaves on the card until its agent writes a fresh one. */
function movedStatus(card: Card, p: Project, to: string): string {
  const auto = !!(p.meta as any).auto_agent?.enabled;
  const agent = db.query("SELECT 1 FROM agents WHERE card_id = ? AND session_uuid IS NOT NULL LIMIT 1").get(card.id);
  const resuming = auto && agent && !/^backlog$/i.test(to) && laneIdx(p, to) !== p.lanes.length - 1;
  return `Moved to ${to} by Hari${resuming ? "; agent resuming." : "."}`;
}

// ---------- waiting on Hari ----------
/** Lanes whose exit is Hari's move (per the default playbook). Projects can override with meta.human_lanes. */
const DEFAULT_HUMAN_LANES = ["Decisions", "Evidence"];

/** Why a card is waiting on Hari (empty = it isn't). */
export function waitingReasons(c: Card & { agent_state?: string | null }, p: Project): string[] {
  const human = ((p.meta as any).human_lanes as string[] | undefined) ?? DEFAULT_HUMAN_LANES;
  const reasons: string[] = [];
  if (c.open_questions) reasons.push(`${c.open_questions} question${c.open_questions > 1 ? "s" : ""}`);
  if (/^Blocked:/i.test(c.status)) reasons.push("blocked");
  const agentBusy = c.agent_state === "running" || c.agent_state === "queued";
  if (!agentBusy && human.some((l) => l.toLowerCase() === c.lane.toLowerCase())) {
    const i = p.lanes.indexOf(c.lane);
    reasons.push(c.lane.toLowerCase() === "evidence" ? "review evidence" : `move on from ${c.lane}${p.lanes[i + 1] ? ` → ${p.lanes[i + 1]}` : ""}`);
  }
  return reasons;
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
  // Questions and blocks first, then by most recently updated.
  const rank = (c: { reasons: string[] }) => (c.reasons.some((r) => /question|blocked/.test(r)) ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || b.updated_at.localeCompare(a.updated_at));
}

// ---------- one session per card ----------
/** The lane where a card gets its own Claude session (project setting, default "Spec"). */
export function sessionLane(p: Project): string {
  const want = p.session_lane ?? "Spec";
  return p.lanes.find((l) => l.toLowerCase() === want.toLowerCase()) ?? p.lanes[Math.min(1, p.lanes.length - 1)];
}

/**
 * Emits one `needs_session` (actor=system) when a card is at or past the session lane, before the
 * last lane, and has no session yet. The dispatcher listens for these with `lanes wait --kind needs_session`.
 */
function maybeRequestSession(cardId: number, by: Actor, reason: string) {
  const c = getCard(cardId)!;
  if (c.session_id || c.session_requested_at) return;
  const p = getProject(c.project_id)!;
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

export const DEFAULT_PLAYBOOK = `| Lane | What the card's session does | Who moves it on |
|---|---|---|
| **Backlog** | Nothing yet (it has no session). | Hari, or the orchestrator when triaging |
| **Spec** | Write the spec into the card (\`lanes card update --spec-file\`). Keep the status note current. | **You** → Design as soon as the spec is written |
| **Design** | Design pass, read-only: root cause, proposed change (files and size), an HTML mockup for UX changes, evidence plan. Put it in the card's spec or a linked artifact. | **You** → Decisions when the design is ready |
| **Decisions** | Turn every open choice into a \`lanes ask\` question with choices. Apply the answers to the spec/design. | **Hari** → Building |
| **Building** | Build it on a branch or worktree per the repo's rules (read its CLAUDE.md). Record the branch with \`lanes card update --branch\`. Run the tests. | **You** → Evidence when it's done and green |
| **Evidence** | Publish evidence (screenshots, test results) as an artifact, link it, attach key screenshots with \`lanes attach\`. | **Hari** → Approved, or back to Building with a comment |
| **Approved** | Land it per the repo's rules (merge, deploy, release steps). Keep the status note current. | **You** → Shipped once it's live |
| **Shipped** | Write the final status note, stop waiting, and end. | — |

For a lane not listed here, do what its name says, and ask Hari with \`lanes ask\` if that's unclear. If Hari moves the card backwards, redo that lane's work using his latest comments and answers. Treat every comment as an instruction for this card.`;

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

export function ask(cardId: number, text: string, choices: string[] | null, actor: Actor) {
  if (!getCard(cardId)) throw new HttpError(404, `card ${cardId} not found`);
  const r: any = db
    .query("INSERT INTO questions (card_id, asked_by, text, choices) VALUES (?, ?, ?, ?) RETURNING *")
    .get(cardId, actor, text, choices?.length ? JSON.stringify(choices) : null);
  addEvent(cardId, "asked", actor, { question_id: r.id, text, choices });
  touch(cardId);
  return { ...r, choices };
}

export function answer(questionId: number, text: string, actor: Actor) {
  const q: any = db.query("SELECT * FROM questions WHERE id = ?").get(questionId);
  if (!q) throw new HttpError(404, `question ${questionId} not found`);
  if (!text.trim()) throw new HttpError(400, "answer is empty");
  db.transaction(() => {
    db.query("UPDATE questions SET answer = ?, answered_at = ? WHERE id = ?").run(text, now(), questionId);
    addEvent(q.card_id, "answered", actor, { question_id: questionId, question: q.text, answer: text });
    touch(q.card_id);
  })();
  return db.query("SELECT * FROM questions WHERE id = ?").get(questionId);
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
const rowToAttachment = (r: any): Attachment => ({ ...r, url: `/api/attachments/${r.id}`, local_path: join(DATA_DIR, r.path) });

export function listAttachments(cardId: number): Attachment[] {
  return db.query("SELECT * FROM attachments WHERE card_id = ? ORDER BY id").all(cardId).map(rowToAttachment);
}
export function getAttachment(id: number): Attachment | null {
  const r = db.query("SELECT * FROM attachments WHERE id = ?").get(id);
  return r ? rowToAttachment(r) : null;
}

const MIME_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", "application/pdf": "pdf", "text/plain": "txt" };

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
  // With auto-agents on, the agent triages the card first; a structural card asks for a session when it moves to Spec.
  if (!(p.meta as any).auto_agent?.enabled) maybeRequestSession(card.id, "human", "created");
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
        ask(id, c.question.text, c.question.choices ?? null, "claude");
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

function addEvent(cardId: number, kind: string, actor: Actor, payload: unknown): Event {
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

export function eventsSince(f: { since: number; project?: string; actor?: string; card?: number; kinds?: string[]; limit?: number }): Event[] {
  const where = ["e.id > ?"];
  const args: any[] = [f.since];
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
