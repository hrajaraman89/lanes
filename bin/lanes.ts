#!/usr/bin/env bun
// lanes: command-line client for the Lanes board. Everything it writes is recorded with actor=claude.
import { readFileSync, existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { homedir } from "node:os";

const BASE = (process.env.LANES_URL ?? "http://localhost:4747").replace(/\/+$/, "");
const TOKEN = process.env.LANES_TOKEN ?? "";

const HELP = `lanes: read and write the Lanes board (server at ${BASE})

  lanes project add <key> [--name "Display name"] [--repo PATH] [--lanes A,B,C] [--build-lanes 3]
  lanes project list [--json]
  lanes project playbook <key> [--file f.md | --reset] [--session-lane Ready]
  lanes project set <key> --resolve-feedback off|delete
      What \`lanes shipped\` does to App Store Connect when it ships a TestFlight-feedback card (tf-shot-/tf-crash-).
      Always: the card gets "Resolved in TestFlight <build>" and a log line. off (default): App Store Connect is
      untouched (its beta feedback has no resolved state). delete: also DELETEs the submission there (destroys it).
      Print or set what each lane means for the card sessions (markdown).

  lanes card create --project P --title T [--lane L] [--spec-file f.md | --spec TEXT]
                    [--session local_x] [--status TEXT] [--json]
  lanes card update <id> [--lane L] [--status TEXT] [--session ID] [--title T] [--branch B]
                    [--spec-file f.md | --spec TEXT] [--start-agent]
                    [--needs-hari yes|no] [--needs-hari-reason "<why>"] [--hold "<why>" | --hold ""] [--json]
      Agents move cards Backlog → Ready → Building → Review themselves. Hari's gates stay: Review is left only by
      his Approve / Rework, a pending mockup blocks Building, a question with no default blocks moving on, and only
      he archives. A move leaves the status alone unless you pass --status. --start-agent with --lane Ready (auto-
      agent projects, ungrouped cards only) starts the card's build agent the way Hari's move to Ready does.
      --needs-hari: the triage call. no = the agent moves it to Ready itself and approves it in Review with
      \`lanes card approve\`; yes = waits for Hari as always. Once Hari sets yes, an agent can't set it back to no.
  lanes card approve <id>
      Auto-approve a card in Review that doesn't need Hari: needs_hari no, a screenshot attached during this build
      (or it entered Review with "No screenshot: …"), no open question or mockup. Moves it to Approved like his
      Approve ("Auto-approved (doesn't need Hari): <reason>; landing on main."). Anything else: 403, wait for him.
  lanes card merge <dup> --into <keep>
      Fold a duplicate into the card that's kept: its attachments and spec ("Merged from #N: …") are copied over,
      it closes in Shipped with "Closed: merged into #<keep>.", and an in-flight kept card's agent is told.
  lanes card get <id> [--json]
  lanes card claim <id> [session-id]   Take ownership (defaults to this Claude session's ids)
  lanes card brief <id>                Starting prompt for the card's own session
  lanes card request-session <id>      Ask the dispatcher for a session now
  lanes card delete <id>

  lanes project auto <key> --on|--off  Auto-agents: every new card gets a headless Claude run
                                       that triages it; a move to Ready by Hari (or
                                       an orchestrator with --start-agent) starts the build
  lanes agents [--all] [--json]        Auto-agent runs (queued, running, recent)
  lanes agent start|stop|log <card>    Run the agent on a card now, stop it, or read its transcript
  lanes list [--project P] [--lane L] [--json]

  lanes group create <key> --project P --session local_x [--title T] [--cards 52,53,54]
  lanes group add <key> <card...>       lanes group remove <key> <card...>
  lanes group set-session <key> <session>   lanes group list [--project P] [--json]
  lanes group get <key> [--json]        lanes group delete <key>   (its cards go back to normal)
      Cards on the same screen / files, handled by ONE owner session. Lanes never starts or resumes a grouped
      card's own agent (no triage, no Ready-move build, no answer/comment/Approve/Rework resume); the owner
      gets every human event on them with \`lanes wait --group <key>\`. Each card keeps its own questions,
      evidence, Review and Approve. Joining a group stops the card's queued or running triage.
  lanes group start <key>
      Run ONE headless Lanes agent for the whole group (no --session, or a session that's the group's own Lanes run):
      one branch, one build lane, per-card evidence and Review. Events on its cards then resume that agent.
      A group owned by a local_… session keeps the behaviour above and can't be started.

  lanes burst list [--project P] [--state open|consolidating|done]   lanes burst get <id>
  lanes burst done <id> [--summary "…"]
  lanes burst settle <id>
      "Done sending": the burst settles now (no 10-min wait, no TestFlight-poll wait) and later cards start a new one.
      New Backlog cards from one sender within LANES_SETTLE_MIN (10) min of each other form a burst. Agents can't
      move them out of Backlog (409) until it settles and its consolidation run (merges, groups, fan-out) is done.

  lanes backlog add "text" [--image f.png ...] [--project P] [--from WHO] [--lane Ready]
      Quick capture into Backlog (or another lane). Wakes \`lanes wait\` (kind backlog_added).
  lanes attach <card> <file> [file ...]

  lanes building --build "2.22.0 (31)" [--sha COMMIT] [--project ffft]
      The TestFlight hook before the archive/upload: every Approved card whose "On main (<sha>)" commit is in
      COMMIT moves to In Build ("In TestFlight build 2.22.0 (31), uploading."). push_to_testflight.py runs it.
  lanes shipped --build "2.22.0 (31)" [--sha COMMIT] [--project ffft]
      The TestFlight hook after the upload: every In Build or Approved card whose landed commit is in that build
      moves to Shipped ("In TestFlight build 2.22.0 (31)."). push_to_testflight.py runs it after each upload; run
      it by hand only if that step failed. Without --sha either hook uses the build's tag (v2.22.0-31).

  lanes testflight setup <project> --bundle-id com.example.app
  lanes testflight status | poll [--since ISO|--days N] | off <project>
      Pull TestFlight feedback (screenshots + comments) and crash reports into Backlog.
  lanes testflight stage --project ffft --build "2.23.0 (4)" --stage STAGE [--detail …] [--by …] [--error …]
      Report one stage of the current TestFlight push for the board's status strip. STAGE is one of
      bump | waiting-for-build-lane | archive | export | upload | processing | ready | failed.
      push_to_testflight.py calls this at each step (best-effort; a Lanes failure never fails the push).
      After "processing", Lanes polls App Store Connect for the build until it's VALID (ready) or FAILED.
  lanes testflight push [--project ffft] [--json]
      Show the current/last push: stage, who started it, the build-lane and push locks, and recent history.

  lanes import <file.json>          (also: lanes --import <file.json>)
      Projects + cards + links + questions. Idempotent on project id / card key.

  lanes link add <card> <label> <url>
  lanes ask <card> "question" [--choices a,b,c] --default a
      A product/UX choice for Hari. Needs a default; Lanes applies it after LANES_QUESTION_DEFAULT_HOURS (12).
  lanes ask <card> "what the mockup shows" --mockup [--variants A,B,C]
      Ask Hari to Approve or Rework the attached HTML mockup (never auto-answered). With --variants he gets an
      "Approve A" / "Approve B" / … button per variant shown in the mockup.
  lanes log <card> "note"

  lanes wait [--project P] [--card ID] [--group KEY] [--kind K[,K]] [--since EVENT_ID] [--timeout 3000s]
      Blocks until a human event (lane move, answer, comment, capture) arrives after --since,
      prints each pending event as one JSON line, exits 0. Exits 2 on timeout.
      Without --since it only reports events that happen after it starts.
      --card: only that card (what a card's own session runs).
      --group: only cards in that group (what a group's owner session runs).
      --kind: only these kinds, from anyone (the dispatcher runs --kind needs_session).

Env: LANES_URL (default http://localhost:4747), LANES_TOKEN (if the server sets one).`;

// ---------- arg parsing ----------
const MULTI = new Set(["image"]); // flags that take several values: --image a.png b.png --image c.png
function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  const lists: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (MULTI.has(k)) {
        const l = (lists[k] ||= []);
        if (v !== undefined) l.push(v);
        while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) l.push(argv[++i]);
        continue;
      }
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags, lists };
}
const str = (v: string | true | undefined) => (typeof v === "string" ? v : undefined);
const expand = (p: string) => (p.startsWith("~/") ? homedir() + p.slice(1) : p);

function die(msg: string, code = 1): never {
  console.error(`lanes: ${msg}`);
  process.exit(code);
}

// ---------- http ----------
async function call(method: string, path: string, data?: unknown, signal?: AbortSignal): Promise<any> {
  const headers: Record<string, string> = { "x-lanes-actor": "claude" };
  // A consolidation run (LANES_BURST set by Lanes) may move its burst's cards out of Backlog.
  if (process.env.LANES_BURST) headers["x-lanes-burst"] = process.env.LANES_BURST;
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const isForm = data instanceof FormData;
  if (data !== undefined && !isForm) headers["content-type"] = "application/json";
  const payload = data === undefined ? undefined : isForm ? (data as FormData) : JSON.stringify(data);
  const res = await fetch(BASE + path, { method, headers, body: payload, signal });
  const text = await res.text();
  let out: any;
  try { out = JSON.parse(text); } catch { out = text; }
  if (!res.ok) throw new HttpFail(res.status, out?.error ?? text);
  return out;
}
class HttpFail extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}
async function req(method: string, path: string, data?: unknown) {
  try { return await call(method, path, data); }
  catch (e: any) {
    if (e instanceof HttpFail) die(`${e.status}: ${e.message}`);
    die(`cannot reach ${BASE} (${e?.message ?? e}). Is the server running? (bun run start in ~/dev/lanes)`);
  }
}

function specFrom(flags: Record<string, string | true>) {
  const f = str(flags["spec-file"]);
  if (f) {
    try { return readFileSync(f === "-" ? 0 : f, "utf8"); } catch (e: any) { die(`cannot read ${f}: ${e.message}`); }
  }
  return str(flags.spec);
}

function printCard(c: any) {
  const q = c.open_questions ? `  [${c.open_questions} open question${c.open_questions > 1 ? "s" : ""}]` : "";
  console.log(`#${c.id}  ${c.project} / ${c.lane}  ${c.title}${q}`);
  if (c.status) console.log(`     status: ${c.status}`);
  if (c.hold_reason) console.log(`     held: ${c.hold_reason}${c.hold_by === "human" ? " [by Hari]" : ""}`);
  if (c.needs_hari) console.log(`     needs Hari: ${c.needs_hari}${c.needs_hari_reason ? ` (${c.needs_hari_reason})` : ""}${c.needs_hari_by === "human" ? " [set by Hari]" : ""}`);
  if (c.session_id) console.log(`     session: ${c.session_id}`);
  if (c.group_key) console.log(`     group: ${c.group_key}${c.group_title ? ` (${c.group_title})` : ""}, owner ${c.group_session ?? "(no session set)"}`);
}

function printGroup(g: any) {
  console.log(`${g.key}  ${g.project_key}  ${g.title || "(no title)"}  owner ${g.owner_session ?? "(no session set)"}`);
  for (const c of g.cards) console.log(`     #${c.id}  ${c.lane}  ${c.title}`);
  if (!g.cards.length) console.log("     (no cards)");
}

/** "52,53" "#54" "55 56" → [52, 53, 54, 55, 56] */
const cardIds = (xs: string[]) => xs.flatMap((x) => x.split(",")).map((x) => x.trim().replace(/^#/, "")).filter(Boolean)
  .map((x) => (/^\d+$/.test(x) ? Number(x) : die(`not a card id: ${x}`)));

function parseDuration(s: string | undefined, dflt: number): number {
  if (!s) return dflt;
  const m = s.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m) die(`bad --timeout "${s}" (use e.g. 3000s, 50m, 2h)`);
  const n = Number(m[1]);
  return { ms: n, s: n * 1000, m: n * 60000, h: n * 3600000, undefined: n * 1000 }[m[2] ?? "undefined"]!;
}

// ---------- wait ----------
async function wait(flags: Record<string, string | true>) {
  const project = str(flags.project);
  const card = str(flags.card);
  const group = str(flags.group);
  const kind = str(flags.kind);
  if (card && !/^\d+$/.test(card)) die("--card must be a card id");
  const deadline = Date.now() + parseDuration(str(flags.timeout), 3000 * 1000);
  let since: number | undefined = str(flags.since) !== undefined ? Number(flags.since) : undefined;
  if (since !== undefined && !Number.isFinite(since)) die("--since must be an event id (number)");
  let backoff = 500;
  let warned = false;
  while (Date.now() < deadline) {
    try {
      // First contact without --since pins the cursor to the server's current max event id,
      // so nothing that happens after `lanes wait` starts can be missed, even across restarts.
      if (since === undefined) since = (await call("GET", "/api/health")).max_event_id as number;
      const left = Math.max(1, Math.min(55, Math.ceil((deadline - Date.now()) / 1000)));
      const qs = new URLSearchParams({ since: String(since), timeout: String(left) });
      if (kind) qs.set("kind", kind); else qs.set("actor", "human");
      if (card) qs.set("card", card);
      if (group) qs.set("group", group);
      if (project) qs.set("project", project);
      const ctl = new AbortController();
      const kill = setTimeout(() => ctl.abort(), (left + 15) * 1000);
      const out = await call("GET", `/api/events?${qs}`, undefined, ctl.signal).finally(() => clearTimeout(kill));
      if (warned) { console.error("lanes wait: reconnected"); warned = false; }
      backoff = 500;
      if (out.events.length) {
        for (const e of out.events) {
          for (const a of e.payload?.attachments ?? []) a.url = BASE + a.url;
          console.log(JSON.stringify(e));
        }
        process.exit(0);
      }
    } catch (e: any) {
      if (e instanceof HttpFail && e.status < 500) die(`${e.status}: ${e.message}`);
      if (!warned) { console.error(`lanes wait: server unreachable (${e?.message ?? e}); retrying, cursor since=${since ?? "now"}`); warned = true; }
      await Bun.sleep(backoff);
      backoff = Math.min(backoff * 2, 5000);
    }
  }
  console.error(`lanes wait: timed out (since=${since})`);
  process.exit(2);
}

// ---------- main ----------
const [cmd, sub, ...rest] = process.argv.slice(2);
const all = parse(process.argv.slice(3));
const asJson = !!all.flags.json;

switch (cmd) {
  case undefined:
  case "help":
  case "-h":
  case "--help":
    console.log(HELP);
    break;

  case "project": {
    const { pos, flags } = parse(rest);
    if (sub === "add") {
      if (!pos[0]) die("usage: lanes project add <key> [--name NAME] [--repo PATH] [--lanes A,B,C]");
      const lanes = str(flags.lanes)?.split(",").map((s) => s.trim()).filter(Boolean);
      const p = await req("POST", "/api/projects", { key: pos[0], repo_path: str(flags.repo), lanes, display_name: str(flags.name), build_lanes: str(flags["build-lanes"]) });
      console.log(asJson ? JSON.stringify(p, null, 2) : `project ${p.id} ${p.name}  lanes: ${p.lanes.join(" > ")}`);
    } else if (sub === "list") {
      const ps = await req("GET", "/api/projects");
      if (asJson) console.log(JSON.stringify(ps, null, 2));
      else for (const p of ps) console.log(`${p.id}  ${p.key}  ${p.name}  ${p.repo_path ?? ""}`);
    } else if (sub === "playbook") {
      const key = pos[0] ?? die("usage: lanes project playbook <key> [--file f.md | --reset] [--session-lane Lane]");
      const file = str(flags.file);
      const lane = str(flags["session-lane"]);
      if (file || flags.reset || lane) {
        const body: Record<string, unknown> = { key };
        if (file) body.playbook = specFrom({ "spec-file": file });
        if (flags.reset) body.playbook = "";
        if (lane) body.session_lane = lane;
        const p = await req("POST", "/api/projects", body);
        console.log(`updated ${p.key}: playbook ${p.playbook ? "custom" : "default"}, session lane ${p.session_lane ?? "Ready"}`);
      } else {
        const res = await fetch(`${BASE}/api/projects/${encodeURIComponent(key)}/playbook`, { headers: TOKEN ? { authorization: `Bearer ${TOKEN}` } : {} }).catch((e) => die(`cannot reach ${BASE} (${e.message})`));
        const text = await res.text();
        if (!res.ok) die(`${res.status}: ${text}`);
        console.log(text);
      }
    } else if (sub === "auto") {
      const key = pos[0] ?? die("usage: lanes project auto <key> --on|--off");
      if (!flags.on && !flags.off) die("pass --on or --off");
      const r = await req("POST", `/api/projects/${encodeURIComponent(key)}/auto`, { enabled: !!flags.on });
      console.log(`auto-agents ${r.enabled ? "on" : "off"} for ${r.project}`);
    } else if (sub === "set") {
      const key = pos[0] ?? die("usage: lanes project set <key> --resolve-feedback off|delete");
      const mode = str(flags["resolve-feedback"]) ?? die("pass --resolve-feedback off|delete");
      const r = await req("POST", `/api/projects/${encodeURIComponent(key)}/resolve-feedback`, { mode });
      console.log(`${r.project}: resolve-feedback ${r.resolve_feedback}`);
    } else die("usage: lanes project add|list|playbook|auto|set");
    break;
  }

  case "card": {
    const { pos, flags } = parse(rest);
    if (sub === "create") {
      const c = await req("POST", "/api/cards", {
        project: str(flags.project) ?? die("--project is required"),
        title: str(flags.title) ?? die("--title is required"),
        lane: str(flags.lane),
        spec: specFrom(flags),
        session_id: str(flags.session),
        status: str(flags.status),
      });
      asJson ? console.log(JSON.stringify(c, null, 2)) : printCard(c);
    } else if (sub === "update") {
      const id = pos[0] ?? die("usage: lanes card update <id> [--lane|--status|--session|--spec-file|--title]");
      const patch: Record<string, unknown> = {};
      if (str(flags.lane)) patch.lane = flags.lane;
      if (flags.status !== undefined) patch.status = str(flags.status) ?? "";
      if (str(flags.session)) patch.session_id = flags.session;
      if (str(flags.title)) patch.title = flags.title;
      if (str(flags.branch)) patch.branch = flags.branch;
      if (flags["start-agent"]) patch.start_agent = true;
      if (flags["needs-hari"] !== undefined) {
        const v = str(flags["needs-hari"]) ?? die("--needs-hari takes yes or no");
        if (!/^(yes|no)$/i.test(v)) die(`--needs-hari takes yes or no, not "${v}"`);
        patch.needs_hari = v.toLowerCase();
      }
      if (flags["needs-hari-reason"] !== undefined) patch.needs_hari_reason = str(flags["needs-hari-reason"]) ?? "";
      if (flags.hold !== undefined) patch.hold = str(flags.hold) ?? "";
      const spec = specFrom(flags);
      if (spec !== undefined) patch.spec = spec;
      if (!Object.keys(patch).length) die("nothing to update");
      const c = await req("PATCH", `/api/cards/${id}`, patch);
      asJson ? console.log(JSON.stringify(c, null, 2)) : printCard(c);
      if (!asJson && c.agent_start) console.log(c.agent_start.started ? "     agent: build run queued" : `     agent: not started (${c.agent_start.why})`);
    } else if (sub === "merge") {
      const id = pos[0] ?? die("usage: lanes card merge <dup> --into <keep>");
      const into = str(flags.into) ?? die("--into <keep> is required");
      const r = await req("POST", `/api/cards/${id}/merge`, { into: Number(into.replace(/^#/, "")) });
      if (asJson) console.log(JSON.stringify(r, null, 2));
      else { console.log(`merged #${r.dup.id} into #${r.keep.id}${r.notify ? ` (in ${r.keep.lane}; its agent is told)` : ""}`); printCard(r.keep); }
    } else if (sub === "approve") {
      const id = pos[0] ?? die("usage: lanes card approve <id>");
      const c = await req("POST", `/api/cards/${id}/approve`, {});
      asJson ? console.log(JSON.stringify(c, null, 2)) : printCard(c);
    } else if (sub === "get") {
      const id = pos[0] ?? die("usage: lanes card get <id> [--json]");
      const c = await req("GET", `/api/cards/${id}`);
      for (const a of c.attachments ?? []) a.url = BASE + a.url;
      if (asJson) console.log(JSON.stringify(c, null, 2));
      else {
        printCard(c);
        if (c.branch) console.log(`     branch: ${c.branch}`);
        if (c.source) console.log(`     source: ${c.source}${c.source_from ? ` (${c.source_from})` : ""}`);
        for (const l of c.links) console.log(`     link: ${l.label}  ${l.url}`);
        for (const a of c.attachments ?? []) console.log(`     file: ${a.filename}  ${a.local_path}`);
        for (const q of c.questions) console.log(`     Q${q.id}: ${q.text}${q.answer ? `  -> ${q.answer}` : "  (open)"}`);
        if (c.spec) console.log(`\n${c.spec}`);
      }
    } else if (sub === "claim") {
      const id = pos[0] ?? die("usage: lanes card claim <id> [session-id]");
      const session = pos[1] ?? [process.env.CLAUDE_CODE_HOST_SESSION_ID, process.env.CLAUDE_CODE_SESSION_ID].filter(Boolean).join(" ");
      if (!session) die("no session id: pass one, or run this inside a Claude Code session");
      const c = await req("POST", `/api/cards/${id}/claim`, { session });
      asJson ? console.log(JSON.stringify(c, null, 2)) : (console.log(`claimed #${c.id} for ${c.session_id}`));
    } else if (sub === "brief") {
      const id = pos[0] ?? die("usage: lanes card brief <id>");
      const res = await fetch(`${BASE}/api/cards/${id}/brief`, { headers: TOKEN ? { authorization: `Bearer ${TOKEN}` } : {} }).catch((e) => die(`cannot reach ${BASE} (${e.message})`));
      const text = await res.text();
      if (!res.ok) die(`${res.status}: ${text}`);
      console.log(text);
    } else if (sub === "request-session") {
      const id = pos[0] ?? die("usage: lanes card request-session <id>");
      const e = await req("POST", `/api/cards/${id}/request-session`, {});
      console.log(`requested a session for #${id} (event ${e.id})`);
    } else if (sub === "delete") {
      const id = pos[0] ?? die("usage: lanes card delete <id>");
      await req("DELETE", `/api/cards/${id}`);
      console.log(`deleted #${id}`);
    } else die("usage: lanes card create|update|approve|merge|get|claim|brief|request-session|delete");
    break;
  }

  case "group": {
    const { pos, flags } = parse(rest);
    const key = pos[0];
    const enc = (k: string) => encodeURIComponent(k);
    const out = (g: any) => (asJson ? console.log(JSON.stringify(g, null, 2)) : printGroup(g));
    if (sub === "create") {
      if (!key) die("usage: lanes group create <key> --project P --session local_x [--title T] [--cards 52,53]");
      const cards = cardIds([...(str(flags.cards) ? [str(flags.cards)!] : []), ...pos.slice(1)]);
      const g = await req("POST", "/api/groups", { key, project: str(flags.project) ?? die("--project is required"), title: str(flags.title), session: str(flags.session), cards });
      out(g);
      for (const [id, r] of Object.entries<any>(g.agents_stopped ?? {})) if (r.dequeued || r.stopped) console.log(`     #${id}: stopped its own agent (${r.dequeued} queued, ${r.stopped} running)`);
    } else if (sub === "add" || sub === "remove") {
      if (!key || pos.length < 2) die(`usage: lanes group ${sub} <key> <card...>`);
      const ids = cardIds(pos.slice(1));
      const g = await req("POST", `/api/groups/${enc(key)}/cards`, sub === "add" ? { add: ids } : { remove: ids });
      out(g);
      for (const [id, r] of Object.entries<any>(g.agents_stopped ?? {})) if (r.dequeued || r.stopped) console.log(`     #${id}: stopped its own agent (${r.dequeued} queued, ${r.stopped} running)`);
    } else if (sub === "set-session") {
      if (!key || !pos[1]) die("usage: lanes group set-session <key> <session>");
      out(await req("PATCH", `/api/groups/${enc(key)}`, { session: pos.slice(1).join(" ") }));
    } else if (sub === "get") {
      if (!key) die("usage: lanes group get <key>");
      out(await req("GET", `/api/groups/${enc(key)}`));
    } else if (sub === "list" || !sub) {
      const gs = await req("GET", `/api/groups${str(flags.project) ? `?project=${enc(str(flags.project)!)}` : ""}`);
      if (asJson) console.log(JSON.stringify(gs, null, 2));
      else if (!gs.length) console.log("(no groups)");
      else gs.forEach(printGroup);
    } else if (sub === "start") {
      if (!key) die("usage: lanes group start <key>");
      const r = await req("POST", `/api/groups/${enc(key)}/start`, {});
      if (asJson) console.log(JSON.stringify(r, null, 2));
      else { printGroup(r.group); console.log(`     agent: ${r.agent.state} (${r.agent.reason})`); }
    } else if (sub === "delete") {
      if (!key) die("usage: lanes group delete <key>");
      const r = await req("DELETE", `/api/groups/${enc(key)}`);
      console.log(`deleted group ${r.deleted}; ungrouped ${r.ungrouped.map((i: number) => `#${i}`).join(" ") || "no cards"}`);
    } else die("usage: lanes group create|add|remove|set-session|start|list|get|delete");
    break;
  }

  case "burst": {
    const { pos, flags } = parse(rest);
    const show = (b: any) => console.log(`burst ${b.id}  ${b.project_key}  ${b.state}  ${b.source}  settles ${b.settles_at}  cards ${b.cards.map((c: number) => "#" + c).join(" ")}${b.blocker ? `\n     waiting: ${b.blocker}` : ""}${b.summary ? `\n     ${b.summary}` : ""}`);
    if (sub === "list" || !sub) {
      const qs = new URLSearchParams();
      if (str(flags.project)) qs.set("project", str(flags.project)!);
      if (str(flags.state)) qs.set("state", str(flags.state)!);
      const bs = await req("GET", `/api/bursts?${qs}`);
      asJson ? console.log(JSON.stringify(bs, null, 2)) : bs.length ? bs.forEach(show) : console.log("(no bursts)");
    } else if (sub === "get") {
      const b = await req("GET", `/api/bursts/${pos[0] ?? die("usage: lanes burst get <id>")}`);
      asJson ? console.log(JSON.stringify(b, null, 2)) : show(b);
    } else if (sub === "done") {
      const b = await req("POST", `/api/bursts/${pos[0] ?? die('usage: lanes burst done <id> [--summary "…"]')}/done`, { summary: str(flags.summary) });
      asJson ? console.log(JSON.stringify(b, null, 2)) : show(b);
    } else if (sub === "settle") {
      const b = await req("POST", `/api/bursts/${pos[0] ?? die("usage: lanes burst settle <id>")}/settle`, {});
      asJson ? console.log(JSON.stringify(b, null, 2)) : show(b);
    } else die("usage: lanes burst list|get|done|settle");
    break;
  }

  case "list": {
    const { flags } = parse(process.argv.slice(3));
    const qs = new URLSearchParams();
    if (str(flags.project)) qs.set("project", str(flags.project)!);
    if (str(flags.lane)) qs.set("lane", str(flags.lane)!);
    const cards = await req("GET", `/api/cards?${qs}`);
    if (asJson) console.log(JSON.stringify(cards, null, 2));
    else if (!cards.length) console.log("(no cards)");
    else cards.forEach(printCard);
    break;
  }

  case "link": {
    const [card, label, url] = rest;
    if (sub !== "add" || !card || !label || !url) die("usage: lanes link add <card> <label> <url>");
    await req("POST", `/api/cards/${card}/links`, { label, url });
    console.log(`linked ${label} on #${card}`);
    break;
  }

  case "ask": {
    const { pos, flags } = parse([sub, ...rest].filter((x) => x !== undefined));
    const [card, text] = pos;
    if (!card || !text) die('usage: lanes ask <card> "question" [--choices a,b,c] --default a | lanes ask <card> "…" --mockup');
    const choices = str(flags.choices)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
    const variants = str(flags.variants)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
    if (variants && !flags.mockup) die("--variants goes with --mockup");
    const q = await req("POST", `/api/cards/${card}/questions`, { text, choices, default: str(flags.default), kind: flags.mockup ? "mockup" : "question", variants });
    console.log(asJson ? JSON.stringify(q) : `asked Q${q.id} on #${card}`);
    break;
  }

  case "log": {
    const [card, ...words] = [sub, ...rest];
    if (!card || !words.length) die('usage: lanes log <card> "note"');
    await req("POST", `/api/cards/${card}/comments`, { text: words.join(" ") });
    console.log(`logged on #${card}`);
    break;
  }

  case "backlog": {
    const { pos, flags, lists } = parse(rest);
    const text = pos.join(" ");
    const images = lists.image ?? [];
    if (sub !== "add" || (!text && !images.length)) die('usage: lanes backlog add "text" [--image f.png ...] [--project P] [--from WHO]');
    const form = new FormData();
    form.set("text", text);
    form.set("source", str(flags.source) ?? "cli");
    if (str(flags.project)) form.set("project", str(flags.project)!);
    if (str(flags.from)) form.set("from", str(flags.from)!);
    if (str(flags.lane)) form.set("lane", str(flags.lane)!);
    for (const f of images) {
      if (!existsSync(f)) die(`no such file: ${f}`);
      form.append("files", Bun.file(f), basename(f));
    }
    const c = await req("POST", "/api/backlog", form);
    for (const a of c.attachments ?? []) a.url = BASE + a.url;
    asJson ? console.log(JSON.stringify(c, null, 2)) : (printCard(c), c.attachments.forEach((a: any) => console.log(`     file: ${a.filename}  ${a.local_path}`)));
    break;
  }

  case "attach": {
    const [card, ...files] = [sub, ...rest];
    if (!card || !files.length) die("usage: lanes attach <card> <file> [file ...]");
    const form = new FormData();
    for (const f of files) {
      if (!existsSync(f)) die(`no such file: ${f}`);
      form.append("files", Bun.file(f), basename(f));
    }
    const out = await req("POST", `/api/cards/${card}/attachments`, form);
    for (const a of out) console.log(`attached ${a.filename} to #${card}  ${a.local_path}`);
    break;
  }

  case "building":
  case "shipped": {
    const { flags } = parse(process.argv.slice(3));
    const build = str(flags.build) ?? die(`usage: lanes ${cmd} --build "2.22.0 (31)" [--sha COMMIT] [--project ffft]`);
    const project = str(flags.project) ?? process.env.LANES_DEFAULT_PROJECT ?? "ffft";
    const r = await req("POST", `/api/projects/${encodeURIComponent(project)}/${cmd}`, { build, sha: str(flags.sha) });
    if (asJson) { console.log(JSON.stringify(r, null, 2)); break; }
    const to = cmd === "building" ? "In Build" : "Shipped";
    console.log(`${r.project}: build ${r.build} (${r.build_sha.slice(0, 9)})`);
    for (const c of r.moved) console.log(`  #${c.id}  ${c.from} → ${to}  ${c.title}`);
    for (const c of r.kept) console.log(`  #${c.id}  stays in ${c.lane}: ${c.why}  ${c.title}`);
    if (!r.moved.length && !r.kept.length) console.log(`  no cards in ${cmd === "building" ? "Approved" : "Approved or In Build"}`);
    break;
  }

  case "testflight": {
    const { pos, flags } = parse(rest);
    if (sub === "setup") {
      const proj = pos[0] ?? die("usage: lanes testflight setup <project> --bundle-id com.example.app");
      const bundle = str(flags["bundle-id"]) ?? die("--bundle-id is required");
      await req("POST", `/api/projects/${encodeURIComponent(proj)}/testflight`, { bundle_id: bundle });
      console.log(`TestFlight feedback for ${bundle} will flow into ${proj}'s Backlog. Run \`lanes testflight poll\` to check now.`);
    } else if (sub === "off") {
      const proj = pos[0] ?? die("usage: lanes testflight off <project>");
      await req("POST", `/api/projects/${encodeURIComponent(proj)}/testflight`, { bundle_id: null });
      console.log(`TestFlight import off for ${proj}`);
    } else if (sub === "poll") {
      const since = str(flags.since) ?? (str(flags.days) ? new Date(Date.now() - Number(flags.days) * 86400_000).toISOString() : undefined);
      for (const r of await req("POST", "/api/testflight/poll", since ? { since } : {})) console.log(r.error ? `${r.project}: error: ${r.error}` : `${r.project}: ${r.created} new card(s)`);
    } else if (sub === "stage") {
      // The push pipeline reports each stage here. Best-effort by design: on this account it must never fail a push.
      const project = str(flags.project) ?? process.env.LANES_DEFAULT_PROJECT ?? "ffft";
      const build = str(flags.build) ?? die('usage: lanes testflight stage --project ffft --build "2.23.0 (4)" --stage archive [--detail …] [--by …] [--error …]');
      const stage = str(flags.stage) ?? die("--stage is required (bump|waiting-for-build-lane|archive|export|upload|processing|ready|failed)");
      const payload: Record<string, unknown> = { build, stage };
      if (flags.detail !== undefined) payload.detail = str(flags.detail);
      if (flags.by !== undefined) payload.by = str(flags.by);
      if (flags.error !== undefined) payload.error = str(flags.error);
      if (flags["upload-json"] !== undefined) { try { payload.upload = JSON.parse(str(flags["upload-json"]) ?? "null"); } catch { die("--upload-json must be JSON"); } }
      const r = await req("POST", `/api/projects/${encodeURIComponent(project)}/testflight/stage`, payload);
      console.log(asJson ? JSON.stringify(r, null, 2) : `${project}: ${build} → ${stage}`);
    } else if (sub === "push") {
      const project = str(flags.project) ?? process.env.LANES_DEFAULT_PROJECT ?? "ffft";
      const s = await req("GET", `/api/testflight/push?project=${encodeURIComponent(project)}`);
      if (asJson) { console.log(JSON.stringify(s, null, 2)); break; }
      const c = s.current;
      console.log(c ? `current: ${c.build} · ${c.stage}${c.detail ? ` — ${c.detail}` : ""}${c.started_by ? ` (by ${c.started_by})` : ""}` : "no push recorded");
      if (s.build_lock) console.log(`build-lane lock: ${s.build_lock.owner}${s.build_lock.what ? ` (${s.build_lock.what})` : ""}`);
      if (s.push_lock) console.log(`push lock: pid ${s.push_lock.pid}`);
      for (const h of s.history ?? []) console.log(`  ${h.build}: ${h.ok ? "ready" : h.stage}`);
    } else if (sub === "status" || !sub) {
      const s = await req("GET", "/api/testflight");
      if (asJson) { console.log(JSON.stringify(s, null, 2)); break; }
      console.log(s.credentials ? `credentials: key ${s.credentials.key_id} (${s.credentials.key_path})` : "credentials: missing (set LANES_ASC_ISSUER_ID and LANES_ASC_KEY_PATH)");
      console.log(`polls every ${s.interval_min} min`);
      for (const p of s.projects) console.log(`${p.project}: ${p.bundle_id}  imported ${p.imported ?? 0}  last poll ${p.last_poll_at ?? "never"}${p.last_error ? `  ERROR: ${p.last_error}` : ""}`);
      if (!s.projects.length) console.log("no projects set up (lanes testflight setup <project> --bundle-id …)");
    } else die("usage: lanes testflight setup|status|poll|off|stage|push");
    break;
  }

  case "agents": {
    const { flags } = parse(process.argv.slice(3));
    const list = await req("GET", `/api/agents${flags.all ? "?all" : ""}`);
    if (asJson) { console.log(JSON.stringify(list, null, 2)); break; }
    const st = await req("GET", "/api/agents/status");
    if (st.problem) console.log(`! ${st.problem}`);
    if (!list.length) console.log("(no agent runs)");
    for (const a of list) console.log(`#${a.card_id}  ${a.state.padEnd(9)} ${a.started_at ?? a.created_at}  ${a.title}${a.session_uuid ? `\n     session ${a.session_uuid}` : ""}`);
    break;
  }

  case "agent": {
    const { pos, flags } = parse(rest);
    const card = pos[0] ?? die("usage: lanes agent start|stop|log <card>");
    if (sub === "start") { const a = await req("POST", `/api/cards/${card}/agent`, {}); console.log(`agent ${a.state} for #${card}`); }
    else if (sub === "stop") { await req("POST", `/api/cards/${card}/agent/stop`, {}); console.log(`stopped the agent on #${card}`); }
    else if (sub === "log") {
      const r = await req("GET", `/api/cards/${card}/agent/log?max=${str(flags.max) ?? 300}`);
      if (!r.agent) die(`no agent runs for #${card}`);
      console.log(`run ${r.agent.id}: ${r.agent.state}${r.agent.session_uuid ? `, session ${r.agent.session_uuid}` : ""}`);
      for (const l of r.lines) console.log(l);
    } else die("usage: lanes agent start|stop|log <card>");
    break;
  }

  case "import":
  case "--import": {
    const file = sub ?? die("usage: lanes import <file.json>");
    let data: any;
    try { data = JSON.parse(readFileSync(file, "utf8")); } catch (e: any) { die(`cannot read ${file}: ${e.message}`); }
    for (const p of data.projects ?? []) if (p.repoPath) p.repoPath = resolve(expand(p.repoPath));
    const s = await req("POST", "/api/import", data);
    console.log(asJson ? JSON.stringify(s) : `imported ${file}: ${s.projects} project(s); cards ${s.created} created, ${s.updated} updated, ${s.unchanged} unchanged; ${s.links_added} links, ${s.questions_added} questions added`);
    break;
  }

  case "wait":
    await wait(parse(process.argv.slice(3)).flags);
    break;

  default:
    die(`unknown command "${cmd}". Try: lanes help`);
}
