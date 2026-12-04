import { networkInterfaces } from "node:os";
import { join } from "node:path";
import * as feedback from "./feedback";
import * as store from "./db";
import { renderMarkdown } from "./md";
import { advertise } from "./mdns";
import { cardBrief } from "./brief";
import * as testflight from "./testflight";
import * as agents from "./agents";

const PORT = Number(process.env.LANES_PORT ?? 4747);
const HOST = process.env.LANES_HOST ?? "0.0.0.0";
const TOKEN = process.env.LANES_TOKEN || "";
const PUBLIC = join(import.meta.dir, "..", "public");

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

// Anything that isn't the web UI is Claude. The UI sends X-Lanes-Actor: human.
const actorOf = (req: Request): store.Actor => (req.headers.get("x-lanes-actor") === "human" ? "human" : "claude");

function authorized(req: Request, url: URL) {
  if (!TOKEN) return true;
  const h = req.headers.get("authorization");
  return h === `Bearer ${TOKEN}` || url.searchParams.get("token") === TOKEN;
}

async function body(req: Request): Promise<any> {
  try { return await req.json(); } catch { throw new store.HttpError(400, "body must be JSON"); }
}

// Enrich events with a snapshot of the card so a waiting Claude session has what it needs to act.
function withCard(e: store.Event) {
  const c = e.card_id ? store.getCard(e.card_id) : null;
  return {
    ...e,
    card: c && { id: c.id, key: c.key, repo_path: store.getProject(c.project_id)?.repo_path ?? null, title: c.title, lane: c.lane, project: c.project, project_key: c.project_key, branch: c.branch, session_id: c.session_id, status: c.status, open_questions: c.open_questions, group: c.group_key, group_session: c.group_session },
  };
}

// ---------- long-poll waiters ----------
type Filter = { since: number; project?: string; actor?: string; card?: number; group?: string; kinds?: string[] };
type Waiter = Filter & { resolve: (ev: store.Event[]) => void };
const waiters = new Set<Waiter>();
const sseClients = new Set<ReadableStreamDefaultController>();
const enc = new TextEncoder();

store.onEvent((e) => {
  // Every new human-captured card (page, phone, email, TestFlight) gets a triage agent if the project has them on.
  if (e.card_id && e.actor === "human" && (e.kind === "backlog_added" || e.kind === "created")) {
    try { agents.onCardAdded(e.card_id); } catch (err) { console.error("auto-agent:", err); }
  }
  try { agents.onHumanAction(e); } catch (err) { console.error("auto-agent resume:", err); }
  const msg = enc.encode(`id: ${e.id}\nevent: change\ndata: ${JSON.stringify(e)}\n\n`);
  for (const c of sseClients) { try { c.enqueue(msg); } catch { sseClients.delete(c); } }
  for (const w of waiters) {
    const hits = store.eventsSince(w);
    if (hits.length) { waiters.delete(w); w.resolve(hits); }
  }
});

async function waitForEvents(f: Filter, timeoutMs: number, signal: AbortSignal) {
  const now = store.eventsSince(f);
  if (now.length || timeoutMs <= 0) return now;
  return new Promise<store.Event[]>((resolve) => {
    const w: Waiter = { ...f, resolve: (ev) => { clearTimeout(t); resolve(ev); } };
    const t = setTimeout(() => { waiters.delete(w); resolve([]); }, timeoutMs);
    signal.addEventListener("abort", () => { clearTimeout(t); waiters.delete(w); resolve([]); });
    waiters.add(w);
  });
}

// ---------- routes ----------
async function api(req: Request, url: URL): Promise<Response> {
  const p = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  const actor = actorOf(req);
  let r: RegExpMatchArray | null;

  if (p === "/api/health") return json({ ok: true, max_event_id: store.maxEventId() });

  if (p === "/api/projects" && m === "GET") return json(store.listProjects());
  if ((r = p.match(/^\/api\/projects\/([^/]+)\/playbook$/)) && m === "GET") {
    const proj = store.getProject(decodeURIComponent(r[1]));
    if (!proj) throw new store.HttpError(404, "project not found");
    return new Response(proj.playbook ?? store.DEFAULT_PLAYBOOK, { headers: { "content-type": "text/markdown; charset=utf-8" } });
  }
  if (p === "/api/projects" && m === "POST") {
    const b = await body(req);
    if (!b.key && !b.name) throw new store.HttpError(400, "key is required");
    const existing = store.getProject(b.key ?? b.name);
    const meta = b.build_lanes !== undefined ? { ...(existing?.meta ?? {}), build_lanes: Number(b.build_lanes) || undefined } as any : undefined;
    return json(store.upsertProject(b.key ?? b.name, b.repo_path, b.lanes, { name: b.display_name, playbook: b.playbook, session_lane: b.session_lane, meta }));
  }
  // The TestFlight build hooks: push_to_testflight.py calls `building` before the archive/upload, `shipped` after it.
  if ((r = p.match(/^\/api\/projects\/([^/]+)\/building$/)) && m === "POST") {
    const b = await body(req);
    return json(store.markBuilding(decodeURIComponent(r[1]), String(b.build ?? ""), b.sha ?? null));
  }
  if ((r = p.match(/^\/api\/projects\/([^/]+)\/shipped$/)) && m === "POST") {
    const b = await body(req);
    const out = store.markShipped(decodeURIComponent(r[1]), String(b.build ?? ""), b.sha ?? null);
    void feedback.afterShipped(out.project, out.feedback); // App Store Connect side, opt-in and best-effort: never delays or fails the hook
    return json(out);
  }

  if (p === "/api/cards" && m === "GET") {
    const cards = store.listCards({ project: url.searchParams.get("project") ?? undefined, lane: url.searchParams.get("lane") ?? undefined, archived: url.searchParams.has("archived") });
    return json(cards.map((c) => { const p = store.getProject(c.project_id)!; return { ...c, waiting: store.waitingReasons(c, p), burst_triage: store.burstTriage(c, p) }; }));
  }
  if (p === "/api/cards" && m === "POST") return json(store.createCard(await body(req), actor), 201);

  if ((r = p.match(/^\/api\/cards\/(\d+)$/))) {
    const id = Number(r[1]);
    if (m === "GET") {
      const c = store.getCardFull(id);
      if (!c) throw new store.HttpError(404, `card ${id} not found`);
      // A card in a group Lanes runs shows the group agent's run.
      const agent = (c.group_key && agents.latestForGroup(c.group_key)) || agents.latestForCard(id);
      const withAgent = { ...c, agent, agent_problem: agents.runnerStatus().problem };
      if (!url.searchParams.has("html")) return json(withAgent);
      // Rich text for what Claude writes: the spec, the agent's final summary, its comments and status lines.
      const md = (t: any) => (typeof t === "string" && t ? renderMarkdown(t) : "");
      return json({
        ...withAgent,
        spec_html: md(c.spec),
        agent: withAgent.agent ? { ...withAgent.agent, summary_html: md(withAgent.agent.summary) } : null,
        events: c.events.map((e: any) => e.actor === "human" ? e : {
          ...e,
          payload: { ...e.payload, ...(e.payload?.text ? { text_html: md(e.payload.text) } : {}), ...(e.payload?.status ? { status_html: md(e.payload.status) } : {}), ...(e.payload?.summary ? { summary_html: md(e.payload.summary) } : {}) },
        }),
        status_html: md(c.status),
      });
    }
    if (m === "PATCH") {
      const b = await body(req);
      const before = store.getCard(id);
      const { start_agent, ...patch } = b ?? {};
      // A consolidation run's CLI sends X-Lanes-Burst: it may move that burst's cards out of Backlog.
      const burstRun = Number(req.headers.get("x-lanes-burst")) || null;
      const card = store.updateCard(id, patch, actor, { burstRun });
      // An orchestrator's --start-agent starts the build agent like Hari's move to Ready would, whether this call moved
      // the card into Ready or it was already there (a card created in Ready). onOrchestratorReady refuses anything
      // not in Ready and never queues a second run, and it says why it didn't start.
      if (start_agent && actor !== "human" && before)
        return json({ ...card, agent_start: agents.onOrchestratorReady(id, before.lane) });
      return json(card);
    }
    if (m === "DELETE") {
      try { agents.stop(id); } catch {}
      store.deleteCard(id);
      return json({ ok: true });
    }
  }
  if ((r = p.match(/^\/api\/cards\/(\d+)\/brief$/)) && m === "GET")
    return new Response(cardBrief(Number(r[1]), server.port!), { headers: { "content-type": "text/markdown; charset=utf-8" } });
  if ((r = p.match(/^\/api\/cards\/(\d+)\/request-session$/)) && m === "POST")
    return json(store.requestSession(Number(r[1]), actor, "requested"), 201);
  if ((r = p.match(/^\/api\/cards\/(\d+)\/claim$/)) && m === "POST")
    return json(store.claimCard(Number(r[1]), String((await body(req)).session ?? ""), actor));

  if ((r = p.match(/^\/api\/cards\/(\d+)\/links$/)) && m === "POST") {
    const b = await body(req);
    return json(store.addLink(Number(r[1]), b.label, b.url, actor), 201);
  }
  if ((r = p.match(/^\/api\/cards\/(\d+)\/questions$/)) && m === "POST") {
    const b = await body(req);
    return json(store.ask(Number(r[1]), b.text, b.choices ?? null, actor, { kind: b.kind, default: b.default, variants: b.variants ?? null }), 201);
  }
  // Hari's buttons on a card in Review. Rework is his alone. Approve from an agent (actor=claude) is the auto-approve
  // of a card that doesn't need Hari (needs_hari 'no', evidence, nothing open); approveCard refuses anything else.
  if (p === "/api/reconcile" && m === "POST") { const promoted = agents.promoteBacklog(); return json({ promoted, ...agents.reconcileReady() }); }
  if ((r = p.match(/^\/api\/cards\/(\d+)\/(approve|rework)$/)) && m === "POST") {
    const id = Number(r[1]);
    if (r[2] === "approve") return json(store.approveCard(id, actor));
    if (actor !== "human") throw new store.HttpError(403, `Only Hari can rework a card. Leave it in Review and stop.`);
    return json(store.reworkCard(id, String((await body(req)).comment ?? ""), actor));
  }
  // Merge a duplicate into the card that's kept (the consolidation run, or anyone).
  if ((r = p.match(/^\/api\/cards\/(\d+)\/merge$/)) && m === "POST") {
    const into = Number((await body(req)).into);
    if (!into) throw new store.HttpError(400, "into (the card to keep) is required");
    const out = store.mergeCard(Number(r[1]), into, actor);
    agents.onMerged(out.dup.id, out.keep.id, out.notify);
    return json(out);
  }
  // Archive / unarchive: Hari's action only. Archiving stops the card's agent runs and frees its lane claim.
  if ((r = p.match(/^\/api\/cards\/(\d+)\/(archive|unarchive)$/)) && m === "POST") {
    if (actor !== "human") throw new store.HttpError(403, `Only Hari can ${r[2]} a card.`);
    const id = Number(r[1]);
    if (r[2] === "unarchive") return json(store.unarchiveCard(id, actor));
    const card = store.archiveCard(id, String((await req.json().catch(() => ({}))).reason ?? ""), actor);
    return json({ ...card, agent: agents.onArchived(id) });
  }
  if ((r = p.match(/^\/api\/cards\/(\d+)\/comments$/)) && m === "POST") {
    const b = await body(req);
    return json(store.comment(Number(r[1]), b.text ?? "", actor), 201);
  }
  // Several answers in one go (the card's single Send). Skipped questions stay open; the agent resumes once, now.
  if ((r = p.match(/^\/api\/cards\/(\d+)\/answers$/)) && m === "POST") {
    const id = Number(r[1]);
    const list = ((await body(req)).answers ?? []) as { id: number; answer: string }[];
    const valid = list.filter((a) => String(a.answer ?? "").trim());
    if (!valid.length) throw new store.HttpError(400, "no answers");
    const own = new Set(store.getCardFull(id)?.questions.map((q: any) => q.id) ?? []);
    for (const a of valid) if (!own.has(Number(a.id))) throw new store.HttpError(400, `question ${a.id} is not on card ${id}`);
    const out = valid.map((a) => store.answer(Number(a.id), String(a.answer), actor));
    if (actor === "human") agents.onHumanAction({ card_id: id, kind: "answered_batch", actor, payload: {} });
    return json(out);
  }
  if ((r = p.match(/^\/api\/questions\/(\d+)\/answer$/)) && m === "POST") {
    const b = await body(req);
    return json(store.answer(Number(r[1]), String(b.answer ?? ""), actor));
  }

  // Long-poll. ?since=<event id>&project=X&actor=human&timeout=<seconds, max 120>
  if (p === "/api/events" && m === "GET") {
    const sinceParam = url.searchParams.get("since");
    const since = sinceParam === null || sinceParam === "" ? store.maxEventId() : Number(sinceParam);
    const timeout = Math.min(Number(url.searchParams.get("timeout") ?? 0), 120) * 1000;
    const kinds = url.searchParams.get("kind")?.split(",").map((k) => k.trim()).filter(Boolean);
    const card = Number(url.searchParams.get("card")) || undefined;
    const group = url.searchParams.get("group") || undefined;
    if (group && !store.getGroup(group)) throw new store.HttpError(404, `group ${group} not found (lanes group list)`);
    const f: Filter = { since, project: url.searchParams.get("project") ?? undefined, actor: url.searchParams.get("actor") || undefined, card, group, kinds };
    const ev = await waitForEvents(f, timeout, req.signal);
    return json({ since, max_event_id: store.maxEventId(), events: ev.map(withCard) });
  }

  if (p === "/api/stream" && m === "GET") {
    let ctrl: ReadableStreamDefaultController;
    let ping: Timer;
    const stream = new ReadableStream({
      start(c) {
        ctrl = c;
        sseClients.add(c);
        c.enqueue(enc.encode(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ max_event_id: store.maxEventId() })}\n\n`));
        ping = setInterval(() => { try { c.enqueue(enc.encode(`: ping\n\n`)); } catch { clearInterval(ping); } }, 20000);
      },
      cancel() { clearInterval(ping); sseClients.delete(ctrl); },
    });
    req.signal.addEventListener("abort", () => { clearInterval(ping); sseClients.delete(ctrl); });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" },
    });
  }

  // Quick capture. multipart/form-data: text, project?, source? (ui|email|cli), from?, and any number of file fields.
  // Also accepts JSON {text, project, source, from} for text-only feeders.
  if (p === "/api/backlog" && m === "POST") {
    const ct = req.headers.get("content-type") ?? "";
    if (ct.includes("multipart/form-data") || ct.includes("application/x-www-form-urlencoded")) {
      const form = await req.formData();
      const files = [...form.values()].filter((v): v is File => typeof v !== "string");
      const s = (k: string) => (typeof form.get(k) === "string" ? (form.get(k) as string) : undefined);
      return json(await store.addBacklog({ text: s("text") ?? "", project: s("project"), source: s("source"), from: s("from"), lane: s("lane"), files }), 201);
    }
    const b = await body(req);
    return json(await store.addBacklog({ text: b.text ?? "", project: b.project, source: b.source, from: b.from, lane: b.lane }), 201);
  }

  if ((r = p.match(/^\/api\/cards\/(\d+)\/attachments$/)) && m === "POST") {
    const form = await req.formData().catch(() => { throw new store.HttpError(400, "expected multipart/form-data"); });
    const files = [...form.values()].filter((v): v is File => typeof v !== "string");
    if (!files.length) throw new store.HttpError(400, "no files");
    return json(await store.addAttachments(Number(r[1]), files, actor), 201);
  }

  if ((r = p.match(/^\/api\/attachments\/(\d+)$/)) && m === "GET") {
    const a = store.getAttachment(Number(r[1]));
    if (!a) throw new store.HttpError(404, "attachment not found");
    const f = Bun.file(a.local_path);
    if (!(await f.exists())) throw new store.HttpError(410, "attachment file missing on disk");
    return new Response(f, { headers: store.attachmentHeaders(a) });
  }

  // Card groups: one owner session gets the events of several cards; their own agents never run.
  if (p === "/api/groups" && m === "GET") return json(store.listGroups(url.searchParams.get("project") ?? undefined));
  if (p === "/api/groups" && m === "POST") {
    const b = await body(req);
    store.createGroup({ key: b.key, project: b.project, title: b.title, session: b.session }, actor);
    try { return json(agents.joinGroup(String(b.key), b.cards ?? [], actor), 201); }
    catch (e) { store.deleteGroup(String(b.key), actor); throw e; }
  }
  if ((r = p.match(/^\/api\/groups\/([^/]+)$/))) {
    const key = decodeURIComponent(r[1]);
    if (m === "GET") { const g = store.getGroup(key); if (!g) throw new store.HttpError(404, `group ${key} not found`); return json(g); }
    if (m === "PATCH") { const b = await body(req); return json(store.updateGroup(key, { session: b.session, title: b.title }, actor)); }
    if (m === "DELETE") return json(store.deleteGroup(key, actor));
  }
  if ((r = p.match(/^\/api\/groups\/([^/]+)\/start$/)) && m === "POST") return json(agents.startGroup(decodeURIComponent(r[1]), actor), 201);
  // Bursts: Backlog cards one sender sent close together; they settle, then one consolidation run sorts them.
  if (p === "/api/bursts" && m === "GET")
    return json(store.listBursts({ project: url.searchParams.get("project") ?? undefined, state: url.searchParams.get("state") ?? undefined }));
  if ((r = p.match(/^\/api\/bursts\/(\d+)$/)) && m === "GET") {
    const b = store.getBurst(Number(r[1]));
    if (!b) throw new store.HttpError(404, "burst not found");
    return json({ ...b, blocker: b.state === "open" ? store.burstBlocker(b) : null });
  }
  if ((r = p.match(/^\/api\/bursts\/(\d+)\/settle$/)) && m === "POST") {
    // "Done sending": settle now and close it on the spot if nothing else (a card still triaging) holds it open.
    store.settleBurstNow(Number(r[1]), actor);
    agents.checkBursts();
    const b = store.getBurst(Number(r[1]))!;
    return json({ ...b, blocker: b.state === "open" ? store.burstBlocker(b) : null });
  }
  if ((r = p.match(/^\/api\/bursts\/(\d+)\/done$/)) && m === "POST") {
    const b = await req.json().catch(() => ({}));
    return json(store.finishBurst(Number(r[1]), b.summary ? String(b.summary) : null, actor));
  }
  if ((r = p.match(/^\/api\/groups\/([^/]+)\/cards$/)) && m === "POST") {
    const key = decodeURIComponent(r[1]);
    const b = await body(req);
    if (b.remove?.length) store.removeFromGroup(key, b.remove.map(Number), actor);
    return json(agents.joinGroup(key, b.add ?? [], actor));
  }

  if (p === "/api/waiting" && m === "GET") return json(store.waitingOnHuman(url.searchParams.get("project") ?? undefined));
  if (p === "/api/build-lanes" && m === "GET") return json(agents.buildLanes(url.searchParams.get("project") ?? undefined));
  if (p === "/api/agents" && m === "GET") return json(agents.listAgents(url.searchParams.has("all")));
  if (p === "/api/agents/status" && m === "GET") return json(agents.runnerStatus());
  if ((r = p.match(/^\/api\/cards\/(\d+)\/agent$/)) && m === "POST") return json(agents.enqueue(Number(r[1]), "manual", actor), 201);
  if ((r = p.match(/^\/api\/cards\/(\d+)\/agent\/stop$/)) && m === "POST") return json(agents.stop(Number(r[1])));
  if ((r = p.match(/^\/api\/cards\/(\d+)\/agent\/log$/)) && m === "GET")
    return json(agents.readableLog(Number(r[1]), Number(url.searchParams.get("agent")) || undefined, Number(url.searchParams.get("max")) || 300));
  if ((r = p.match(/^\/api\/projects\/([^/]+)\/resolve-feedback$/)) && m === "POST")
    return json(store.setResolveFeedback(decodeURIComponent(r[1]), String((await body(req)).mode ?? "")));
  if ((r = p.match(/^\/api\/projects\/([^/]+)\/auto$/)) && m === "POST")
    return json(agents.setAuto(decodeURIComponent(r[1]), !!(await body(req)).enabled));

  if (p === "/api/testflight" && m === "GET") return json(testflight.status());
  if (p === "/api/testflight/poll" && m === "POST") {
    const b = await req.json().catch(() => ({}));
    if (b.since) testflight.rewind(String(b.since));
    return json(await testflight.pollAll());
  }
  if ((r = p.match(/^\/api\/projects\/([^/]+)\/testflight$/)) && m === "POST") {
    const b = await body(req);
    return json(testflight.configureProject(decodeURIComponent(r[1]), b.bundle_id || null));
  }
  // The push script reports each TestFlight push stage here (best-effort; it never fails the push on our account).
  if ((r = p.match(/^\/api\/projects\/([^/]+)\/testflight\/stage$/)) && m === "POST") {
    const b = await body(req);
    const proj = store.getProject(decodeURIComponent(r[1]));
    if (!proj) throw new store.HttpError(404, `project ${decodeURIComponent(r[1])} not found`);
    const st = store.recordStage(proj.key, String(b.build ?? ""), String(b.stage ?? ""), {
      detail: b.detail ?? undefined, by: b.by ?? undefined, upload: b.upload ?? undefined, error: b.error ?? undefined,
    });
    // After the upload, Lanes takes over: poll App Store Connect for this build's processingState → ready/failed.
    if (b.stage === "processing") testflight.startProcessingPoll(proj.key, String(b.build));
    return json(st.current);
  }
  // The TestFlight strip's data: current push, history, and the two locks (build-lane + push).
  if (p === "/api/testflight/push" && m === "GET") {
    const proj = url.searchParams.get("project") ?? process.env.LANES_DEFAULT_PROJECT ?? "ffft";
    const pr = store.getProject(proj);
    if (!pr) throw new store.HttpError(404, `project ${proj} not found`);
    const st = store.pushState(pr.key);
    return json({ ...st, median_upload_sec: store.medianUploadSeconds(st), build_lock: agents.buildLanes(pr.key).lock, push_lock: agents.pushLock() });
  }

  if (p === "/api/import" && m === "POST") return json(store.importData(await body(req)));

  if (p === "/api/render" && m === "POST") return json({ html: renderMarkdown((await body(req)).markdown ?? "") });

  throw new store.HttpError(404, `no route ${m} ${p}`);
}

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  idleTimeout: 0, // SSE and long-polls stay open
  maxRequestBodySize: 64 * 1024 * 1024, // a handful of phone photos
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      if (!authorized(req, url)) return json({ error: "unauthorized: set LANES_TOKEN / enter the token" }, 401);
      try { return await api(req, url); }
      catch (e: any) {
        if (e instanceof store.HttpError) return json({ error: e.message }, e.status);
        console.error(e);
        return json({ error: String(e?.message ?? e) }, 500);
      }
    }
    // Static files. Every unknown path serves the single page.
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    if (!rel.includes("..")) {
      const f = Bun.file(join(PUBLIC, rel));
      if (await f.exists()) return new Response(f, { headers: { "cache-control": "no-cache" } });
    }
    return new Response(Bun.file(join(PUBLIC, "index.html")), { headers: { "cache-control": "no-cache" } });
  },
});

function lanIPs(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i): i is NonNullable<typeof i> => !!i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
}

console.log(`Lanes running on port ${server.port}${TOKEN ? " (token required)" : " (no token: LAN only, never expose to the internet)"}`);
console.log(`  local: http://localhost:${server.port}`);
testflight.startPoller();
testflight.resumeProcessingPolls(); // a push mid-processing when the server restarted keeps being polled
agents.startRunner();
// Questions left open past LANES_QUESTION_DEFAULT_HOURS get their stated default; the card's agent resumes.
setInterval(() => {
  try { for (const id of store.applyDueDefaults()) agents.onDefaultsApplied(id); }
  catch (e) { console.error("question defaults:", e); }
}, Number(process.env.LANES_QUESTION_CHECK_SEC ?? 60) * 1000);
const mdnsHost = HOST === "127.0.0.1" || HOST === "localhost" ? null : advertise(server.port!);
if (mdnsHost) console.log(`  phone: http://${mdnsHost}:${server.port}`);
for (const ip of lanIPs()) console.log(`  phone: http://${ip}:${server.port}`);
