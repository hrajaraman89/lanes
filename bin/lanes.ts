#!/usr/bin/env bun
// lanes: command-line client for the Lanes board. Everything it writes is recorded with actor=claude.
import { readFileSync } from "node:fs";

const BASE = (process.env.LANES_URL ?? "http://localhost:4747").replace(/\/+$/, "");
const TOKEN = process.env.LANES_TOKEN ?? "";

const HELP = `lanes: read and write the Lanes board (server at ${BASE})

  lanes project add <name> [--repo PATH] [--lanes A,B,C]
  lanes project list [--json]

  lanes card create --project P --title T [--lane L] [--spec-file f.md | --spec TEXT]
                    [--session local_x] [--status TEXT] [--json]
  lanes card update <id> [--lane L] [--status TEXT] [--session ID] [--title T]
                    [--spec-file f.md | --spec TEXT] [--json]
  lanes card get <id> [--json]
  lanes list [--project P] [--lane L] [--json]

  lanes link add <card> <label> <url>
  lanes ask <card> "question" [--choices a,b,c]
  lanes log <card> "note"

  lanes wait [--project P] [--since EVENT_ID] [--timeout 3000s]
      Blocks until a human event (lane move, answer, comment) arrives after --since,
      prints each pending event as one JSON line, exits 0. Exits 2 on timeout.
      Without --since it only reports events that happen after it starts.

Env: LANES_URL (default http://localhost:4747), LANES_TOKEN (if the server sets one).`;

// ---------- arg parsing ----------
function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}
const str = (v: string | true | undefined) => (typeof v === "string" ? v : undefined);

function die(msg: string, code = 1): never {
  console.error(`lanes: ${msg}`);
  process.exit(code);
}

// ---------- http ----------
async function call(method: string, path: string, data?: unknown, signal?: AbortSignal): Promise<any> {
  const headers: Record<string, string> = { "x-lanes-actor": "claude" };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  if (data !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(BASE + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data), signal });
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
  if (c.session_id) console.log(`     session: ${c.session_id}`);
}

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
      const qs = new URLSearchParams({ since: String(since), actor: "human", timeout: String(left) });
      if (project) qs.set("project", project);
      const ctl = new AbortController();
      const kill = setTimeout(() => ctl.abort(), (left + 15) * 1000);
      const out = await call("GET", `/api/events?${qs}`, undefined, ctl.signal).finally(() => clearTimeout(kill));
      if (warned) { console.error("lanes wait: reconnected"); warned = false; }
      backoff = 500;
      if (out.events.length) {
        for (const e of out.events) console.log(JSON.stringify(e));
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
      if (!pos[0]) die("usage: lanes project add <name> [--repo PATH] [--lanes A,B,C]");
      const lanes = str(flags.lanes)?.split(",").map((s) => s.trim()).filter(Boolean);
      const p = await req("POST", "/api/projects", { name: pos[0], repo_path: str(flags.repo), lanes });
      console.log(asJson ? JSON.stringify(p, null, 2) : `project ${p.id} ${p.name}  lanes: ${p.lanes.join(" > ")}`);
    } else if (sub === "list") {
      const ps = await req("GET", "/api/projects");
      if (asJson) console.log(JSON.stringify(ps, null, 2));
      else for (const p of ps) console.log(`${p.id}  ${p.name}  ${p.repo_path ?? ""}`);
    } else die("usage: lanes project add|list");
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
      const spec = specFrom(flags);
      if (spec !== undefined) patch.spec = spec;
      if (!Object.keys(patch).length) die("nothing to update");
      const c = await req("PATCH", `/api/cards/${id}`, patch);
      asJson ? console.log(JSON.stringify(c, null, 2)) : printCard(c);
    } else if (sub === "get") {
      const id = pos[0] ?? die("usage: lanes card get <id> [--json]");
      const c = await req("GET", `/api/cards/${id}`);
      if (asJson) console.log(JSON.stringify(c, null, 2));
      else {
        printCard(c);
        for (const l of c.links) console.log(`     link: ${l.label}  ${l.url}`);
        for (const q of c.questions) console.log(`     Q${q.id}: ${q.text}${q.answer ? `  -> ${q.answer}` : "  (open)"}`);
        if (c.spec) console.log(`\n${c.spec}`);
      }
    } else die("usage: lanes card create|update|get");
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
    if (!card || !text) die('usage: lanes ask <card> "question" [--choices a,b,c]');
    const choices = str(flags.choices)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
    const q = await req("POST", `/api/cards/${card}/questions`, { text, choices });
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

  case "wait":
    await wait(parse(process.argv.slice(3)).flags);
    break;

  default:
    die(`unknown command "${cmd}". Try: lanes help`);
}
