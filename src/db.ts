import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_LANES = ["Inbox", "Spec", "Design", "Decisions", "Building", "Evidence", "Approved", "Shipped"];

export type Actor = "human" | "claude";

const path = process.env.LANES_DB ?? join(import.meta.dir, "..", "data", "lanes.db");
mkdirSync(dirname(path), { recursive: true });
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
CREATE INDEX IF NOT EXISTS idx_cards_project ON cards(project_id, lane);
CREATE INDEX IF NOT EXISTS idx_events_card ON events(card_id);
CREATE INDEX IF NOT EXISTS idx_events_actor ON events(actor, id);
`);

const now = () => new Date().toISOString();

// ---------- projects ----------
export type Project = { id: number; name: string; repo_path: string | null; lanes: string[]; created_at: string };
const rowToProject = (r: any): Project => ({ ...r, lanes: JSON.parse(r.lanes) });

export function listProjects(): Project[] {
  return db.query("SELECT * FROM projects ORDER BY name").all().map(rowToProject);
}
export function getProject(ref: string | number): Project | null {
  const r =
    typeof ref === "number" || /^\d+$/.test(String(ref))
      ? db.query("SELECT * FROM projects WHERE id = ?").get(Number(ref))
      : db.query("SELECT * FROM projects WHERE name = ? COLLATE NOCASE").get(String(ref));
  return r ? rowToProject(r) : null;
}
export function upsertProject(name: string, repo_path?: string | null, lanes?: string[]): Project {
  const existing = getProject(name);
  if (existing) {
    db.query("UPDATE projects SET repo_path = COALESCE(?, repo_path), lanes = COALESCE(?, lanes) WHERE id = ?").run(
      repo_path ?? null,
      lanes ? JSON.stringify(lanes) : null,
      existing.id,
    );
    return getProject(existing.id)!;
  }
  const r = db
    .query("INSERT INTO projects (name, repo_path, lanes) VALUES (?, ?, ?) RETURNING *")
    .get(name, repo_path ?? null, JSON.stringify(lanes ?? DEFAULT_LANES));
  return rowToProject(r);
}

// ---------- cards ----------
export type Card = {
  id: number; project_id: number; project: string; title: string; spec: string; lane: string;
  session_id: string | null; status: string; position: number; created_at: string; updated_at: string;
  open_questions: number;
};
const CARD_SELECT = `
  SELECT c.*, p.name AS project,
    (SELECT COUNT(*) FROM questions q WHERE q.card_id = c.id AND q.answer IS NULL) AS open_questions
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
  const sql = `${CARD_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.position, c.updated_at DESC`;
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
  const project = getProject(card.project_id)!;
  return { ...card, lanes: project.lanes, repo_path: project.repo_path, links, questions, events };
}

function resolveLane(p: Project, lane: string): string {
  const hit = p.lanes.find((l) => l.toLowerCase() === lane.toLowerCase());
  if (!hit) throw new HttpError(400, `unknown lane "${lane}" for project ${p.name}; lanes: ${p.lanes.join(", ")}`);
  return hit;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function createCard(
  input: { project: string; title: string; lane?: string; spec?: string; session_id?: string; status?: string },
  actor: Actor,
) {
  if (!input.project || !input.title) throw new HttpError(400, "project and title are required");
  const p = getProject(input.project) ?? upsertProject(input.project);
  const lane = resolveLane(p, input.lane ?? p.lanes[0]);
  return db.transaction(() => {
    const r: any = db
      .query(
        `INSERT INTO cards (project_id, title, spec, lane, session_id, status, position)
         VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM cards)) RETURNING id`,
      )
      .get(p.id, input.title, input.spec ?? "", lane, input.session_id ?? null, input.status ?? "");
    addEvent(r.id, "created", actor, { title: input.title, lane });
    return getCard(r.id)!;
  })();
}

export function updateCard(
  id: number,
  patch: { lane?: string; status?: string; session_id?: string; spec?: string; title?: string; position?: number },
  actor: Actor,
) {
  const card = getCard(id);
  if (!card) throw new HttpError(404, `card ${id} not found`);
  const p = getProject(card.project_id)!;
  return db.transaction(() => {
    const changed: Record<string, unknown> = {};
    if (patch.lane !== undefined) {
      const lane = resolveLane(p, patch.lane);
      if (lane !== card.lane) {
        db.query("UPDATE cards SET lane = ?, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM cards) WHERE id = ?").run(lane, id);
        addEvent(id, "lane_moved", actor, { from: card.lane, to: lane, title: card.title });
      }
    }
    for (const k of ["status", "session_id", "spec", "title", "position"] as const) {
      if (patch[k] !== undefined && patch[k] !== (card as any)[k]) {
        db.query(`UPDATE cards SET ${k} = ? WHERE id = ?`).run(patch[k] as any, id);
        changed[k] = k === "spec" ? `${String(patch[k]).length} chars` : patch[k];
      }
    }
    if (Object.keys(changed).length && !(Object.keys(changed).length === 1 && "position" in changed)) {
      addEvent(id, "updated", actor, changed);
    }
    db.query("UPDATE cards SET updated_at = ? WHERE id = ?").run(now(), id);
    return getCard(id)!;
  })();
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

export function maxEventId(): number {
  return (db.query("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as any).m;
}

export function eventsSince(f: { since: number; project?: string; actor?: string; limit?: number }): Event[] {
  const where = ["e.id > ?"];
  const args: any[] = [f.since];
  if (f.actor) { where.push("e.actor = ?"); args.push(f.actor); }
  if (f.project) {
    const p = getProject(f.project);
    if (!p) return [];
    where.push("e.project_id = ?");
    args.push(p.id);
  }
  args.push(f.limit ?? 100);
  return db
    .query(
      `SELECT e.*, p.name AS project, c.title AS card_title FROM events e
       LEFT JOIN projects p ON p.id = e.project_id LEFT JOIN cards c ON c.id = e.card_id
       WHERE ${where.join(" AND ")} ORDER BY e.id LIMIT ?`,
    )
    .all(...args)
    .map(rowToEvent);
}
