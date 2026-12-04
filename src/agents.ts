// Auto-agents: every new card in a project with auto-agents on gets a headless Claude Code run
// (`claude -p`) in the project's repo. The run triages the card in Backlog; once Hari (or an orchestrator, with
// --start-agent) moves it to Ready it
// builds it, hands it to Review, and after his Approve lands and ships it. Runs are detached child processes, so they
// survive a Lanes restart; Lanes tracks them by pid and reads the outcome from their stream-json log.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import * as store from "./db";
import { agentBrief, cameFrom, consolidationBrief, groupBrief, groupResumePrompt, resumePrompt } from "./brief";

const MAX_RUNNING = Number(process.env.LANES_AGENT_MAX ?? 4);
const MAX_HOURS = Number(process.env.LANES_AGENT_MAX_HOURS ?? 8);
const CLAUDE = process.env.LANES_CLAUDE_BIN || Bun.which("claude") || join(process.env.HOME ?? "", ".local/bin/claude");
const TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Task", "TodoWrite", "WebFetch", "WebSearch"];
const LOG_DIR = join(store.DATA_DIR, "agents");
// Build-lane claims (ffft's scripts/lane_claim.sh): <dir>/lane-<n>.claim/{owner,card,pid,since}.
const CLAIM_DIR = process.env.LANES_CLAIM_DIR || join(process.env.HOME ?? "", ".ffft-lanes");
const LANE_CHECK_MS = Number(process.env.LANES_LANE_CHECK_SEC ?? 30) * 1000;
mkdirSync(LOG_DIR, { recursive: true });

// The agents table (and its migration to group / consolidation runs) lives in db.ts.

export type Agent = {
  id: number; card_id: number; state: string; session_uuid: string | null; pid: number | null; log_path: string | null;
  reason: string | null; summary: string | null; created_at: string; started_at: string | null; ended_at: string | null;
  resume_uuid: string | null; prompt: string | null;
  group_key: string | null;  // a group run: one agent owns every card in the group (card_id NULL)
  burst_id: number | null;   // a consolidation run for a settled burst (card_id NULL)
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
    .query(`SELECT a.*, COALESCE(c.title, CASE WHEN a.group_key IS NOT NULL THEN 'group ' || a.group_key ELSE 'consolidate burst ' || a.burst_id END) AS title,
              COALESCE(p.key, gp.key, bp.key) AS project FROM agents a
            LEFT JOIN cards c ON c.id = a.card_id LEFT JOIN projects p ON p.id = c.project_id
            LEFT JOIN card_groups g ON g.key = a.group_key LEFT JOIN projects gp ON gp.id = g.project_id
            LEFT JOIN bursts b ON b.id = a.burst_id LEFT JOIN projects bp ON bp.id = b.project_id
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
  // A grouped card has no agent of its own. A group Lanes runs (`lanes group start`) gets the event as a resume of
  // its group agent; any other group's owner session gets it through `lanes wait --group`.
  if (c.group_key) {
    if (!store.groupLanesOwned(c.group_key)) { clearTimeout(answerTimers.get(c.id)); answerTimers.delete(c.id); return; }
    return routeGroup(e, c);
  }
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
  queueResume(c.id, last.session_uuid, reasonOf(e), describe(e));
}

/** What an event on a card means for the agent that owns it (card or group agent). */
export function describe(e: { kind: string; actor: string; payload: any }) {
  const mockup = e.kind === "answered" && e.payload?.kind === "mockup";
  const who = e.actor === "human" ? "he" : "the orchestrator";
  return e.kind === "lane_moved" ? (/^ready$/i.test(e.payload.to) ? `${who} moved it from ${e.payload.from} to Ready: build it.` : `${who} moved it from ${e.payload.from} to ${e.payload.to}.`)
    : e.kind === "approved" ? "he tapped Approve on your evidence: land it and ship it."
    : e.kind === "rework" ? `he tapped Rework on your evidence and it's back in ${e.payload.to}. His comment: "${e.payload.text}"`
    : e.kind === "merged" ? `card #${e.payload.from} ("${e.payload.title}") was merged into it as a duplicate: its report is now at the end of the spec${e.payload.attachments?.length ? ` and its files are attached` : ""}. Check your fix covers it.`
    : mockup ? describeMockupAnswer(e.payload.answer)
    : e.kind.startsWith("answered") ? "he answered your questions (see below; any still open he skipped, so use your judgement or the default)."
    : `he commented: "${e.payload.text}"`;
}
function describeMockupAnswer(answer: string) {
  const a = store.parseMockupApproval(answer);
  if (!a) return `he asked for mockup changes: "${answer}"`;
  const what = a.variant ? `he approved variant ${a.variant} of your mockup: build that variant (not the others)` : "he approved your mockup: build it";
  return a.note ? `${what}, with his comments folded in (no new mockup round). His comments: "${a.note}"` : `${what}.`;
}
const reasonOf = (e: { kind: string; payload: any }) =>
  e.kind === "lane_moved" ? `moved to ${e.payload.to}` : e.kind.startsWith("answered") ? "answers" : e.kind === "commented" ? "comment" : e.kind;

/** An event on a card in a group Lanes runs: resume the group's agent (or start it on a move to Ready). */
function routeGroup(e: { card_id: number | null; kind: string; actor: string; payload: any }, c: store.Card) {
  const key = c.group_key!;
  if (e.kind.startsWith("answered")) { clearTimeout(answerTimers.get(c.id)); answerTimers.delete(c.id); }
  if (e.kind === "answered" && c.open_questions > 0) {
    answerTimers.set(c.id, setTimeout(() => { answerTimers.delete(c.id); onHumanAction({ ...e, kind: "answered_idle" }); }, ANSWER_IDLE_MS));
    return;
  }
  const p = store.getProject(c.project_id)!;
  if (!autoEnabled(p)) return;
  if (e.kind === "lane_moved" && (/^backlog$/i.test(e.payload.to) || e.payload.to === p.lanes[p.lanes.length - 1])) return;
  const last = lastGroupSession(key);
  if (!last) {
    if (e.kind === "lane_moved" && /^ready$/i.test(e.payload.to)) enqueueGroup(key, "ready", e.actor as store.Actor);
    else if (e.kind.startsWith("answered") && answersReleaseGroup(key)) enqueueGroup(key, "answers", "human");
    return;
  }
  queueGroupResume(key, last, `#${c.id} ${reasonOf(e)}`, `card #${c.id} ("${c.title}"): ${describe(e)}`);
}

/**
 * A consolidated group held in Backlog only for Hari's questions: once he has answered every one, his answers are the
 * go-ahead. Move its cards to Ready (system) and let the caller start the group agent. Returns whether it did.
 */
export function answersReleaseGroup(key: string): boolean {
  const g = store.getGroup(key);
  if (!g?.cards.length) return false;
  const cards = g.cards.map((x: any) => store.getCard(x.id)!).filter(Boolean);
  if (cards.some((c) => !/^backlog$/i.test(c.lane) || c.open_questions > 0 || c.open_mockups > 0)) return false;
  if (cards.some((c) => c.burst_id && store.getBurst(c.burst_id)?.state !== "done")) return false;
  for (const c of cards) {
    store.updateCard(c.id, { lane: "Ready", status: "Hari answered every question; the group agent builds it." }, "system");
    store.addCardEvent(c.id, "commented", "system", { text: `Released group ${key}: every question answered, so Hari's answers are the go-ahead.` });
  }
  return true;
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
  if (!c || c.archived_at || c.open_questions > 0) return;
  if (c.group_key) {
    const uuid = store.groupLanesOwned(c.group_key) && autoEnabled(store.getProject(c.project_id)!) ? lastGroupSession(c.group_key) : null;
    if (uuid) queueGroupResume(c.group_key, uuid, `#${c.id} defaults applied`,
      `card #${c.id}: Hari didn't answer within ${store.QUESTION_DEFAULT_HOURS} h, so Lanes applied your stated defaults. Carry on with them.`);
    return;
  }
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

// ---------- group runs: one agent owns every card in a group ----------
const liveGroupRun = (key: string) => store.db.query("SELECT * FROM agents WHERE group_key = ? AND state IN ('queued','running') ORDER BY id DESC LIMIT 1").get(key) as Agent | null;
function lastGroupSession(key: string): string | null {
  const r = store.db.query("SELECT session_uuid FROM agents WHERE group_key = ? AND session_uuid IS NOT NULL ORDER BY id DESC LIMIT 1").get(key) as { session_uuid: string } | null;
  return r?.session_uuid ?? null;
}
export const latestForGroup = (key: string) =>
  (store.db.query("SELECT * FROM agents WHERE group_key = ? ORDER BY id DESC LIMIT 1").get(key) as Agent) ?? null;

function mustLanesGroup(key: string) {
  const g = store.getGroup(key);
  if (!g) throw new store.HttpError(404, `group ${key} not found (lanes group list)`);
  if (!store.groupLanesOwned(key))
    throw new store.HttpError(409, `group ${key} is owned by session ${g.owner_session}, not a Lanes agent: that session builds it (it hears events with lanes wait --group ${key}). ` +
      `To hand it to a Lanes group agent: lanes group set-session ${key} "" then lanes group start ${key}.`);
  if (!g.cards.length) throw new store.HttpError(409, `group ${key} has no cards`);
  const p = store.getProject(g.project_id)!;
  if (!p.repo_path) throw new store.HttpError(400, `project ${p.key} has no repo path`);
  return { g, p };
}

/** Queue the group's agent: resumes its session if it has one, else a fresh run with the group brief. No-op if one is live. */
export function enqueueGroup(key: string, reason: string, actor: store.Actor = "system") {
  const { g } = mustLanesGroup(key);
  const live = liveGroupRun(key);
  if (live) return live;
  const uuid = lastGroupSession(key);
  if (uuid) queueGroupResume(key, uuid, reason, "the group was started again (Run again). Act on the cards' latest state, answers and comments below.");
  else {
    store.db.query("INSERT INTO agents (card_id, group_key, reason) VALUES (NULL, ?, ?)").run(key, reason);
    for (const c of g.cards) store.addCardEvent(c.id, "agent_queued", actor === "human" ? "human" : "system", { reason, group: key });
    queueMicrotask(tick);
  }
  return latestForGroup(key)!;
}

/** `lanes group start <key>`: one headless agent builds the whole group (one branch, one build lane, per-card Review). */
export function startGroup(key: string, actor: store.Actor) {
  const { p } = mustLanesGroup(key);
  if (!autoEnabled(p)) throw new store.HttpError(409, `auto-agents are off for project ${p.key} (lanes project auto ${p.key} --on)`);
  for (const c of store.getGroup(key)!.cards) {
    const own = store.db.query("SELECT 1 FROM agents WHERE card_id = ? AND state IN ('queued','running')").get(c.id);
    if (own) onGrouped(c.id, key); // a card's own run never shares the group's work
  }
  return { group: store.getGroup(key), agent: enqueueGroup(key, "start", actor) };
}

function queueGroupResume(key: string, uuid: string, reason: string, what: string) {
  store.db.query("DELETE FROM agents WHERE group_key = ? AND state = 'queued' AND resume_uuid IS NOT NULL").run(key);
  store.db.query("INSERT INTO agents (card_id, group_key, reason, resume_uuid, prompt) VALUES (NULL, ?, ?, ?, ?)").run(key, reason, uuid, groupResumePrompt(key, what));
  const g = store.getGroup(key);
  for (const c of g?.cards ?? []) store.addCardEvent(c.id, "agent_queued", "system", { reason: "resume", group: key, what });
  queueMicrotask(tick);
}

// ---------- consolidation runs: one per settled burst ----------
/** Starts the consolidation run for a burst that just closed (state consolidating). */
export function enqueueConsolidation(burstId: number) {
  const b = store.getBurst(burstId);
  if (!b) throw new store.HttpError(404, `burst ${burstId} not found`);
  if (store.db.query("SELECT 1 FROM agents WHERE burst_id = ? AND state IN ('queued','running')").get(burstId)) return;
  store.db.query("INSERT INTO agents (card_id, burst_id, reason) VALUES (NULL, ?, 'consolidate')").run(burstId);
  for (const id of b.cards) if (store.getCard(id)) store.addCardEvent(id, "agent_queued", "system", { reason: "consolidate", burst: burstId });
  queueMicrotask(tick);
}

/** Closes the bursts that settled and queues their consolidation runs. Called on every tick (and by tests with a clock). */
export function checkBursts(nowMs = Date.now()) {
  const closed = store.closeDueBursts(nowMs);
  for (const b of closed) {
    const p = store.getProject(b.project_id)!;
    if (autoEnabled(p) && p.repo_path) enqueueConsolidation(b.id);
    else store.finishBurst(b.id, "Auto-agents are off: nothing consolidated.", "system");
  }
  return closed;
}

// ---------- merge ----------
/** A duplicate was merged: its own runs stop; the kept card's agent (card or group) hears about it when it's in flight. */
export function onMerged(dupId: number, keepId: number, notify: boolean) {
  detach(dupId, `Card merged into #${keepId}.`, `the card was merged into #${keepId}`);
  if (!notify) return;
  const ev = store.eventsSince({ since: 0, card: keepId, kinds: ["merged"] }).filter((e) => e.payload.from === dupId).pop();
  if (ev) route({ card_id: keepId, kind: "merged", actor: "system", payload: ev.payload });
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
  if (a.group_key) return startGroupRun(a);
  if (a.burst_id) return startConsolidationRun(a);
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

function startGroupRun(a: Agent) {
  const g = store.getGroup(a.group_key!);
  if (!g || !g.cards.length) { finish(a, "failed", "group was deleted or is empty"); return; }
  const p = store.getProject(g.project_id)!;
  const anchor = g.cards[0].id; // the group's lane claims and branch use its first card's id
  const uuid = a.resume_uuid ?? crypto.randomUUID();
  const log = join(LOG_DIR, `group-${g.key}-run-${a.id}.jsonl`);
  const prompt = a.prompt ?? groupBrief(g.key, uuid);
  const args = [
    "-p", prompt,
    ...(a.resume_uuid ? ["--resume", a.resume_uuid] : ["--session-id", uuid, "--name", `Lanes group ${g.key}: ${g.title || g.cards.map((c) => "#" + c.id).join(" ")}`.slice(0, 80)]),
    "--output-format", "stream-json", "--verbose",
    "--permission-mode", "acceptEdits", "--allowedTools", ...TOOLS,
    "--settings", settingsFor(p.repo_path!),
  ];
  const env = { ...childEnv(anchor), LANES_GROUP: g.key, FFFT_BUILD_OWNER: `lanes-group-${g.key}` };
  const pid = launch(args, p.repo_path!, env, log);
  if (!pid) { finish(a, "failed", `could not start ${CLAUDE}`); return; }
  store.db.query("UPDATE agents SET state = 'running', session_uuid = ?, pid = ?, log_path = ?, started_at = ? WHERE id = ?")
    .run(uuid, pid, log, new Date().toISOString(), a.id);
  // The group's owner is now its Lanes agent (so `lanes wait --group` users and the board see who owns it).
  store.db.query("UPDATE card_groups SET owner_session = ?, updated_at = ? WHERE key = ?").run(uuid, new Date().toISOString(), g.key);
  for (const c of g.cards) store.addCardEvent(c.id, "agent_started", "system", { agent_id: a.id, session: uuid, resumed: !!a.resume_uuid, group: g.key });
}

function startConsolidationRun(a: Agent) {
  const b = store.getBurst(a.burst_id!);
  if (!b) { finish(a, "failed", "burst was deleted"); return; }
  const p = store.getProject(b.project_id)!;
  const uuid = crypto.randomUUID();
  const log = join(LOG_DIR, `burst-${b.id}-run-${a.id}.jsonl`);
  const args = [
    "-p", consolidationBrief(b.id, uuid),
    "--session-id", uuid, "--name", `Lanes burst ${b.id}: consolidate ${b.cards.map((c) => "#" + c).join(" ")}`.slice(0, 80),
    "--output-format", "stream-json", "--verbose",
    "--permission-mode", "acceptEdits", "--allowedTools", ...TOOLS,
    "--settings", settingsFor(p.repo_path!),
  ];
  const env = { ...childEnv(0), LANES_BURST: String(b.id), FFFT_BUILD_OWNER: `lanes-burst-${b.id}` };
  delete (env as any).LANES_CARD;
  const pid = launch(args, p.repo_path!, env, log);
  if (!pid) { finish(a, "failed", `could not start ${CLAUDE}`); return; }
  store.db.query("UPDATE agents SET state = 'running', session_uuid = ?, pid = ?, log_path = ?, started_at = ? WHERE id = ?")
    .run(uuid, pid, log, new Date().toISOString(), a.id);
  for (const id of b.cards) if (store.getCard(id)) store.addCardEvent(id, "agent_started", "system", { agent_id: a.id, session: uuid, burst: b.id });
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
  if (a.group_key || a.burst_id) {
    try { finishShared(a, state, summary); }
    finally { if (a.group_key) for (const c of store.getGroup(a.group_key)?.cards ?? []) reapClaims(c.id, "the group's run ended without releasing it"); }
    return;
  }
  try { finishInner(a, state, summary); } finally { reapClaims(a.card_id); }
}

/** A group or consolidation run ended. A consolidation run that didn't mark its burst done gets it marked done here. */
function finishShared(a: Agent, state: string, summary: string) {
  store.db.query("UPDATE agents SET state = ?, summary = ?, ended_at = ? WHERE id = ?").run(state, summary.slice(0, 4000), new Date().toISOString(), a.id);
  const ids = a.group_key ? (store.getGroup(a.group_key)?.cards ?? []).map((c) => c.id) : (store.getBurst(a.burst_id!)?.cards ?? []);
  for (const id of ids) if (store.getCard(id)) store.addCardEvent(id, "agent_finished", "system", { agent_id: a.id, state, summary: summary.slice(0, 6000), ...(a.group_key ? { group: a.group_key } : { burst: a.burst_id }) });
  if (a.burst_id) {
    const b = store.getBurst(a.burst_id);
    if (b && b.state !== "done")
      store.finishBurst(b.id, `Consolidation run ${state}${state === "done" ? " without marking the burst done" : ""}: cards still in Backlog are Hari's to move. ${summary.slice(0, 300)}`, "system");
  }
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
 * Cards whose run ended waiting for a build lane: once lanes are READY (per the project's own
 * scripts/lane_ready.sh), resume the oldest waiters, one per READY lane. Waiting uses no run slot.
 * Matches "Waiting for lane…" and looser wordings like "Approved; waiting for a free lane to land…" (an
 * Approved card that found no lane to land in), but only in lanes where an agent goes on to claim one.
 */
export const WAITING_FOR_LANE_SQL = `lower(c.status) LIKE '%waiting for%lane%' AND lower(c.lane) IN ('ready','building','approved')`;
let lastLaneCheck = 0;
let laneCheckBusy = false;
export async function wakeLaneWaiters() {
  if (laneCheckBusy || Date.now() - lastLaneCheck < LANE_CHECK_MS) return;
  const waiting = store.db.query(`
    SELECT c.id, c.project_id, (SELECT MAX(COALESCE(a.ended_at, a.created_at)) FROM agents a WHERE a.card_id = c.id) AS since
    FROM cards c
    WHERE ${WAITING_FOR_LANE_SQL} AND c.archived_at IS NULL AND c.group_key IS NULL
      AND EXISTS (SELECT 1 FROM agents a WHERE a.card_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.card_id = c.id AND a.state IN ('queued','running'))
    ORDER BY since`).all() as { id: number; project_id: number; since: string; group?: string }[];
  // Groups Lanes runs whose agent ended "Waiting for lane" (on any of its cards) wait the same way.
  const groups = store.db.query(`
    SELECT g.key, g.project_id, (SELECT MAX(COALESCE(a.ended_at, a.created_at)) FROM agents a WHERE a.group_key = g.key) AS since
    FROM card_groups g
    WHERE EXISTS (SELECT 1 FROM cards c WHERE c.group_key = g.key AND c.archived_at IS NULL AND ${WAITING_FOR_LANE_SQL})
      AND EXISTS (SELECT 1 FROM agents a WHERE a.group_key = g.key AND a.session_uuid IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.group_key = g.key AND a.state IN ('queued','running'))`).all() as { key: string; project_id: number; since: string }[];
  for (const g of groups) if (store.groupLanesOwned(g.key)) waiting.push({ id: 0, project_id: g.project_id, since: g.since, group: g.key });
  waiting.sort((a, b) => String(a.since).localeCompare(String(b.since)));
  if (!waiting.length) return;
  lastLaneCheck = Date.now();
  laneCheckBusy = true;
  try {
    const byProject = new Map<number, typeof waiting>();
    for (const w of waiting) byProject.set(w.project_id, [...(byProject.get(w.project_id) ?? []), w]);
    for (const [pid, cards] of byProject) {
      const p = store.getProject(pid);
      const script = p?.repo_path ? join(p.repo_path, "scripts/lane_ready.sh") : "";
      if (!p || !autoEnabled(p) || !existsSync(script)) continue;
      // Cards with a queued or running run keep their claims; passing them means lane_ready.sh never calls back into us.
      const active = (store.db.query("SELECT DISTINCT COALESCE(card_id, (SELECT MIN(c.id) FROM cards c WHERE c.group_key = agents.group_key)) AS card_id FROM agents WHERE state IN ('queued','running')").all() as { card_id: number | null }[]).map((r) => r.card_id).filter(Boolean);
      const proc = Bun.spawn(["/bin/bash", script], { cwd: p.repo_path!, env: { ...process.env, FFFT_LANE_ACTIVE_CARDS: active.join(" ") }, stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => proc.kill(), 60_000);
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      clearTimeout(timer);
      const ready = out.split("\n").filter((l) => /^lane-\d+: READY$/.test(l.trim())).map((l) => l.split(":")[0]);
      // Runs already woken for a lane that haven't claimed one yet (queued, or started in the last 5 minutes).
      const claimed = claimedCards();
      const pending = (store.db.query(`SELECT COALESCE(a.card_id, (SELECT MIN(c2.id) FROM cards c2 WHERE c2.group_key = a.group_key)) AS card_id
        FROM agents a LEFT JOIN cards c ON c.id = a.card_id LEFT JOIN card_groups g ON g.key = a.group_key
        WHERE a.reason = 'lane free' AND COALESCE(c.project_id, g.project_id) = ?
          AND (a.state = 'queued' OR (a.state = 'running' AND a.started_at > ?))`).all(pid, new Date(Date.now() - 5 * 60_000).toISOString()) as { card_id: number }[])
        .filter((r) => !claimed.has(String(r.card_id))).length;
      const slots = Math.max(0, ready.length - pending);
      for (const w of cards.slice(0, slots)) {
        if (w.group) {
          const uuid = lastGroupSession(w.group);
          if (uuid && !liveGroupRun(w.group)) {
            queueGroupResume(w.group, uuid, "lane free", `a build lane is free (${ready.join(", ")} READY just now). Claim one with lane_claim.sh and carry on; if someone beat you to it, set "Waiting for lane" again and end.`);
            store.db.query("UPDATE agents SET reason = 'lane free' WHERE group_key = ? AND state = 'queued'").run(w.group);
          }
          continue;
        }
        const cardId = w.id;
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
  const gk = store.getCard(cardId)?.group_key;
  const a = (gk && liveGroupRun(gk)) || latestForCard(cardId); // a grouped card's Stop stops its group's run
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

/** When the card last entered Ready: its latest move there, or its creation if it was created there. */
function enteredReadyAt(cardId: number, createdAt: string): string {
  const r = store.db.query(`SELECT created_at FROM events WHERE card_id = ? AND kind = 'lane_moved' AND lower(json_extract(payload, '$.to')) = 'ready' ORDER BY id DESC LIMIT 1`).get(cardId) as { created_at: string } | null;
  return r?.created_at ?? createdAt;
}

/**
 * Ready means "build it". Every card that reaches Ready gets exactly one build start per entry into Ready, however it
 * got there (Hari's move, an agent's or orchestrator's move, created straight into Ready, a consolidation, a missed
 * event or a Lanes restart). A card or group that already had a run since it entered Ready is left alone, so this
 * never loops on a run that ended with the card still in Ready. Runs on every tick; `POST /api/reconcile` kicks it.
 */
export function reconcileReady(): { cards: number[]; groups: string[] } {
  const started = { cards: [] as number[], groups: [] as string[] };
  for (const p of store.listProjects()) {
    if (!autoEnabled(p) || !p.repo_path) continue;
    const ready = store.listCards({ project: p.key }).filter((c) => /^ready$/i.test(c.lane) && !c.archived_at);
    const groups = new Map<string, string>(); // group key -> latest Ready entry among its cards
    for (const c of ready) {
      const at = enteredReadyAt(c.id, c.created_at);
      if (c.group_key) {
        if (store.groupLanesOwned(c.group_key) && (!groups.has(c.group_key) || at > groups.get(c.group_key)!)) groups.set(c.group_key, at);
        continue;
      }
      if (c.open_mockups > 0) continue;
      const since = store.db.query("SELECT 1 FROM agents WHERE card_id = ? AND (state IN ('queued','running') OR created_at >= ?) LIMIT 1").get(c.id, at);
      if (since) continue;
      try { if (onOrchestratorReady(c.id, "Ready").started) started.cards.push(c.id); } catch (e) { console.error(`reconcile #${c.id}:`, e); }
    }
    for (const [key, at] of groups) {
      const since = store.db.query("SELECT 1 FROM agents WHERE group_key = ? AND (state IN ('queued','running') OR created_at >= ?) LIMIT 1").get(key, at);
      if (since) continue;
      try { enqueueGroup(key, "ready"); started.groups.push(key); } catch (e) { console.error(`reconcile group ${key}:`, e); }
    }
  }
  if (started.cards.length || started.groups.length) console.log("reconcile: started", started);
  return started;
}

/**
 * Backlog is triage, not a parking spot: once a card is triaged (needs_hari decided), out of any open burst, its agent
 * idle and nothing holds it (backlogHold: an explicit hold, Hari's "Hold for me", a question with no default), Lanes
 * moves it to Ready itself, and reconcileReady starts the build. "Needs Hari" alone doesn't keep a card here: that's
 * his Approve in Review. A group moves only as a whole (every Backlog card in it eligible), so its agent starts once.
 * Feedback from another tester stays for Hari. Runs every tick before reconcileReady; `POST /api/reconcile` kicks it.
 */
export function promoteBacklog(): number[] {
  const moved: number[] = [];
  for (const p of store.listProjects()) {
    if (!autoEnabled(p) || !p.repo_path) continue;
    const backlog = store.listCards({ project: p.key }).filter((c) => /^backlog$/i.test(c.lane) && !c.archived_at);
    const why = new Map<number, string | null>(); // card id -> why it stays (null = it moves)
    for (const c of backlog) {
      let stay: string | null = null;
      if (!c.needs_hari) stay = "not triaged";
      else if (c.burst_id && store.getBurst(c.burst_id)?.state !== "done") stay = "burst settling";
      else if (/another tester/.test(cameFrom(c))) stay = "another tester";
      else if (store.db.query("SELECT 1 FROM agents WHERE card_id = ? AND state IN ('queued','running') LIMIT 1").get(c.id)) stay = "agent busy";
      else stay = store.backlogHold(c);
      why.set(c.id, stay);
    }
    for (const c of backlog) {
      if (why.get(c.id) !== null) continue;
      if (c.group_key) {
        if (store.db.query("SELECT 1 FROM agents WHERE group_key = ? AND state IN ('queued','running') LIMIT 1").get(c.group_key)) continue;
        const mates = backlog.filter((x) => x.group_key === c.group_key);
        if (mates.some((x) => why.get(x.id) !== null)) continue;
      }
      try {
        store.updateCard(c.id, { lane: "Ready", status: c.needs_hari === "no"
          ? "Moved to Ready by Lanes: triaged, nothing holds it; auto-ships."
          : "Moved to Ready by Lanes: triaged, nothing holds it; Hari approves it in Review." }, "system");
        store.addEvent(c.id, "promoted", "system", { reason: "triaged, not held" });
        moved.push(c.id);
      } catch (e) { console.error(`promote #${c.id}:`, e); }
    }
  }
  if (moved.length) console.log("promote: moved to Ready", moved);
  return moved;
}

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
    // 2a. Triaged, unheld Backlog cards move to Ready; then every card or group in Ready with no run since it got there gets one.
    try { promoteBacklog(); } catch (e) { console.error("promote:", e); }
    try { reconcileReady(); } catch (e) { console.error("reconcile:", e); }
    // 2a'. Approved cards whose change landed in the Lanes repo close to Shipped (no TestFlight build carries them).
    try { const s = store.shipToolCards(); if (s.length) console.log("lanes-tool cards shipped", s); } catch (e) { console.error("tool cards:", e); }
    // 2a''. Approved server-only cards whose worker deploy is live close to Shipped (no app change to build).
    try { const s = store.shipWorkerCards(); if (s.length) console.log("worker cards shipped", s); } catch (e) { console.error("worker cards:", e); }
    // 2b. Bursts that settled (time passed, a TestFlight poll since, triage over) get their consolidation run.
    try { checkBursts(); } catch (e) { console.error("bursts:", e); }
    // 3. Start queued runs up to the limit.
    let running = (store.db.query("SELECT COUNT(*) AS n FROM agents WHERE state = 'running'").get() as any).n as number;
    // A card resumed because a lane just freed up goes first, while the lane is still free.
    const queued = store.db.query("SELECT * FROM agents WHERE state = 'queued' ORDER BY (reason = 'lane free') DESC, id").all() as Agent[];
    if (queued.length && !authOk()) return;
    for (const a of queued) {
      if (running >= MAX_RUNNING) break;
      // Never two runs on one card, group or burst (they'd share a session).
      if (a.group_key) {
        if (store.db.query("SELECT 1 FROM agents WHERE group_key = ? AND state = 'running'").get(a.group_key)) continue;
        if (!store.getGroup(a.group_key)) { store.db.query("DELETE FROM agents WHERE id = ?").run(a.id); continue; }
      } else if (a.burst_id) {
        if (store.db.query("SELECT 1 FROM agents WHERE burst_id = ? AND state = 'running'").get(a.burst_id)) continue;
      } else {
        if (store.db.query("SELECT 1 FROM agents WHERE card_id = ? AND state = 'running'").get(a.card_id)) continue;
        const qc = store.getCard(a.card_id);
        if (qc?.archived_at || qc?.group_key) { store.db.query("DELETE FROM agents WHERE id = ?").run(a.id); continue; }
      }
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
  const gk = store.getCard(cardId)?.group_key;
  const a = agentId ? getAgent(agentId) : (gk && latestForGroup(gk)) || latestForCard(cardId);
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

// The TestFlight push lock (scripts/testflight_helpers.py): one push at a time on this Mac. Just a pid.
const PUSH_LOCK_DIR = process.env.LANES_PUSH_LOCK_DIR || join(process.env.HOME ?? "", ".ffft-lanes", "testflight.lock");

/** The live holder of the TestFlight push lock, or null (a dead holder's lock doesn't count). */
export function pushLock(): { pid: number | null; since: string | null } | null {
  if (!existsSync(PUSH_LOCK_DIR)) return null;
  const pid = Number(readIn(PUSH_LOCK_DIR, "pid")) || null;
  if (pid && !alive(pid)) return null;
  let since: string | null = null;
  try { since = new Date(statSync(PUSH_LOCK_DIR).mtimeMs).toISOString(); } catch {}
  return { pid, since };
}
