// Auto-agents: every new card in a project with auto-agents on gets a headless Claude Code run
// (`claude -p`) in the project's repo. The run triages the card (pointed fix vs structural) and, for a
// pointed fix, does it end to end per the repo's workflow. Runs are detached child processes, so they
// survive a Lanes restart; Lanes tracks them by pid and reads the outcome from their stream-json log.
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as store from "./db";
import { agentBrief, resumePrompt } from "./brief";

const MAX_RUNNING = Number(process.env.LANES_AGENT_MAX ?? 2);
const MAX_HOURS = Number(process.env.LANES_AGENT_MAX_HOURS ?? 8);
const CLAUDE = process.env.LANES_CLAUDE_BIN || Bun.which("claude") || join(process.env.HOME ?? "", ".local/bin/claude");
const TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Task", "TodoWrite", "WebFetch", "WebSearch"];
const LOG_DIR = join(store.DATA_DIR, "agents");
mkdirSync(LOG_DIR, { recursive: true });

store.db.exec(`
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'queued',   -- queued | running | done | failed | stopped | timed_out
  session_uuid TEXT,
  pid INTEGER,
  log_path TEXT,
  reason TEXT,                             -- why it started: added | manual
  summary TEXT,                            -- final message from the run
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agents_card ON agents(card_id);
CREATE INDEX IF NOT EXISTS idx_agents_state ON agents(state);
`);

for (const [col, def] of [["resume_uuid", "TEXT"], ["prompt", "TEXT"]]) {
  const cols = store.db.query("PRAGMA table_info(agents)").all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) store.db.exec(`ALTER TABLE agents ADD COLUMN ${col} ${def}`);
}

export type Agent = {
  id: number; card_id: number; state: string; session_uuid: string | null; pid: number | null; log_path: string | null;
  reason: string | null; summary: string | null; created_at: string; started_at: string | null; ended_at: string | null;
  resume_uuid: string | null; prompt: string | null;
};

export const autoEnabled = (p: store.Project) => !!(p.meta as any).auto_agent?.enabled;

export function setAuto(ref: string, enabled: boolean) {
  const p = store.getProject(ref);
  if (!p) throw new store.HttpError(404, `project ${ref} not found`);
  if (enabled && !p.repo_path) throw new store.HttpError(400, `project ${p.key} has no repo path (lanes project add ${p.key} --repo …)`);
  store.upsertProject(p.key, undefined, undefined, { meta: { ...p.meta, auto_agent: { enabled } } as any });
  return { project: p.key, enabled };
}

export const latestForCard = (cardId: number) =>
  (store.db.query("SELECT * FROM agents WHERE card_id = ? ORDER BY id DESC LIMIT 1").get(cardId) as Agent) ?? null;

export function listAgents(all = false): (Agent & { title: string; project: string })[] {
  return store.db
    .query(`SELECT a.*, c.title, p.key AS project FROM agents a JOIN cards c ON c.id = a.card_id JOIN projects p ON p.id = c.project_id
            ${all ? "" : "WHERE a.state IN ('queued','running') OR a.ended_at > datetime('now','-1 day')"} ORDER BY a.id DESC LIMIT 100`)
    .all() as any;
}

/** Queue a run for a card. No-op if one is already queued or running. */
export function enqueue(cardId: number, reason: string, actor: store.Actor = "system") {
  const c = store.getCard(cardId);
  if (!c) throw new store.HttpError(404, `card ${cardId} not found`);
  const p = store.getProject(c.project_id)!;
  if (!p.repo_path) throw new store.HttpError(400, `project ${p.key} has no repo path`);
  const live = store.db.query("SELECT id FROM agents WHERE card_id = ? AND state IN ('queued','running')").get(cardId);
  if (live) return latestForCard(cardId)!;
  // "Run again" continues the card's existing session (it keeps its context) instead of starting over.
  const last = reason === "manual"
    ? store.db.query("SELECT * FROM agents WHERE card_id = ? AND session_uuid IS NOT NULL ORDER BY id DESC LIMIT 1").get(cardId) as Agent | null
    : null;
  if (last?.session_uuid) {
    const what = "he asked you to continue (Run again). Act on his latest answers and comments below.";
    store.db.query("INSERT INTO agents (card_id, reason, resume_uuid, prompt) VALUES (?, ?, ?, ?)")
      .run(cardId, "run again", last.session_uuid, resumePrompt(cardId, what));
    store.addCardEvent(cardId, "agent_queued", actor === "human" ? "human" : "system", { reason: "resume", what });
    queueMicrotask(tick);
    return latestForCard(cardId)!;
  }
  store.db.query("INSERT INTO agents (card_id, reason) VALUES (?, ?)").run(cardId, reason);
  // A status here also tells an orchestrator's triage to skip this card (workflow: skip cards whose status is set).
  store.updateCard(cardId, { status: "Queued for the triage agent." }, "claude");
  store.addCardEvent(cardId, "agent_queued", actor === "human" ? "human" : "system", { reason });
  queueMicrotask(tick);
  return latestForCard(cardId)!;
}

/**
 * Hari acted on a card an agent owns (moved it, or commented): resume that card's session with the update.
 * Queued behind a run that's still going on the same card.
 */
const answerTimers = new Map<number, ReturnType<typeof setTimeout>>();
const ANSWER_IDLE_MS = Number(process.env.LANES_ANSWER_IDLE_SEC ?? 120) * 1000;

export function onHumanAction(e: { card_id: number | null; kind: string; actor: string; payload: any }) {
  if (!e.card_id || e.actor !== "human" || !["lane_moved", "commented", "answered", "answered_idle", "answered_batch"].includes(e.kind)) return;
  const c = store.getCard(e.card_id);
  if (!c) return;
  // Answers resume the agent once nothing is left open, or 2 minutes after the last answer (a question can stop
  // mattering, e.g. "if A: …" when he rejected A). Several answers in a row make one run.
  if (e.kind.startsWith("answered")) { clearTimeout(answerTimers.get(c.id)); answerTimers.delete(c.id); }
  if (e.kind === "answered") {
    if ((c as any).open_questions > 0) {
      answerTimers.set(c.id, setTimeout(() => { answerTimers.delete(c.id); onHumanAction({ ...e, kind: "answered_idle" }); }, ANSWER_IDLE_MS));
      return;
    }
  }
  const p = store.getProject(c.project_id)!;
  if (!autoEnabled(p)) return;
  const last = store.db.query("SELECT * FROM agents WHERE card_id = ? AND session_uuid IS NOT NULL ORDER BY id DESC LIMIT 1").get(c.id) as Agent | null;
  if (!last?.session_uuid) return;
  if (e.kind === "lane_moved" && /^backlog$/i.test(e.payload.to)) return;
  const what = e.kind === "lane_moved" ? `he moved it from ${e.payload.from} to ${e.payload.to}.`
    : e.kind.startsWith("answered") ? "he answered your questions (see below; any still open he skipped, so use your judgement or the default)."
    : `he commented: "${e.payload.text}"`;
  // Fold a move that follows a comment (Send back) into one resume: drop a resume still waiting in the queue.
  store.db.query("DELETE FROM agents WHERE card_id = ? AND state = 'queued' AND resume_uuid IS NOT NULL").run(c.id);
  store.db.query("INSERT INTO agents (card_id, reason, resume_uuid, prompt) VALUES (?, ?, ?, ?)")
    .run(c.id, e.kind === "lane_moved" ? `moved to ${e.payload.to}` : e.kind.startsWith("answered") ? "answers" : "comment", last.session_uuid, resumePrompt(c.id, what));
  store.addCardEvent(c.id, "agent_queued", "system", { reason: "resume", what });
  queueMicrotask(tick);
}

/** Called for every new human-captured card. */
export function onCardAdded(cardId: number) {
  const c = store.getCard(cardId);
  if (!c) return;
  const p = store.getProject(c.project_id)!;
  if (autoEnabled(p)) enqueue(cardId, "added");
}

function childEnv(cardId: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Don't leak the identity of whichever Claude session started this Lanes server.
    if (v === undefined || /^(CLAUDE_CODE_|CLAUDECODE|CLAUDE_AGENT_SDK|__CF|CLAUDE_PREVIEW)/.test(k)) continue;
    env[k] = v;
  }
  env.LANES_URL = `http://localhost:${process.env.LANES_PORT ?? 4747}`;
  env.LANES_CARD = String(cardId);
  env.FFFT_BUILD_OWNER = `lanes-card-${cardId}`;
  if (process.env.LANES_TOKEN) env.LANES_TOKEN = process.env.LANES_TOKEN;
  return env;
}

/**
 * Launches `claude` fully detached from this server: own session (setsid), parent re-homed to launchd,
 * output appended to the run's log. Nothing that stops Lanes (Ctrl-C, a tool killing its process tree
 * or group) can take a run down with it. Returns the claude pid.
 */
function launch(args: string[], cwd: string, env: Record<string, string>, log: string): number | null {
  const script = 'nohup perl -MPOSIX -e "POSIX::setsid(); exec @ARGV" "$@" >>"$LANES_LOG" 2>&1 </dev/null & echo $!';
  const r = Bun.spawnSync(["/bin/sh", "-c", script, "sh", CLAUDE, ...args], { cwd, env: { ...env, LANES_LOG: log } });
  const pid = Number(r.stdout.toString().trim());
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** Permission rules for every run: no file edits inside the primary checkout (work happens in build lanes). */
function settingsFor(repo: string): string {
  const abs = "/" + repo.replace(/\/+$/, "");
  return JSON.stringify({ permissions: { deny: [`Edit(${abs}/**)`] } });
}

function start(a: Agent) {
  const c = store.getCard(a.card_id);
  if (!c) { finish(a, "failed", "card was deleted"); return; }
  const p = store.getProject(c.project_id)!;
  const resume = a.resume_uuid;
  const uuid = resume ?? crypto.randomUUID();
  const log = join(LOG_DIR, `card-${c.id}-run-${a.id}.jsonl`);
  const prompt = a.prompt ?? agentBrief(c.id, uuid);
  const args = [
    "-p", prompt,
    ...(resume ? ["--resume", resume] : ["--session-id", uuid, "--name", `Lanes #${c.id}: ${c.title}`.slice(0, 80)]),
    "--output-format", "stream-json", "--verbose",
    "--permission-mode", "acceptEdits", "--allowedTools", ...TOOLS,
    "--settings", settingsFor(p.repo_path!),
  ];
  const pid = launch(args, p.repo_path!, childEnv(c.id), log);
  if (!pid) { finish(a, "failed", `could not start ${CLAUDE}`); return; }
  store.db.query("UPDATE agents SET state = 'running', session_uuid = ?, pid = ?, log_path = ?, started_at = ? WHERE id = ?")
    .run(uuid, pid, log, new Date().toISOString(), a.id);
  // Record the run's session on the card (keep a desktop local_… id first if one is there).
  const ids = (c.session_id ?? "").split(/\s+/).filter((x) => x && !/^[0-9a-f-]{36}$/.test(x));
  store.db.query("UPDATE cards SET session_id = ? WHERE id = ?").run([...ids, uuid].join(" "), c.id);
  store.addCardEvent(c.id, "agent_started", "system", { agent_id: a.id, session: uuid, resumed: !!resume });
}

const getAgent = (id: number) => store.db.query("SELECT * FROM agents WHERE id = ?").get(id) as Agent | null;

function alive(pid: number | null) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The stream-json log's final `result` line, if the run got that far. */
function resultOf(log: string | null): { ok: boolean; text: string } | null {
  if (!log || !existsSync(log)) return null;
  const size = statSync(log).size;
  const tail = readFileSync(log, "utf8").slice(Math.max(0, size - 200_000)).trim().split("\n").reverse();
  for (const line of tail) {
    try {
      const j = JSON.parse(line);
      if (j.type === "result") return { ok: !j.is_error && j.subtype === "success", text: String(j.result ?? j.subtype ?? "") };
    } catch {}
  }
  return null;
}

function finish(a: Agent, state: string, summary: string) {
  store.db.query("UPDATE agents SET state = ?, summary = ?, ended_at = ? WHERE id = ?").run(state, summary.slice(0, 4000), new Date().toISOString(), a.id);
  if (!store.getCard(a.card_id)) return;
  store.addCardEvent(a.card_id, "agent_finished", "system", { agent_id: a.id, state, summary: summary.slice(0, 6000) });
  // An auth failure isn't the card's fault: re-queue it so it runs once the CLI is logged in again.
  if (state === "failed" && /Failed to authenticate|not logged in|Invalid API key|OAuth/i.test(summary)) {
    auth = { ok: false, checkedAt: Date.now(), detail: "The claude CLI isn't logged in. Run `claude auth login` in a terminal; queued cards start once it is." };
    store.db.query("INSERT INTO agents (card_id, reason) VALUES (?, 'retry after login')").run(a.card_id);
    store.updateCard(a.card_id, { status: "Queued for the triage agent (waiting for the claude CLI login)." }, "claude");
    return;
  }
  if (state !== "done") {
    const c = store.getCard(a.card_id)!;
    if (/^Queued for the triage agent|^Agent /.test(c.status) || !c.status)
      store.updateCard(a.card_id, { status: `Blocked: the agent run ${state === "timed_out" ? "timed out" : state}. ${summary.slice(0, 200)}` }, "claude");
  }
}

export function stop(cardId: number) {
  const a = latestForCard(cardId);
  if (!a || !["queued", "running"].includes(a.state)) throw new store.HttpError(409, `no running agent for card ${cardId}`);
  if (a.pid && alive(a.pid)) { try { process.kill(-a.pid, "SIGTERM"); } catch { try { process.kill(a.pid, "SIGTERM"); } catch {} } }
  finish(a, "stopped", "Stopped from Lanes.");
  return getAgent(a.id);
}

// ---------- CLI login check: queued runs wait while `claude` isn't logged in ----------
let auth: { ok: boolean; checkedAt: number; detail: string } = { ok: true, checkedAt: 0, detail: "" };
function authOk(): boolean {
  if (Date.now() - auth.checkedAt < (auth.ok ? 10 * 60_000 : 30_000)) return auth.ok;
  try {
    const r = Bun.spawnSync([CLAUDE, "auth", "status"], { env: childEnv(0), timeout: 15_000 });
    const j = JSON.parse(r.stdout.toString() || "{}");
    auth = { ok: !!j.loggedIn, checkedAt: Date.now(), detail: j.loggedIn ? "" : "The claude CLI isn't logged in. Run `claude auth login` in a terminal; queued cards start once it is." };
  } catch (e) {
    auth = { ok: false, checkedAt: Date.now(), detail: `Couldn't run ${CLAUDE} (${(e as Error).message}).` };
  }
  return auth.ok;
}
export const runnerStatus = () => ({ cli: CLAUDE, logged_in: auth.ok, problem: auth.detail || null, max_running: MAX_RUNNING, max_hours: MAX_HOURS });

let ticking = false;
export function tick() {
  if (ticking) return;
  ticking = true;
  try {
    // 1. Reap finished or overdue runs.
    for (const a of store.db.query("SELECT * FROM agents WHERE state = 'running'").all() as Agent[]) {
      const overdue = a.started_at && Date.now() - Date.parse(a.started_at) > MAX_HOURS * 3600_000;
      if (alive(a.pid) && !overdue) continue;
      if (overdue && alive(a.pid)) {
        try { process.kill(-a.pid!, "SIGTERM"); } catch { try { process.kill(a.pid!, "SIGTERM"); } catch {} }
        finish(a, "timed_out", `Ran longer than ${MAX_HOURS} h.`);
        continue;
      }
      const r = resultOf(a.log_path);
      finish(a, r?.ok ? "done" : "failed", r?.text || "The run ended without a result (see its log).");
    }
    // 2. Start queued runs up to the limit.
    let running = (store.db.query("SELECT COUNT(*) AS n FROM agents WHERE state = 'running'").get() as any).n as number;
    const queued = store.db.query("SELECT * FROM agents WHERE state = 'queued' ORDER BY id").all() as Agent[];
    if (queued.length && !authOk()) return;
    for (const a of queued) {
      if (running >= MAX_RUNNING) break;
      // Never two runs on one card (they'd share a session).
      if (store.db.query("SELECT 1 FROM agents WHERE card_id = ? AND state = 'running'").get(a.card_id)) continue;
      start(a);
      running++;
    }
  } catch (e) {
    console.error("agents tick failed:", e);
  } finally {
    ticking = false;
  }
}

export function startRunner() {
  setInterval(tick, 10_000);
  setTimeout(tick, 1_000);
}

/** Human-readable transcript lines from a run's stream-json log. */
export function readableLog(cardId: number, agentId?: number, max = 300): { agent: Agent | null; lines: string[] } {
  const a = agentId ? getAgent(agentId) : latestForCard(cardId);
  if (!a?.log_path || !existsSync(a.log_path)) return { agent: a, lines: [] };
  const lines: string[] = [];
  for (const raw of readFileSync(a.log_path, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    let j: any;
    try { j = JSON.parse(raw); } catch { lines.push(raw.slice(0, 300)); continue; }
    if (j.type === "assistant") {
      for (const part of j.message?.content ?? []) {
        if (part.type === "text" && part.text?.trim()) lines.push(`💬 ${part.text.trim()}`);
        else if (part.type === "tool_use") {
          const i = part.input ?? {};
          const what = i.command ?? i.file_path ?? i.pattern ?? i.description ?? i.url ?? i.query ?? "";
          lines.push(`▸ ${part.name}${what ? `: ${String(what).replace(/\s+/g, " ").slice(0, 220)}` : ""}`);
        }
      }
    } else if (j.type === "result") {
      lines.push(`■ finished (${j.subtype}${j.is_error ? ", error" : ""}) after ${Math.round((j.duration_ms ?? 0) / 60000)} min`);
    }
  }
  return { agent: a, lines: lines.slice(-max) };
}
