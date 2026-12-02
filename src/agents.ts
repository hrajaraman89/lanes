// Auto-agents: every new card in a project with auto-agents on gets a headless Claude Code run
// (`claude -p`) in the project's repo. The run triages the card in Backlog; once Hari (or an orchestrator, with
// --start-agent) moves it to Ready it
// builds it, hands it to Review, and after his Approve lands and ships it. Runs are detached child processes, so they
// survive a Lanes restart; Lanes tracks them by pid and reads the outcome from their stream-json log.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import * as store from "./db";
import { agentBrief, resumePrompt } from "./brief";

const MAX_RUNNING = Number(process.env.LANES_AGENT_MAX ?? 4);
const MAX_HOURS = Number(process.env.LANES_AGENT_MAX_HOURS ?? 8);
const CLAUDE = process.env.LANES_CLAUDE_BIN || Bun.which("claude") || join(process.env.HOME ?? "", ".local/bin/claude");
const TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Task", "TodoWrite", "WebFetch", "WebSearch"];
const LOG_DIR = join(store.DATA_DIR, "agents");
// Build-lane claims (ffft's scripts/lane_claim.sh): <dir>/lane-<n>.claim/{owner,card,pid,since}.
const CLAIM_DIR = process.env.LANES_CLAIM_DIR || join(process.env.HOME ?? "", ".ffft-lanes");
const LANE_CHECK_MS = Number(process.env.LANES_LANE_CHECK_SEC ?? 30) * 1000;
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
  if (c.archived_at) throw new store.HttpError(409, `card ${cardId} is archived; unarchive it first`);
  if (c.group_key) throw new store.HttpError(409, `card ${cardId} is in group ${c.group_key}: its owner session (${c.group_session ?? "none set"}) handles it, not a card agent. lanes group remove ${c.group_key} ${cardId} to run one.`);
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
  const kinds = ["lane_moved", "commented", "answered", "answered_idle", "answered_batch", "approved", "rework"];
  if (!e.card_id || e.actor !== "human" || !kinds.includes(e.kind)) return;
  route(e);
}

/**
 * An orchestrator moved a card to Ready and asked for its agent (`lanes card update <id> --lane Ready --start-agent`):
 * treat it like Hari's move (start the build run, or resume the card's session). Agent moves to Ready don't do this
 * by themselves, so a card's own agent or a group owner moving cards never spawns extra agents. Grouped cards never
 * start one. Returns whether a run was queued.
 */
export function onOrchestratorReady(cardId: number, from: string): { started: boolean; why?: string } {
  const c = store.getCard(cardId);
  if (!c) throw new store.HttpError(404, `card ${cardId} not found`);
  if (!/^ready$/i.test(c.lane)) return { started: false, why: `card is in ${c.lane}, not Ready` };
  if (c.group_key) return { started: false, why: `card is in group ${c.group_key}; its owner session builds it` };
  if (!autoEnabled(store.getProject(c.project_id)!)) return { started: false, why: "auto-agents are off for this project" };
  // Needs Hari = no: the card's own run moves it to Ready and keeps building; don't queue a second run behind it.
  const live = latestForCard(cardId);
  if (c.needs_hari === "no" && live && (live.state === "running" || live.state === "queued"))
    return { started: false, why: `the card's agent is already ${live.state} and builds it (needs_hari is no)` };
  const before = store.db.query("SELECT COALESCE(MAX(id), 0) AS m FROM agents WHERE card_id = ?").get(cardId) as { m: number };
  route({ card_id: cardId, kind: "lane_moved", actor: "claude", payload: { from, to: c.lane } });
  const after = store.db.query("SELECT COALESCE(MAX(id), 0) AS m FROM agents WHERE card_id = ?").get(cardId) as { m: number };
  return after.m > before.m ? { started: true } : { started: false, why: "a run is already queued or running" };
}

function route(e: { card_id: number | null; kind: string; actor: string; payload: any }) {
  if (!e.card_id) return;
  const c = store.getCard(e.card_id);
  if (!c || c.archived_at) return;
  // A grouped card has no agent of its own: the group's owner session gets this event through `lanes wait --group`.
  if (c.group_key) { clearTimeout(answerTimers.get(c.id)); answerTimers.delete(c.id); return; }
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
  if (e.kind === "lane_moved" && (/^backlog$/i.test(e.payload.to) || e.payload.to === p.lanes[p.lanes.length - 1])) return;
  const last = store.db.query("SELECT * FROM agents WHERE card_id = ? AND session_uuid IS NOT NULL ORDER BY id DESC LIMIT 1").get(c.id) as Agent | null;
  if (!last?.session_uuid) {
    // Moved to Ready before any agent ran on it (captured before auto-agents, or triage still queued): start one.
    if (e.kind === "lane_moved" && /^ready$/i.test(e.payload.to)) enqueue(c.id, "ready");
    return;
  }
  const mockup = e.kind === "answered" && e.payload?.kind === "mockup";
  const who = e.actor === "human" ? "he" : "the orchestrator";
  const what = e.kind === "lane_moved" ? (/^ready$/i.test(e.payload.to) ? `${who} moved it from ${e.payload.from} to Ready: build it.` : `${who} moved it from ${e.payload.from} to ${e.payload.to}.`)
    : e.kind === "approved" ? "he tapped Approve on your evidence: land it and ship it."
    : e.kind === "rework" ? `he tapped Rework on your evidence and it's back in ${e.payload.to}. His comment: "${e.payload.text}"`
    : mockup ? (/^approve/i.test(e.payload.answer) ? "he approved your mockup: build it." : `he asked for mockup changes: "${e.payload.answer}"`)
    : e.kind.startsWith("answered") ? "he answered your questions (see below; any still open he skipped, so use your judgement or the default)."
    : `he commented: "${e.payload.text}"`;
  queueResume(c.id, last.session_uuid, e.kind === "lane_moved" ? `moved to ${e.payload.to}` : e.kind.startsWith("answered") ? "answers" : e.kind === "commented" ? "comment" : e.kind, what);
}

/** Queue a resume of the card's session, replacing one still waiting in the queue (one run carries the latest state). */
function queueResume(cardId: number, uuid: string, reason: string, what: string) {
  store.db.query("DELETE FROM agents WHERE card_id = ? AND state = 'queued' AND resume_uuid IS NOT NULL").run(cardId);
  store.db.query("INSERT INTO agents (card_id, reason, resume_uuid, prompt) VALUES (?, ?, ?, ?)").run(cardId, reason, uuid, resumePrompt(cardId, what));
  store.addCardEvent(cardId, "agent_queued", "system", { reason: "resume", what });
  queueMicrotask(tick);
}

/** Lanes applied the default to questions left open too long: resume the card's agent once none are left open. */
export function onDefaultsApplied(cardId: number) {
  const c = store.getCard(cardId);
  if (!c || c.archived_at || c.group_key || c.open_questions > 0) return;
  const p = store.getProject(c.project_id)!;
  if (!autoEnabled(p)) return;
  const last = store.db.query("SELECT * FROM agents WHERE card_id = ? AND session_uuid IS NOT NULL ORDER BY id DESC LIMIT 1").get(c.id) as Agent | null;
  if (!last?.session_uuid) return;
  queueResume(c.id, last.session_uuid, "defaults applied",
    `Hari didn't answer within ${store.QUESTION_DEFAULT_HOURS} h, so Lanes applied your stated defaults (see below). Carry on with them.`);
}

/** Called for every new human-captured card. */
export function onCardAdded(cardId: number) {
  const c = store.getCard(cardId);
  if (!c || c.group_key) return;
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
  try { finishInner(a, state, summary); } finally { reapClaims(a.card_id); }
}

const hasLiveRun = (cardId: number) => !!store.db.query("SELECT 1 FROM agents WHERE card_id = ? AND state IN ('queued','running')").get(cardId);

/** Card ids that hold a lane claim. */
function claimedCards(): Set<string> {
  const out = new Set<string>();
  if (!existsSync(CLAIM_DIR)) return out;
  for (const name of readdirSync(CLAIM_DIR)) {
    if (!/^lane-\d+\.claim$/.test(name)) continue;
    try { out.add(readFileSync(join(CLAIM_DIR, name, "card"), "utf8").trim()); } catch {}
  }
  return out;
}

/** A run ended (done, failed, stopped, timed out): drop its card's lane claims, unless the card has another run queued or running. */
function reapClaims(cardId: number, why = "the card's run ended without releasing it") {
  if (hasLiveRun(cardId) || !existsSync(CLAIM_DIR)) return;
  for (const name of readdirSync(CLAIM_DIR)) {
    if (!/^lane-\d+\.claim$/.test(name)) continue;
    const dir = join(CLAIM_DIR, name);
    let card = "";
    try { card = readFileSync(join(dir, "card"), "utf8").trim(); } catch { continue; }
    if (card !== String(cardId)) continue;
    rmSync(dir, { recursive: true, force: true });
    console.log(`agents: released ${name} held by card #${cardId} (${why})`);
    store.addCardEvent(cardId, "lane_released", "system", { lane: name.replace(/\.claim$/, ""), why });
  }
}

/**
 * Cards whose run ended with status "Waiting for lane": once lanes are READY (per the project's own
 * scripts/lane_ready.sh), resume the oldest waiters, one per READY lane. Waiting uses no run slot.
 */
let lastLaneCheck = 0;
let laneCheckBusy = false;
async function wakeLaneWaiters() {
  if (laneCheckBusy || Date.now() - lastLaneCheck < LANE_CHECK_MS) return;
  const waiting = store.db.query(`
    SELECT c.id, c.project_id, (SELECT MAX(COALESCE(a.ended_at, a.created_at)) FROM agents a WHERE a.card_id = c.id) AS since
    FROM cards c
    WHERE c.status LIKE 'Waiting for lane%' AND c.archived_at IS NULL AND c.group_key IS NULL
      AND EXISTS (SELECT 1 FROM agents a WHERE a.card_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.card_id = c.id AND a.state IN ('queued','running'))
    ORDER BY since`).all() as { id: number; project_id: number; since: string }[];
  if (!waiting.length) return;
  lastLaneCheck = Date.now();
  laneCheckBusy = true;
  try {
    const byProject = new Map<number, number[]>();
    for (const w of waiting) byProject.set(w.project_id, [...(byProject.get(w.project_id) ?? []), w.id]);
    for (const [pid, cards] of byProject) {
      const p = store.getProject(pid);
      const script = p?.repo_path ? join(p.repo_path, "scripts/lane_ready.sh") : "";
      if (!p || !autoEnabled(p) || !existsSync(script)) continue;
      // Cards with a queued or running run keep their claims; passing them means lane_ready.sh never calls back into us.
      const active = (store.db.query("SELECT DISTINCT card_id FROM agents WHERE state IN ('queued','running')").all() as { card_id: number }[]).map((r) => r.card_id);
      const proc = Bun.spawn(["/bin/bash", script], { cwd: p.repo_path!, env: { ...process.env, FFFT_LANE_ACTIVE_CARDS: active.join(" ") }, stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => proc.kill(), 60_000);
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      clearTimeout(timer);
      const ready = out.split("\n").filter((l) => /^lane-\d+: READY$/.test(l.trim())).map((l) => l.split(":")[0]);
      // Runs already woken for a lane that haven't claimed one yet (queued, or started in the last 5 minutes).
      const claimed = claimedCards();
      const pending = (store.db.query(`SELECT a.card_id FROM agents a JOIN cards c ON c.id = a.card_id
        WHERE a.reason = 'lane free' AND c.project_id = ?
          AND (a.state = 'queued' OR (a.state = 'running' AND a.started_at > ?))`).all(pid, new Date(Date.now() - 5 * 60_000).toISOString()) as { card_id: number }[])
        .filter((r) => !claimed.has(String(r.card_id))).length;
      const slots = Math.max(0, ready.length - pending);
      for (const cardId of cards.slice(0, slots)) {
        if (hasLiveRun(cardId)) continue;
        const what = `a build lane is free (${ready.join(", ")} READY just now). Claim one with lane_claim.sh and carry on; if someone beat you to it, set "Waiting for lane" again and end.`;
        const last = store.db.query("SELECT * FROM agents WHERE card_id = ? AND session_uuid IS NOT NULL ORDER BY id DESC LIMIT 1").get(cardId) as Agent | null;
        if (last?.session_uuid)
          store.db.query("INSERT INTO agents (card_id, reason, resume_uuid, prompt) VALUES (?, 'lane free', ?, ?)").run(cardId, last.session_uuid, resumePrompt(cardId, what));
        else store.db.query("INSERT INTO agents (card_id, reason) VALUES (?, 'lane free')").run(cardId);
        store.addCardEvent(cardId, "agent_queued", "system", { reason: "lane free", what });
      }
      if (slots) queueMicrotask(tick);
    }
  } catch (e) {
    console.error("agents lane check failed:", e);
  } finally {
    laneCheckBusy = false;
  }
}

function finishInner(a: Agent, state: string, summary: string) {
  store.db.query("UPDATE agents SET state = ?, summary = ?, ended_at = ? WHERE id = ?").run(state, summary.slice(0, 4000), new Date().toISOString(), a.id);
  const card = store.getCard(a.card_id);
  if (!card) return;
  store.addCardEvent(a.card_id, "agent_finished", "system", { agent_id: a.id, state, summary: summary.slice(0, 6000) });
  if (card.archived_at) return; // archived by Hari: no retries, keep his "Archived: …" status
  if (card.group_key) return;    // joined a group: the owner session handles it now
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

/**
 * Hari archived the card: drop its queued runs, stop a running one, and release any build-lane claim it holds
 * (the same reaper a finished run goes through). Returns what it did.
 */
export function onArchived(cardId: number) {
  return detach(cardId, "Card archived by Hari.", "the card was archived");
}

/**
 * The card joined a group: its own agent stops for good (queued runs dropped, a running one stopped, the idle-answer
 * timer cleared). Its build-lane claim is released only if the card itself holds one; the owner claims its own lane.
 */
export function onGrouped(cardId: number, group: string) {
  const r = detach(cardId, `Card joined group ${group}; its owner session handles it.`, `the card joined group ${group}`);
  const c = store.getCard(cardId);
  if (c && (/^Queued for the triage agent|^Agent /.test(c.status) || !c.status))
    store.updateCard(cardId, { status: `In group ${group}; its owner session handles this card.` }, "system");
  return r;
}

function detach(cardId: number, summary: string, why: string) {
  const dequeued = store.db.query("DELETE FROM agents WHERE card_id = ? AND state = 'queued'").run(cardId).changes;
  let stopped = 0;
  for (const a of store.db.query("SELECT * FROM agents WHERE card_id = ? AND state = 'running'").all(cardId) as Agent[]) {
    if (a.pid && alive(a.pid)) { try { process.kill(-a.pid, "SIGTERM"); } catch { try { process.kill(a.pid, "SIGTERM"); } catch {} } }
    finish(a, "stopped", summary);
    stopped++;
  }
  clearTimeout(answerTimers.get(cardId)); answerTimers.delete(cardId);
  const before = claimedCards().has(String(cardId));
  reapClaims(cardId, why);
  return { dequeued, stopped, released_claim: before && !claimedCards().has(String(cardId)) };
}

/** Adds cards to a group and stops each newly joined card's own agent (queued or running triage, answer timer). */
export function joinGroup(key: string, cards: unknown[], actor: store.Actor) {
  const ids = cards.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const { added } = store.addToGroup(key, ids, actor);
  const agents_stopped = Object.fromEntries(added.map((id) => [id, onGrouped(id, key)]));
  return { ...store.getGroup(key)!, added, agents_stopped };
}

/** Test hook: is an idle-answer timer pending for this card? */
export const hasAnswerTimer = (cardId: number) => answerTimers.has(cardId);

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
    // 2. Resume cards waiting for a build lane once one is READY (async; queues runs for step 3 on a later tick).
    void wakeLaneWaiters();
    // 3. Start queued runs up to the limit.
    let running = (store.db.query("SELECT COUNT(*) AS n FROM agents WHERE state = 'running'").get() as any).n as number;
    // A card resumed because a lane just freed up goes first, while the lane is still free.
    const queued = store.db.query("SELECT * FROM agents WHERE state = 'queued' ORDER BY (reason = 'lane free') DESC, id").all() as Agent[];
    if (queued.length && !authOk()) return;
    for (const a of queued) {
      if (running >= MAX_RUNNING) break;
      // Never two runs on one card (they'd share a session).
      if (store.db.query("SELECT 1 FROM agents WHERE card_id = ? AND state = 'running'").get(a.card_id)) continue;
      const qc = store.getCard(a.card_id);
      if (qc?.archived_at || qc?.group_key) { store.db.query("DELETE FROM agents WHERE id = ?").run(a.id); continue; }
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

// ---------- build lanes (read-only view: which card holds which lane, and the build lock) ----------
const BUILD_LOCK_DIR = process.env.LANES_BUILD_LOCK_DIR || join(process.env.HOME ?? "", ".ffft-build-lane");
/** How many build lanes a project has (project meta build_lanes, else LANES_BUILD_LANES, default 3). */
export const buildLaneCount = (p: store.Project) => Number((p.meta as any).build_lanes) || Number(process.env.LANES_BUILD_LANES) || 3;
const readIn = (dir: string, f: string) => { try { return readFileSync(join(dir, f), "utf8").trim(); } catch { return ""; } };

export function buildLanes(projectRef?: string) {
  const projects = projectRef ? [store.getProject(projectRef)].filter(Boolean) as store.Project[] : store.listProjects().filter((p) => p.repo_path);
  const p = projects.find((x) => x.repo_path);
  if (!p?.repo_path) return { lanes: [], count: 0, stray: [], lock: null, queue: [] };
  const repo = p.repo_path.replace(/\/+$/, "");
  const parent = join(repo, "..");
  const base = repo.split("/").pop()!;
  // The configured lanes 1..N are the rows; any other <repo>-lane-K folder or lane-K claim is a stray, shown as a note.
  const count = buildLaneCount(p);
  const nums = Array.from({ length: count }, (_, i) => i + 1);
  const strays = new Set<number>();
  try { for (const n of readdirSync(parent)) { const m = n.match(new RegExp(`^${base}-lane-(\\d+)$`)); if (m && !(Number(m[1]) >= 1 && Number(m[1]) <= count)) strays.add(Number(m[1])); } } catch {}
  if (existsSync(CLAIM_DIR)) for (const n of readdirSync(CLAIM_DIR)) { const m = n.match(/^lane-(\d+)\.claim$/); if (m && !(Number(m[1]) >= 1 && Number(m[1]) <= count)) strays.add(Number(m[1])); }
  // The build lock: owner, pid, since, what it's running, and "branch …, in <folder>".
  const lockDir = join(BUILD_LOCK_DIR, "lock");
  const lock = existsSync(lockDir) ? {
    owner: readIn(lockDir, "owner").split(" ")[0], pid: Number(readIn(lockDir, "pid")) || null,
    since: Number(readIn(lockDir, "since")) ? new Date(Number(readIn(lockDir, "since")) * 1000).toISOString() : null,
    what: readIn(lockDir, "what"), who: readIn(lockDir, "who"),
  } : null;
  const lockAlive = !!lock && (!lock.pid || alive(lock.pid));
  let queue: string[] = [];
  try { queue = readdirSync(join(BUILD_LOCK_DIR, "queue")).filter((n) => !n.startsWith(".")).sort().map((n) => n.split("-").slice(2).join("-")); } catch {}
  const stray = [...strays].sort((a, b) => a - b).map((n) => {
    const folder = join(parent, `${base}-lane-${n}`);
    return { lane: `lane-${n}`, name: `${base}-lane-${n}`, folder, exists: existsSync(folder), claimed: existsSync(join(CLAIM_DIR, `lane-${n}.claim`)) };
  });
  const lanes = nums.map((n) => {
    const folder = join(parent, `${base}-lane-${n}`);
    const claimDir = join(CLAIM_DIR, `lane-${n}.claim`);
    const claimed = existsSync(claimDir);
    const cardId = claimed ? Number(readIn(claimDir, "card")) || null : null;
    const card = cardId ? store.getCard(cardId) : null;
    const since = claimed ? Number(readIn(claimDir, "since")) : 0;
    let branch = "";
    if (existsSync(folder)) {
      const r = Bun.spawnSync(["git", "-C", folder, "branch", "--show-current"], { timeout: 5000 });
      branch = r.stdout.toString().trim() || "(detached)";
    }
    const agent = cardId ? latestForCard(cardId) : null;
    const holdsLock = !!lock && lockAlive && (lock.who.endsWith(`in ${folder}`) || (!!cardId && new RegExp(`card-?${cardId}$`).test(lock.owner)));
    return {
      lane: `lane-${n}`, folder, exists: existsSync(folder), free: !claimed,
      owner: claimed ? readIn(claimDir, "owner") : null,
      card: card ? { id: card.id, title: card.title, lane: card.lane, project_key: card.project_key } : cardId ? { id: cardId, title: "(card not found)", lane: null, project_key: p.key } : null,
      branch, claimed_at: since ? new Date(since * 1000).toISOString() : null,
      agent_state: agent && ["running", "queued"].includes(agent.state) ? agent.state : null,
      holds_build_lock: holdsLock,
    };
  });
  return { lanes, count, stray, lock: lock && lockAlive ? lock : null, queue };
}
