// Lanes web UI. Plain JS, no build step. Every write is sent as actor=human.
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

const state = { projects: [], project: null, cards: [], lane: null, cardId: null, card: null };

// ---------- api ----------
async function api(method, path, data) {
  const headers = { "x-lanes-actor": "human" };
  const token = store.get("lanes-token");
  if (token) headers.authorization = `Bearer ${token}`;
  if (data !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  if (res.status === 401) { showTokenGate(); throw new Error("unauthorized"); }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) { toast(out.error || `HTTP ${res.status}`); throw new Error(out.error); }
  return out;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), 2600);
}

function showTokenGate() {
  if ($(".token-gate")) return;
  $("#lanepicker").innerHTML = "";
  $("#board").innerHTML = `
    <form class="token-gate">
      <h2>Token required</h2>
      <p>This Lanes server was started with <code>LANES_TOKEN</code>. Enter it once; it's kept in this browser.</p>
      <input name="token" type="password" autocomplete="off" autocapitalize="off" placeholder="LANES_TOKEN" required>
      <button class="btn primary" type="submit">Save</button>
    </form>`;
  $(".token-gate").onsubmit = (e) => {
    e.preventDefault();
    store.set("lanes-token", new FormData(e.target).get("token").trim());
    location.reload();
  };
}

// ---------- time ----------
function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

// ---------- routing: #/<project>[/<cardId>|/add] ----------
function parseHash() {
  const [, p, c] = location.hash.match(/^#\/([^/]*)\/?(\d+|add)?/) || [];
  return { project: p ? decodeURIComponent(p) : null, cardId: c && c !== "add" ? Number(c) : null, add: c === "add" };
}
function go(project, cardId) {
  const h = `#/${encodeURIComponent(project ?? "")}${cardId ? "/" + cardId : ""}`;
  if (location.hash !== h) location.hash = h;
  else route();
}

async function route() {
  const { project, cardId, add } = parseHash();
  if (!state.projects.length) state.projects = await api("GET", "/api/projects");
  const p = state.projects.find((x) => x.key === project) || state.projects.find((x) => x.key === store.get("lanes-project")) || state.projects[0];
  if (p && p.key !== project) return go(p.key, add ? "add" : cardId);
  const changed = state.project?.key !== p?.key;
  state.project = p || null;
  if (p) store.set("lanes-project", p.key);
  renderProjectPicker();
  renderProjectLinks();
  if (changed || !state.cards.length) await loadBoard();
  state.cardId = cardId;
  if (add) openCapture();
  else if (cardId) await loadCard();
  else closeSheet();
}

// ---------- board ----------
async function loadWaiting() {
  state.waiting = await api("GET", "/api/waiting").catch(() => state.waiting || []);
  renderWaiting();
}

function renderWaiting() {
  const el = $("#waiting");
  const items = state.waiting || [];
  el.hidden = !state.projects.length;
  const many = new Set(items.map((c) => c.project_key)).size > 1 || state.projects.length > 1;
  const collapsed = store.get("lanes-waiting-collapsed") === "1";
  el.innerHTML = `<details ${collapsed ? "" : "open"}>
    <summary><span class="wtitle">Waiting on you</span><span class="wcount ${items.length ? "has" : ""}">${items.length}</span></summary>
    ${items.length
      ? `<div class="wlist">${items.map((c) => `<a class="witem" href="#/${encodeURIComponent(c.project_key)}/${c.id}">
          <span class="wt">${esc(c.title)}</span>
          <span class="wmeta">${c.reasons.map((r) => `<span class="badge ${/question|blocked/.test(r) ? "" : "soft"}">${esc(r)}</span>`).join("")}
            <span class="chip">${esc(c.lane)}</span>${many ? `<span>${esc(c.project)}</span>` : ""}<span>#${c.id}</span></span>
        </a>`).join("")}</div>`
      : `<div class="wempty">Nothing needs you right now.</div>`}
  </details>`;
  el.querySelector("details").addEventListener("toggle", (e) => store.set("lanes-waiting-collapsed", e.target.open ? null : "1"));
}

// ---------- build lanes strip (read-only) ----------
async function loadBuildLanes() {
  if (!state.project?.repo_path) { $("#buildlanes").hidden = true; return; }
  state.buildLanes = await api("GET", `/api/build-lanes?project=${encodeURIComponent(state.project.key)}`).catch(() => state.buildLanes);
  renderBuildLanes();
}
function renderBuildLanes() {
  const el = $("#buildlanes");
  const b = state.buildLanes;
  el.hidden = !b?.lanes?.length;
  if (el.hidden) return;
  const collapsed = store.get("lanes-buildlanes-collapsed") === "1";
  const busy = b.lanes.filter((l) => !l.free).length;
  const stray = b.stray || [];
  el.innerHTML = `<details ${collapsed ? "" : "open"}>
    <summary><span class="wtitle">Build lanes</span><span class="wcount ${busy ? "has" : ""}">${busy}/${b.count || b.lanes.length} busy</span>
      ${b.lock ? `<span class="bl-lock">build lock: ${esc(b.lock.owner)}${b.lock.since ? ` · ${ago(b.lock.since)}` : ""}</span>` : `<span class="bl-lock">build lock free</span>`}
      ${b.queue?.length ? `<span class="bl-lock">${b.queue.length} waiting</span>` : ""}</summary>
    <div class="bl-rows">${b.lanes.map((l) => `<div class="bl-row ${l.free ? "free" : ""}">
      <span class="bl-name">${esc(l.lane)}</span>
      ${l.free
        ? `<span class="bl-free">free</span>${l.branch && l.branch !== "(detached)" ? `<span class="session">${esc(l.branch)}</span>` : ""}`
        : `${l.card ? `<a class="bl-card" href="#/${encodeURIComponent(l.card.project_key)}/${l.card.id}">#${l.card.id} ${esc(l.card.title)}</a>` : `<span class="bl-card">${esc(l.owner || "claimed")}</span>`}
           <span class="bl-meta">${l.branch ? `<span class="session">${esc(l.branch)}</span>` : ""}
           ${l.claimed_at ? `<span>claimed ${ago(l.claimed_at)}</span>` : ""}
           ${l.agent_state ? `<span class="chip agent">agent ${esc(l.agent_state)}</span>` : `<span class="chip">no agent run</span>`}
           ${l.holds_build_lock ? `<span class="badge" title="${esc(b.lock?.what || "")}">holds build lock${b.lock?.what ? `: ${esc(b.lock.what.split(" ")[0])}` : ""}</span>` : ""}</span>`}
    </div>`).join("")}</div>
    ${stray.length ? `<div class="bl-stray">${stray.length} stray lane folder${stray.length > 1 ? "s" : ""}: ${stray.map((x) => esc(x.name) + (x.claimed ? " (claimed)" : "")).join(", ")}</div>` : ""}
  </details>`;
  el.querySelector("details").addEventListener("toggle", (e) => store.set("lanes-buildlanes-collapsed", e.target.open ? null : "1"));
}
setInterval(() => { if (!document.hidden && state.project) loadBuildLanes(); }, 30000);

// ---------- TestFlight push strip (read-only): stages, elapsed, locks, history ----------
const TF_STAGE = {
  bump: "Version bump", "waiting-for-build-lane": "Waiting for build lane", archive: "Archiving",
  export: "Exporting", upload: "Uploading", processing: "Processing at Apple", ready: "Ready", failed: "Failed",
};
function fmtDur(sec) {
  if (sec == null) return "";
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return s ? `${m}m${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? (m % 60) + "m" : ""}`;
}
function fmtBytes(n) {
  if (n == null) return "";
  const u = ["B", "KB", "MB", "GB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)}${u[i]}`;
}
const secsSince = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 1000 : null);
function curStageSecs(push) {
  const e = push.stages?.[push.stages.length - 1];
  return secsSince(e ? e.at : push.updated_at);
}
function pushTotalSecs(h) {
  const end = h.done_at ? new Date(h.done_at) : new Date(h.updated_at);
  return (end - new Date(h.started_at)) / 1000;
}
function uploadDur(h) {
  const i = (h.stages || []).findIndex((e) => e.stage === "upload");
  if (i < 0) return null;
  const n = h.stages[i + 1];
  const end = n ? new Date(n.at) : (h.done_at ? new Date(h.done_at) : null);
  return end ? (end - new Date(h.stages[i].at)) / 1000 : null;
}
// altool/fastlane doesn't print live upload progress, so unless the script reported real bytes/percent the meter
// is elapsed vs the median of recent uploads. Returns {pct, label, src} or null when not uploading.
function uploadMeter(push, medianSec) {
  if (!push || push.stage !== "upload") return null;
  const elapsed = curStageSecs(push);
  const up = push.upload;
  if (up && typeof up.percent === "number") return { pct: Math.min(100, up.percent), label: `${Math.round(up.percent)}%`, src: up.source || "altool" };
  if (up && up.bytes && up.total) return { pct: Math.min(100, (up.bytes / up.total) * 100), label: `${fmtBytes(up.bytes)} / ${fmtBytes(up.total)}`, src: "bytes" };
  if (medianSec) return { pct: Math.min(95, (elapsed / medianSec) * 100), label: `${fmtDur(elapsed)} / ~${fmtDur(medianSec)}`, src: "elapsed vs median" };
  return { pct: null, label: fmtDur(elapsed), src: "elapsed" };
}
function tfStageShort(push) {
  const base = TF_STAGE[push.stage] || push.stage;
  if (push.stage === "upload") { const m = uploadMeter(push, state.testflight?.median_upload_sec); return `Uploading · ${m ? m.label : fmtDur(curStageSecs(push))}`; }
  if (push.stage === "processing") return "Processing at Apple";
  if (["bump", "waiting-for-build-lane", "archive", "export"].includes(push.stage)) return `${base} · ${fmtDur(curStageSecs(push))}`;
  return base;
}
function renderStages(push) {
  return (push.stages || []).map((e, i) => {
    const next = push.stages[i + 1];
    const end = next ? new Date(next.at).getTime() : (push.done_at ? new Date(push.done_at).getTime() : Date.now());
    const secs = Math.max(0, (end - new Date(e.at).getTime()) / 1000);
    const isCur = i === push.stages.length - 1 && !push.done_at;
    return `<span class="tf-stage ${isCur ? "cur" : "done"} ${e.stage === "failed" ? "fail" : ""}">${esc(TF_STAGE[e.stage] || e.stage)} <small>${fmtDur(secs)}</small></span>`;
  }).join('<span class="tf-arrow">→</span>');
}

async function loadTestflight() {
  if (!state.project?.repo_path) { $("#testflight").hidden = true; return; }
  state.testflight = await api("GET", `/api/testflight/push?project=${encodeURIComponent(state.project.key)}`).catch(() => state.testflight);
  renderTestflight();
}
function renderTestflight() {
  const el = $("#testflight");
  const tf = state.testflight;
  const cur = tf?.current;
  el.hidden = !cur && !(tf?.history?.length);
  if (el.hidden) return;
  const collapsed = store.get("lanes-testflight-collapsed") === "1";
  const active = cur && !cur.done_at;
  const stageLabel = cur ? (TF_STAGE[cur.stage] || cur.stage) : "";
  const stateClass = !cur ? "" : cur.stage === "failed" ? "warn" : cur.stage === "ready" ? "ok" : active ? "agent" : "";
  const meter = cur ? uploadMeter(cur, tf.median_upload_sec) : null;
  const locks = [
    tf.push_lock ? `<span class="bl-lock">push lock: pid ${esc(tf.push_lock.pid)}</span>` : "",
    tf.build_lock ? `<span class="bl-lock" title="${esc(tf.build_lock.what || "")}">build lock: ${esc(tf.build_lock.owner)}</span>` : "",
  ].filter(Boolean).join("");
  el.innerHTML = `<details ${collapsed ? "" : "open"}>
    <summary><span class="wtitle">TestFlight push</span>
      ${cur ? `<span class="tf-build">${esc(cur.build)}</span><span class="state ${stateClass}">${esc(stageLabel)}${active && cur.stage !== "processing" ? ` · ${fmtDur(curStageSecs(cur))}` : ""}</span>` : `<span class="wcount">no push yet</span>`}
      ${locks}</summary>
    ${cur ? `<div class="tf-body">
      <div class="tf-meta">${cur.started_by ? `<span>by ${esc(cur.started_by)}</span>` : ""}<span>started ${ago(cur.started_at)}</span>${cur.processing_state ? `<span class="chip">${esc(cur.processing_state)}</span>` : ""}${cur.error ? `<span class="badge warn">${esc(cur.error)}</span>` : cur.detail ? `<span class="tf-detail">${esc(cur.detail)}</span>` : ""}</div>
      ${meter ? `${meter.pct != null ? `<div class="tf-bar"><div class="tf-bar-fill" style="width:${meter.pct.toFixed(0)}%"></div></div>` : ""}<div class="tf-meter-label">Upload ${esc(meter.label)} <span class="tf-src">(${esc(meter.src)})</span></div>` : ""}
      <div class="tf-stages">${renderStages(cur)}</div>
    </div>` : ""}
    ${tf.history?.length ? `<div class="tf-history"><div class="tf-hhead">Recent pushes</div>${tf.history.slice(0, 3).map((h) => `<div class="tf-hrow"><span class="tf-build">${esc(h.build)}</span><span class="state ${h.ok ? "ok" : "warn"}">${esc(h.ok ? "ready" : TF_STAGE[h.stage] || h.stage)}</span><span class="tf-hdur">${fmtDur(pushTotalSecs(h))}${uploadDur(h) != null ? ` · upload ${fmtDur(uploadDur(h))}` : ""}</span><span class="mtext">${ago(h.started_at)}</span></div>`).join("")}</div>` : ""}
  </details>`;
  el.querySelector("details").addEventListener("toggle", (e) => store.set("lanes-testflight-collapsed", e.target.open ? null : "1"));
}
setInterval(() => { if (!document.hidden && state.project) loadTestflight(); }, 10000);

async function loadBoard() {
  if (!state.project) { renderBoard(); return; }
  loadWaiting();
  loadBuildLanes();
  loadTestflight();
  [state.cards, state.archived] = await Promise.all([
    api("GET", `/api/cards?project=${encodeURIComponent(state.project.key)}`),
    api("GET", `/api/cards?archived&project=${encodeURIComponent(state.project.key)}`).catch(() => state.archived || []),
  ]);
  const saved = store.get(`lanes-lane:${state.project.key}`);
  if (!state.lane || !state.project.lanes.includes(state.lane)) {
    state.lane = state.project.lanes.includes(saved) ? saved : firstBusyLane();
  }
  renderBoard();
}
function firstBusyLane() {
  const lanes = state.project.lanes;
  return lanes.find((l) => state.cards.some((c) => c.lane === l && c.open_questions)) || lanes.find((l) => state.cards.some((c) => c.lane === l)) || lanes[0];
}

function renderProjectPicker() {
  const sel = $("#project");
  sel.innerHTML = state.projects.map((p) => `<option value="${esc(p.key)}" ${p.key === state.project?.key ? "selected" : ""}>${esc(p.name)}</option>`).join("");
  sel.hidden = !state.projects.length;
}

function renderProjectLinks() {
  const el = $("#projlinks");
  const links = state.project?.meta?.links || [];
  const sessions = Object.entries(state.project?.meta?.sessions || {});
  el.hidden = !links.length && !sessions.length;
  el.innerHTML = `<details><summary>Project links${links.length ? ` (${links.length})` : ""}</summary><div class="pl">
    ${links.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join("")}
    ${sessions.map(([role, id]) => `<a href="${/^local_/.test(id) ? `claude://code/continue?session=${encodeURIComponent(id)}` : "#"}" title="${esc(id)}">${esc(role)} session</a>`).join("")}
  </div></details>`;
}

function setLane(lane, scroll = true) {
  state.lane = lane;
  store.set(`lanes-lane:${state.project.key}`, lane);
  renderBoard();
  if (scroll) $(`#lanepicker button[data-lane="${CSS.escape(lane)}"]`)?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
}

// Which build lane a card holds right now (from the Build lanes strip), e.g. "lane-2".
function laneOfCard(id) {
  return state.buildLanes?.lanes?.find((l) => l.card?.id === id)?.lane || null;
}

// One chip that says where a card stands, lane-relevant: what Hari needs to do, or what the agent is doing.
function stateChip(c) {
  const qs = (c.open_questions || 0) - (c.open_mockups || 0);
  const busy = c.agent_state === "running" || c.agent_state === "queued";
  const lane = c.lane.toLowerCase();
  const s = c.status || "";
  if (c.archived_at) return ["Archived", "muted"];
  if (c.open_mockups) return ["Mockup to approve", "you"];
  if (qs > 0) return [`Question · ${qs}`, "you"];
  if (/^Blocked:/i.test(s)) return ["Blocked", "warn"];
  // A burst of feedback settles before anything builds. Each card is triaged right away (decentralized); one
  // consolidation run (the fan-in) sorts the whole burst once it settles. Surface the card's own triage state
  // during the window — a bare "Settling" used to hide it. burst_triage is set only once triage produced something.
  if (lane === "backlog" && c.burst_state === "consolidating") return ["Consolidating", "agent"];
  if (lane === "backlog" && c.burst_state === "open") {
    if (c.burst_triage === "triaging") return ["Triaging", "agent"];
    if (c.burst_triage === "held") return ["Held · your call", "you"];
    if (c.burst_triage === "triaged") return ["Triaged · waiting for fan-in", "muted"];
    const t = new Date(c.burst_settles_at);
    return [`Settling · until ${t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`, "muted"];
  }
  if (lane === "review" && !c.approved_at && !busy) return c.needs_hari === "no" ? ["Auto-approving", "agent"] : ["Waiting on you", "you"];
  if (lane === "approved" || lane === "shipping") return /^On main \(/i.test(s) ? ["On main · next TestFlight", "ok"] : /^Ready to land/i.test(s) ? ["Ready to land", "agent"] : ["Approved · landing", "agent"];
  if (lane === "in build") {
    const tf = state.testflight?.current;
    if (tf && !tf.done_at) return [tfStageShort(tf), tf.stage === "failed" ? "warn" : "agent"];
    if (tf && tf.stage === "failed") return ["Push failed", "warn"];
    return ["Uploading to TestFlight", "agent"];
  }
  if (lane === "shipped" && c.feedback_resolved) return [`Resolved in TestFlight ${c.feedback_resolved}`, "ok"];
  if (lane === "shipped") return /^Closed:/i.test(s) ? ["Closed", "muted"] : /^In TestFlight/i.test(s) ? ["In TestFlight", "ok"] : null;
  if (c.agent_state === "queued") return ["Queued", "agent"];
  if (c.agent_state === "running") {
    const bl = laneOfCard(c.id);
    if (lane === "building" || bl) return [`Building${bl ? ` · ${bl}` : ""}`, "agent"];
    return [lane === "backlog" ? "Triaging" : "Agent running", "agent"];
  }
  if (/waiting for.*lane/i.test(s) && ["ready", "building", "approved"].includes(lane)) return ["Waiting for lane", "muted"];
  const held = c.waiting?.find((r) => /^held: /.test(r));
  if (lane === "backlog" && held) return ["Held · your call", "you"];
  if (lane === "backlog" && c.waiting?.some((r) => /^triaged/.test(r))) return ["Triaged · your move", "you"];
  return null;
}

// Grouped cards: one owner session handles them all (no per-card agent).
function groupChip(c) {
  return c.group_key ? `<span class="grp" title="Group ${esc(c.group_title || c.group_key)}: its owner session handles this card">⧉ ${esc(c.group_key)}</span>` : "";
}

// "Needs Hari?" = no: the agent moves it to Ready and approves it itself. Shown until it's approved.
const AUTO_LANES = ["backlog", "ready", "building", "review"];
function autoChip(c) {
  if (c.needs_hari !== "no" || c.archived_at || !AUTO_LANES.includes(c.lane.toLowerCase())) return "";
  return `<span class="grp auto" title="Doesn't need Hari${c.needs_hari_reason ? `: ${esc(c.needs_hari_reason)}` : ""}">Auto-ship</span>`;
}

// Card page: why it ships without Hari, and his "Hold for me" (sets needs_hari yes; an agent can't undo it).
function needsHariSection(c) {
  if (c.archived_at || !AUTO_LANES.includes(c.lane.toLowerCase())) return "";
  if (c.needs_hari === "no") return `<section class="block"><h3>Auto-ship</h3>
    <div class="status-note">Doesn't need you: the agent builds it and approves it itself.${c.needs_hari_reason ? ` ${esc(c.needs_hari_reason)}` : ""}</div>
    <div class="move" style="margin-top:8px"><button class="btn" data-hold>Hold for me</button></div></section>`;
  if (c.needs_hari === "yes" && c.needs_hari_by === "human")
    return `<div class="d-sub" style="margin-top:8px"><span class="pending">Held for you${c.needs_hari_reason ? `: ${esc(c.needs_hari_reason)}` : ""}. It waits for your Approve.</span></div>`;
  return "";
}

function cardHTML(c) {
  const chip = stateChip(c);
  return `<div class="card" data-id="${c.id}" draggable="true">
    <a class="card-link" href="#/${encodeURIComponent(state.project.key)}/${c.id}">
      <div class="t">${esc(c.title)}</div>
      ${c.status ? `<div class="status">${esc(c.status)}</div>` : ""}
      <div class="meta">${chip ? `<span class="state ${chip[1]}">${esc(chip[0])}</span>` : ""}${groupChip(c)}${autoChip(c)}<span class="mtext">#${c.id} · ${ago(c.updated_at)}</span></div>
    </a>
    <button class="card-menu" data-card-menu="${c.id}" aria-label="Card actions" title="Card actions">⋯</button>
    ${state.menuFor === c.id ? `<div class="card-actions"><button class="btn small" data-archive="${c.id}">Archive…</button><button class="btn small" data-menu-close>Cancel</button></div>` : ""}
  </div>`;
}

function archivedHTML(c) {
  return `<div class="card archived">
    <a class="card-link" href="#/${encodeURIComponent(state.project.key)}/${c.id}">
      <div class="t">${esc(c.title)}</div>
      ${c.status ? `<div class="status">${esc(c.status)}</div>` : ""}
      <div class="meta"><span class="state muted">was in ${esc(c.lane)}</span><span class="mtext">#${c.id} · ${ago(c.archived_at)}</span></div>
    </a>
    <div class="card-actions"><button class="btn small" data-unarchive="${c.id}">Unarchive → Backlog</button></div>
  </div>`;
}

async function archiveFlow(id) {
  const card = state.cards.find((c) => c.id === id) || state.card;
  const reason = prompt(`Archive #${id}${card ? ` "${card.title}"` : ""}?\nIt leaves the board and its agent stops. Reason (optional):`, "");
  if (reason === null) return false;
  await api("POST", `/api/cards/${id}/archive`, { reason: reason.trim() });
  toast("Archived");
  return true;
}

function renderBoard() {
  const board = $("#board");
  const picker = $("#lanepicker");
  if (!state.project) {
    picker.innerHTML = "";
    board.innerHTML = `<div class="welcome"><h2>No projects yet</h2>
      <p>Create a card from a Claude session and its project appears here:</p>
      <p><code>lanes card create --project ffft --title "First card"</code></p></div>`;
    return;
  }
  const lanes = state.project.lanes;
  const by = Object.fromEntries(lanes.map((l) => [l, []]));
  for (const c of state.cards) (by[c.lane] ||= []).push(c);
  const nArch = state.archived?.length || 0;
  const archBtn = nArch || state.showArchived ? `<button class="archived-link" data-show-archived aria-current="${!!state.showArchived}">Archived (${nArch})</button>` : "";
  if (state.showArchived) {
    picker.classList.add("archiving");
    picker.innerHTML = `<button data-lane="${esc(state.lane || lanes[0])}">‹ Board</button>${archBtn}`;
    board.innerHTML = `<section class="lane-col current archived-view"><h2><span>Archived</span><span>${nArch}</span></h2>
      <div class="cards">${(state.archived || []).map(archivedHTML).join("") || `<div class="empty">Nothing archived</div>`}</div></section>`;
    return;
  }
  picker.classList.remove("archiving");
  picker.innerHTML = lanes
    .map((l) => {
      const q = by[l].some((c) => c.open_questions);
      return `<button data-lane="${esc(l)}" aria-current="${l === state.lane}">${esc(l)}<span class="n">${by[l].length}</span>${q ? '<span class="qdot" title="Open questions"></span>' : ""}</button>`;
    })
    .join("") + archBtn;
  board.innerHTML = lanes
    .map((l) => `<section class="lane-col ${l === state.lane ? "current" : ""}" data-lane="${esc(l)}">
      <h2><span>${esc(l)}</span><span>${by[l].length}</span></h2>
      ${/^backlog$/i.test(l) ? burstBarsHTML(by[l]) : ""}
      <div class="cards" data-lane="${esc(l)}">${by[l].map(cardHTML).join("") || `<div class="empty">Nothing in ${esc(l)}</div>`}</div>
    </section>`)
    .join("");
}

// Open bursts in Backlog: each waits out its settle window before the fan-in; "Done sending" settles it now.
function burstBarsHTML(cards) {
  const open = new Map();
  for (const c of cards) if (c.burst_id && c.burst_state === "open") (open.get(c.burst_id) || open.set(c.burst_id, []).get(c.burst_id)).push(c);
  return [...open].map(([id, cs]) => {
    const t = new Date(cs[0].burst_settles_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return `<div class="burstbar"><span class="bt">Burst ${id} · ${cs.length} card${cs.length > 1 ? "s" : ""} · fan-in at ${esc(t)}</span>
      <button class="btn small" data-settle-burst="${id}">Done sending</button></div>`;
  }).join("");
}

// lane picker + swipe between lanes on phones
$("#lanepicker").addEventListener("click", (e) => {
  if (e.target.closest("[data-show-archived]")) { state.showArchived = !state.showArchived; return renderBoard(); }
  const b = e.target.closest("button[data-lane]");
  if (b) { state.showArchived = false; setLane(b.dataset.lane); }
});

// Card ⋯ menu (Archive), and Unarchive in the archived view.
$("#board").addEventListener("click", async (e) => {
  const t = e.target;
  const m = t.closest("[data-card-menu]");
  if (m) { e.preventDefault(); const id = Number(m.dataset.cardMenu); state.menuFor = state.menuFor === id ? null : id; return renderBoard(); }
  if (t.closest("[data-menu-close]")) { e.preventDefault(); state.menuFor = null; return renderBoard(); }
  const a = t.closest("[data-archive]");
  if (a) { e.preventDefault(); state.menuFor = null; if (await archiveFlow(Number(a.dataset.archive))) await loadBoard(); else renderBoard(); return; }
  const sb = t.closest("[data-settle-burst]");
  if (sb) {
    e.preventDefault(); sb.disabled = true;
    const b = await api("POST", `/api/bursts/${sb.dataset.settleBurst}/settle`, {}).catch(() => null);
    if (b) toast(b.state === "open" ? `Settled; fan-in starts when triage ends${b.blocker ? ` (${b.blocker})` : ""}` : "Settled; consolidating now");
    return loadBoard();
  }
  const u = t.closest("[data-unarchive]");
  if (u) { e.preventDefault(); await api("POST", `/api/cards/${u.dataset.unarchive}/unarchive`, {}); toast("Back in Backlog"); return loadBoard(); }
});
{
  let x0 = 0, y0 = 0, t0 = 0;
  const board = $("#board");
  board.addEventListener("touchstart", (e) => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); }, { passive: true });
  board.addEventListener("touchend", (e) => {
    if (!state.project || matchMedia("(min-width: 900px)").matches) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - x0, dy = t.clientY - y0;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5 || Date.now() - t0 > 800) return;
    const lanes = state.project.lanes;
    const i = lanes.indexOf(state.lane) + (dx < 0 ? 1 : -1);
    if (i >= 0 && i < lanes.length) setLane(lanes[i]);
  }, { passive: true });
}

// desktop drag and drop between columns
{
  const board = $("#board");
  let dragId = null;
  board.addEventListener("dragstart", (e) => {
    const c = e.target.closest(".card");
    if (!c) return;
    dragId = Number(c.dataset.id);
    c.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(dragId));
  });
  board.addEventListener("dragend", (e) => { e.target.closest?.(".card")?.classList.remove("dragging"); document.querySelectorAll(".cards.drop").forEach((x) => x.classList.remove("drop")); });
  board.addEventListener("dragover", (e) => {
    const z = e.target.closest(".cards");
    if (!z || dragId == null) return;
    e.preventDefault();
    document.querySelectorAll(".cards.drop").forEach((x) => x !== z && x.classList.remove("drop"));
    z.classList.add("drop");
  });
  board.addEventListener("drop", async (e) => {
    const z = e.target.closest(".cards");
    if (!z || dragId == null) return;
    e.preventDefault();
    z.classList.remove("drop");
    const id = dragId; dragId = null;
    const card = state.cards.find((c) => c.id === id);
    if (card && card.lane !== z.dataset.lane) await moveCard(id, z.dataset.lane);
  });
}

$("#project").addEventListener("change", (e) => { state.lane = null; go(e.target.value); });

// ---------- card detail ----------
async function loadCard() {
  try {
    state.card = await api("GET", `/api/cards/${state.cardId}?html`);
  } catch { state.card = null; return go(state.project?.key); }
  renderDetail();
  openSheet();
}

// The top-of-card panel for a card that's waiting on Hari: why, what to look at, latest update, his buttons.
function yourMove(c) {
  if (!c.waiting?.length) return "";
  const lane = c.lane.toLowerCase();
  const review = lane === "review";
  const keyword = review ? "evidence" : lane;
  const relevant = [...c.links].reverse().filter((l) => l.label.toLowerCase().includes(keyword) || (review && l.label.toLowerCase().includes("review")));
  // In Review, only screenshots from this build: the bug report's own screenshot isn't evidence.
  const since = review && c.evidence_since ? c.evidence_since : "";
  const images = c.attachments.filter((a) => a.mime.startsWith("image/") && a.created_at >= since).slice(-4);
  // Evidence videos (motion/interaction fixes) from this build: played inline.
  const videos = c.attachments.filter((a) => a.mime.startsWith("video/") && a.created_at >= since).slice(-2);
  // Mockups, reports and other files Claude attached (newest first): the thing to review.
  const docs = c.attachments.filter((a) => !a.mime.startsWith("image/") && !a.mime.startsWith("video/")).reverse();
  const latest = c.events.find((e) => e.actor !== "human" && (e.kind === "commented" || (e.kind === "updated" && e.payload.status)));
  const latestText = latest ? (latest.kind === "commented" ? latest.payload.text : latest.payload.status) : c.status;
  const latestHTML = (latest ? (latest.kind === "commented" ? latest.payload.text_html : latest.payload.status_html) : c.status_html) || esc(latestText || "");
  const mockups = c.questions.filter((q) => !q.answer && q.kind === "mockup");
  const others = c.questions.filter((q) => !q.answer && q.kind !== "mockup");
  return `<section class="yourmove">
    <div class="ym-head">Your move <span class="ym-why">${c.waiting.map(esc).join(" · ")}</span></div>
    ${relevant.length ? `<div class="ym-links">${relevant.map((l, k) => `<a class="btn ${k === 0 ? "primary" : ""}" href="${esc(l.url)}" target="_blank" rel="noopener">Open ${esc(l.label)} ↗</a>`).join("")}</div>` : ""}
    ${docs.length ? `<div class="ym-links">${docs.map((a, k) => `<a class="btn ${k === 0 && !relevant.length ? "primary" : ""}" href="${fileURL(a)}" target="_blank" rel="noopener">${/html/.test(a.mime) ? "Open mockup" : "Open"} · ${esc(a.filename)} ↗</a>`).join("")}</div>` : ""}
    ${images.length ? `<div class="ym-shots">${images.map((a) => `<a href="${fileURL(a)}" target="_blank" rel="noopener"><img src="${fileURL(a)}" alt="${esc(a.filename)}" loading="lazy"></a>`).join("")}</div>` : ""}
    ${videos.length ? `<div class="ym-videos">${videos.map((a) => `<video class="att-video" src="${fileURL(a)}" controls playsinline preload="metadata"></video>`).join("")}</div>` : ""}
    ${latestText ? `<div class="ym-latest"><span class="ym-label">Latest${latest ? ` · ${ago(latest.created_at)}` : ""}</span><div class="md">${latestHTML}</div></div>` : ""}
    ${mockups.map((q) => `<div class="ym-note">${esc(q.text)}</div><div class="ym-actions">
        ${mockupVariants(q).length
          ? mockupVariants(q).map((v) => `<button class="btn primary" data-mockup-approve="${q.id}" data-variant="${esc(v)}">Approve ${esc(v)}</button>`).join("")
          : `<button class="btn primary" data-mockup-approve="${q.id}">Approve mockup</button>`}
        <button class="btn" data-mockup-approve-comments="${q.id}">Approve with comments…</button>
        <button class="btn" data-mockup-rework="${q.id}">Rework…</button></div>`).join("")}
    ${others.length ? `<div class="ym-note">Answer the open questions below. Unanswered ones take their default after ${c.question_default_hours ?? 12} h.</div>` : ""}
    <div class="ym-actions">
      ${review && !c.approved_at ? `<button class="btn primary" data-approve>Approve</button><button class="btn" data-rework>Rework…</button>` : ""}
      ${lane === "backlog" && c.lanes.includes("Ready") ? `<button class="btn primary" data-move="Ready">Move to Ready → build it</button>` : ""}
    </div>
  </section>`;
}

/** The variants a mockup question offers ("Approve variant B" choices), or [] for a single mockup. */
const mockupVariants = (q) => (q.choices || []).filter((c) => /^approve variant /i.test(c)).map((c) => c.replace(/^approve variant /i, ""));

function agentSection(c) {
  const a = c.agent;
  if (!a) return "";
  const live = a.state === "running" || a.state === "queued";
  const when = a.ended_at ? `finished ${ago(a.ended_at)}` : a.started_at ? `started ${ago(a.started_at)}` : `queued ${ago(a.created_at)}`;
  return `<section class="block"><h3>Agent</h3><div class="agentbox">
    <div class="d-sub"><span class="chip agent ${esc(a.state)}">${esc(a.state.replace("_", " "))}</span><span>${when}</span>
      <span class="spacer"></span>
      ${live ? `<button class="btn small" data-agent-stop>Stop</button>` : c.group_key ? "" : `<button class="btn small" data-agent-start>Run again</button>`}
      <button class="btn small" data-agent-log>${state.showLog ? "Hide transcript" : "Transcript"}</button></div>
    ${a.state === "queued" && c.agent_problem ? `<div class="pending" style="margin-top:8px">${esc(c.agent_problem)}</div>` : ""}
    ${a.summary && !live ? `<div class="agent-summary md">${a.summary_html || esc(a.summary)}</div>` : ""}
    ${state.showLog ? `<pre class="agentlog" id="agentlog">Loading…</pre>` : ""}
  </div></section>`;
}

async function loadAgentLog() {
  const el = $("#agentlog");
  if (!el || !state.card) return;
  const r = await api("GET", `/api/cards/${state.card.id}/agent/log?max=200`).catch(() => null);
  if (!r) return;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.textContent = r.lines.length ? r.lines.join("\n") : "(nothing yet)";
  if (atBottom || !el.dataset.loaded) el.scrollTop = el.scrollHeight;
  el.dataset.loaded = "1";
}
setInterval(() => { if (state.showLog && !document.hidden) loadAgentLog(); }, 5000);

function sessionLaneOf(p) {
  const want = (p?.session_lane || "Ready").toLowerCase();
  return p?.lanes.find((l) => l.toLowerCase() === want) || p?.lanes[1];
}

function sessionControls(sid, c) {
  // A grouped card's session is the group owner's: "Open session" opens that one.
  if (c?.group_key) {
    const note = `<span class="pending">Group <b>${esc(c.group_title || c.group_key)}</b> (${esc(c.group_key)}): its owner session handles this card.</span>`;
    if (!c.group_session) return `<div class="d-sub" style="margin-top:8px">${note} <span class="pending">No owner session set (lanes group set-session ${esc(c.group_key)} local_…).</span></div>`;
    sid = c.group_session;
    return sessionControlsFor(sid, note);
  }
  if (!sid) {
    if (!c || c.lane === c.lanes[c.lanes.length - 1]) return "";
    const pending = c.session_requested_at
      ? `<span class="pending">Session requested ${ago(c.session_requested_at)}; waiting for the dispatcher to start it.</span>`
      : "";
    return `<div class="d-sub" style="margin-top:8px">${pending}
      <button class="btn small ${pending ? "" : "primary"}" data-request-session>${pending ? "Request again" : "Start session"}</button></div>`;
  }
  return sessionControlsFor(sid, "");
}

function sessionControlsFor(sid, note) {
  const ids = String(sid).split(/[\s,]+/).filter(Boolean);
  const local = ids.find((x) => /^local_[A-Za-z0-9-]{1,64}$/.test(x));
  const cli = ids.find((x) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x));
  const open = local
    ? `<a class="btn small primary" href="claude://code/continue?session=${encodeURIComponent(local)}">Open session</a>`
    : cli
      ? `<a class="btn small primary" href="claude://resume?session=${encodeURIComponent(cli)}" title="Imports this terminal session into the Claude app">Open in Claude</a>`
      : `<a class="btn small" href="claude://code/needs-input">Open Claude</a>`;
  return `<div class="d-sub" style="margin-top:8px">${note}${open}
    <button class="btn small" data-copy="${esc(ids.join(" "))}">Copy id</button>
    <span class="session">${ids.map(esc).join("<br>")}</span></div>`;
}

const KIND_TEXT = {
  created: (p) => `created in ${esc(p.lane)}`,
  lane_moved: (p) => `moved ${esc(p.from)} → <b>${esc(p.to)}</b>`,
  answered: (p) => `answered “${esc(p.question)}”: <span class="txt">${esc(p.answer)}</span>`,
  approved: (p) => p.auto ? `<b>auto-approved</b> it (doesn't need Hari${p.reason ? `: ${esc(p.reason)}` : ""})` : `<b>approved</b> the evidence`,
  archived: (p) => `<b>archived</b> the card${p.reason ? `: ${esc(p.reason)}` : ""}`,
  unarchived: (p) => `<b>unarchived</b> it to ${esc(p.to)}`,
  merged: (p) => p.into ? `merged into <a href="#/${encodeURIComponent(state.project?.key || "")}/${p.into}">#${p.into}</a> as a duplicate` : `merged in #${p.from} (“${esc(p.title)}”)${p.attachments?.length ? ` with ${p.attachments.length} file${p.attachments.length > 1 ? "s" : ""}` : ""}`,
  burst_settled: (p) => `marked burst ${esc(p.burst)} done sending`,
  burst_closed: (p) => `burst ${esc(p.burst)} settled; consolidating ${(p.cards || []).map((c) => "#" + c).join(" ")}`,
  burst_done: (p) => `burst ${esc(p.burst)} consolidated${p.summary ? `: <span class="txt">${esc(p.summary)}</span>` : ""}`,
  feedback_resolved: (p) => `resolved this TestFlight feedback in build <b>${esc(p.build)}</b>`,
  in_build: (p) => `put it in TestFlight build <b>${esc(p.build)}</b> (uploading)`,
  shipped: (p) => `included it in TestFlight build <b>${esc(p.build)}</b>`,
  rework: (p) => `asked for <b>rework</b>:<span class="txt">${esc(p.text)}</span>`,
  migrated: (p) => `moved to the five-lane board: ${esc(p.from)} → <b>${esc(p.to)}</b>`,
  asked: (p) => p.text_html ? `asked:<div class="txt md">${p.text_html}</div>` : `asked: <span class="txt">${esc(p.text)}</span>`,
  commented: (p) => p.text_html ? `<div class="txt md">${p.text_html}</div>` : `<span class="txt">${esc(p.text)}</span>`,
  backlog_added: (p) => `added to Backlog${p.source ? ` via ${esc(p.source)}` : ""}${p.attachments?.length ? ` with ${p.attachments.length} file${p.attachments.length > 1 ? "s" : ""}` : ""}`,
  needs_session: (p) => `requested a Claude session for this card${p.reason === "requested" ? "" : ` (entered ${esc(p.lane)})`}`,
  agent_queued: (p) => p.what ? `queued the agent: ${esc(p.what)}` : `queued the agent${p.reason === "manual" ? " (run by hand)" : ""}`,
  agent_started: (p) => `agent started (session <span class="session">${esc(p.session)}</span>)`,
  agent_finished: (p) => `agent ${esc(p.state)}${p.summary_html ? `:<div class="txt md">${p.summary_html}</div>` : p.summary ? `: <span class="txt">${esc(p.summary)}</span>` : ""}`,
  claimed: (p) => `session <span class="session">${esc(p.session_id)}</span> took this card`,
  attached: (p) => `attached ${(p.files || []).map(esc).join(", ")}`,
  linked: (p) => `linked <a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.label)}</a>`,
  updated: (p) => `updated ${Object.entries(p).map(([k, v]) => k === "status_html" ? "" : k === "status" ? (p.status_html ? `status:<div class="txt md">${p.status_html}</div>` : `status: <span class="txt">${esc(v)}</span>`) : esc(k)).filter(Boolean).join(", ")}`,
};

function renderDetail() {
  const c = state.card;
  if (!c) return;
  // keep anything typed in a textarea across live re-renders
  const drafts = {};
  document.querySelectorAll("#detail textarea[name]").forEach((t) => (drafts[t.name] = t.value));
  const focused = document.activeElement?.name;

  const open = c.questions.filter((q) => !q.answer && q.kind !== "mockup");
  const answered = c.questions.filter((q) => q.answer);
  // Hari can still move a Backlog card to Ready himself (the orchestrator usually does); his other gates are buttons.
  const next = c.lane === "Backlog" && c.lanes.includes("Ready") ? "Ready" : null;
  const qHTML = (q) => `<div class="q ${q.answer ? "" : "open"}">
      <div class="qt">${esc(q.text)}</div>
      <div class="who">Q${q.id} · ${esc(q.asked_by)} · ${ago(q.created_at)}${q.kind === "mockup" ? " · mockup" : ""}${!q.answer && q.default_answer ? ` · default: ${esc(q.default_answer)} (applied after ${c.question_default_hours ?? 12} h)` : ""}${q.answer && q.answered_by === "system" ? " · default applied by Lanes" : ""}</div>
      ${q.answer
        ? `<div class="ans">${esc(q.answer)}</div><div class="who">answered ${ago(q.answered_at)}</div>`
        : `${q.choices ? `<div class="choices">${q.choices.map((ch) => `<button type="button" class="btn" data-choice="${q.id}" data-value="${esc(ch)}">${esc(ch)}</button>`).join("")}</div>` : ""}
           <textarea name="answer-${q.id}" data-qid="${q.id}" rows="2" placeholder="${q.choices ? "Pick one, or write an answer…" : "Your answer…"}"></textarea>`}
    </div>`;
  // All open questions share one form and one Send; skipped ones stay open.
  const openHTML = open.length ? `<form class="answers" data-answers-form>${open.map(qHTML).join("")}
      <div class="answers-send"><span class="who">${open.length > 1 ? "Answer any of them; blanks stay open." : ""}</span>
      <button class="btn primary" type="submit">Send ${open.length > 1 ? "answers" : "answer"}</button></div></form>` : "";

  $("#detail").innerHTML = `
    <div class="d-head"><button class="back" data-close>‹ ${esc(c.project)}</button><span class="spacer"></span>
      ${next ? `<button class="btn small primary" data-move="${esc(next)}">Move to ${esc(next)} →</button>` : ""}</div>
    <h1 id="d-title">${esc(c.title)}</h1>
    <div class="d-sub"><span class="chip">${esc(c.lane)}</span>${c.feedback_resolved ? `<span class="chip ok" title="TestFlight feedback fixed in this uploaded build">Resolved in TestFlight ${esc(c.feedback_resolved)}</span>` : ""}${groupChip(c)}${autoChip(c)}<span>#${c.id}</span><span>updated ${ago(c.updated_at)}</span>${c.attachments.length ? `<span>· ${c.attachments.length} file${c.attachments.length > 1 ? "s" : ""}</span>` : ""}
      ${c.source && c.source !== "import" ? `<span>· via ${esc(c.source)}${c.source_from ? ` from ${esc(c.source_from)}` : ""}</span>` : ""}
      ${c.branch ? `<span class="session">${esc(c.branch)}</span>` : ""}</div>
    ${c.archived_at ? `<section class="yourmove archived-note"><div class="ym-head">Archived <span class="ym-why">${ago(c.archived_at)}</span></div>
      <div class="ym-actions"><button class="btn primary" data-unarchive-card>Unarchive → Backlog</button></div></section>` : ""}
    ${sessionControls(c.session_id, c)}
    ${c.archived_at ? "" : yourMove(c)}
    ${needsHariSection(c)}
    ${agentSection(c)}
    ${c.status ? `<section class="block"><h3>Status</h3><div class="status-note">${esc(c.status)}</div></section>` : ""}
    ${open.length ? `<section class="block"><h3>Open questions (${open.length})</h3>${openHTML}</section>` : ""}
    ${c.links.length ? `<section class="block"><h3>Links</h3><div class="links">
      ${[...c.links].reverse().map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener"><span>${esc(l.label)}</span><small>${esc(l.url.replace(/^https?:\/\//, ""))}</small></a>`).join("")}
    </div></section>` : ""}
    ${c.archived_at ? "" : `<section class="block"><h3>Move to</h3><div class="move">
      ${c.lanes.map((l) => `<button class="btn" data-move="${esc(l)}" aria-pressed="${l === c.lane}">${esc(l)}</button>`).join("")}
    </div></section>
    <section class="block"><div class="move"><button class="btn" data-archive-card>Archive…</button></div></section>`}
    ${c.attachments.length ? `<section class="block"><h3>Attachments</h3><div class="atts">
      ${c.attachments.map((a) => a.mime.startsWith("image/")
        ? `<a href="${fileURL(a)}" target="_blank" rel="noopener"><img src="${fileURL(a)}" alt="${esc(a.filename)}" loading="lazy"></a>`
        : a.mime.startsWith("video/")
        ? `<video class="att-video" src="${fileURL(a)}" controls playsinline preload="metadata"></video>`
        : `<a class="file" href="${fileURL(a)}" target="_blank" rel="noopener">${esc(a.filename)}</a>`).join("")}
    </div></section>` : ""}
    ${c.spec ? `<section class="block"><h3>${c.source && c.source !== "import" ? "Note" : "Spec"}</h3><div class="spec">${c.spec_html}</div></section>` : ""}
    ${answered.length ? `<section class="block"><h3>Answered</h3>${answered.map(qHTML).join("")}</section>` : ""}
    <section class="block comment"><h3>Activity</h3>
      <form data-comment><textarea name="comment" rows="1" placeholder="Comment for Claude…"></textarea><button class="btn primary" type="submit">Post</button></form>
      <ul class="log">${c.events.map((e) => `<li><span class="who ${e.actor}">${e.actor === "human" ? "You" : e.actor === "system" ? "Lanes" : "Claude"}</span> ${(KIND_TEXT[e.kind] || (() => esc(e.kind)))(e.payload)} <span class="when">· ${ago(e.created_at)}</span></li>`).join("")}</ul>
    </section>`;

  if (state.showLog) loadAgentLog();
  for (const [k, v] of Object.entries(drafts)) { const t = $(`#detail textarea[name="${k}"]`); if (t) t.value = v; }
  if (focused) $(`#detail textarea[name="${focused}"]`)?.focus();
}

function fileURL(a) {
  const t = store.get("lanes-token");
  return `${a.url}${t ? `?token=${encodeURIComponent(t)}` : ""}`;
}

// ---------- quick capture (+ Add) ----------
const capture = { files: [] };
$("#add").addEventListener("click", (e) => { e.preventDefault(); if (state.project) go(state.project.key, "add"); else openCapture(); });

function openCapture() {
  state.card = null;
  capture.files = [];
  $("#detail").innerHTML = `
    <div class="d-head"><button class="back" data-close>‹ Cancel</button><span class="spacer"></span></div>
    <h1 id="d-title">Add a card</h1>
    <form id="capture" class="capture">
      <select name="project" aria-label="Project">${state.projects.map((p) => `<option value="${esc(p.key)}" ${p.key === state.project?.key ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select>
      <div class="seg" role="radiogroup" aria-label="Lane">
        <label><input type="radio" name="lane" value="backlog" checked><span>Backlog<small>capture for later</small></span></label>
        <label><input type="radio" name="lane" value="session"><span>${esc(sessionLaneOf(state.project) || "Ready")}<small>build it now</small></span></label>
      </div>
      <textarea name="text" rows="5" placeholder="What's the idea, bug or ask? First line becomes the title." autofocus></textarea>
      <div class="thumbs" id="thumbs"></div>
      <div class="capture-actions">
        <label class="btn"><input type="file" name="pick" accept="image/*" multiple hidden>Add photos</label>
        <span class="hint">or paste / drop images</span>
        <span class="spacer"></span>
        <button class="btn primary" type="submit">Add</button>
      </div>
    </form>`;
  if (!state.projects.length) $("#capture select").outerHTML = `<input name="project" placeholder="Project (e.g. ffft)" required>`;
  openSheet();
  setTimeout(() => $("#capture textarea")?.focus(), 50);
}

function addCaptureFiles(list) {
  for (const f of list) if (f && f.size) capture.files.push(f);
  renderThumbs();
}
function renderThumbs() {
  const el = $("#thumbs");
  if (!el) return;
  el.innerHTML = "";
  capture.files.forEach((f, i) => {
    const d = document.createElement("div");
    d.className = "thumb";
    if (f.type.startsWith("image/")) {
      const img = document.createElement("img");
      img.src = URL.createObjectURL(f);
      img.onload = () => URL.revokeObjectURL(img.src);
      d.append(img);
    } else d.textContent = f.name;
    const x = document.createElement("button");
    x.type = "button"; x.textContent = "×"; x.setAttribute("aria-label", `Remove ${f.name}`);
    x.onclick = () => { capture.files.splice(i, 1); renderThumbs(); };
    d.append(x);
    el.append(d);
  });
}

$("#sheet").addEventListener("change", (e) => {
  if (e.target.name === "pick") { addCaptureFiles(e.target.files); e.target.value = ""; }
});
document.addEventListener("paste", (e) => {
  if (!$("#capture")) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addCaptureFiles(files); }
});
$("#sheet").addEventListener("dragover", (e) => { if ($("#capture")) { e.preventDefault(); $("#capture").classList.add("drop"); } });
$("#sheet").addEventListener("dragleave", (e) => { if (e.target.id === "capture") $("#capture").classList.remove("drop"); });
$("#sheet").addEventListener("drop", (e) => {
  if (!$("#capture")) return;
  e.preventDefault();
  $("#capture").classList.remove("drop");
  addCaptureFiles(e.dataTransfer.files);
});

async function submitCapture(f) {
  const text = f.text.value.trim();
  if (!text && !capture.files.length) return toast("Write something or add a photo");
  const fd = new FormData();
  fd.set("text", text);
  fd.set("project", f.project.value);
  fd.set("source", "ui");
  if (f.lane.value === "session") {
    const proj = state.projects.find((p) => p.key === f.project.value);
    const lane = sessionLaneOf(proj);
    if (lane) fd.set("lane", lane);
  }
  for (const file of capture.files) fd.append("files", file, file.name || "photo.jpg");
  const headers = {};
  const token = store.get("lanes-token");
  if (token) headers.authorization = `Bearer ${token}`;
  const btn = f.querySelector("button[type=submit]");
  btn.disabled = true; btn.textContent = "Adding…";
  try {
    const res = await fetch("/api/backlog", { method: "POST", headers, body: fd });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
    capture.files = [];
    state.projects = await api("GET", "/api/projects");
    const proj = state.projects.find((p) => p.key === f.project.value) || state.projects[0];
    state.lane = out.lane;
    store.set(`lanes-lane:${proj.key}`, out.lane);
    toast(`Added to ${out.lane}`);
    state.project = null; // force board reload for the target project
    go(proj.key);
  } catch (err) {
    toast(err.message);
    btn.disabled = false; btn.textContent = "Add";
  }
}

function openSheet() {
  const s = $("#sheet");
  if (s.hidden) { s.hidden = false; document.body.style.overflow = "hidden"; $(".sheet-panel").scrollTop = 0; }
}
function closeSheet() {
  $("#sheet").hidden = true;
  $("#detail").innerHTML = "";
  document.body.style.overflow = "";
  state.card = null;
}

async function moveCard(id, lane) {
  await api("PATCH", `/api/cards/${id}`, { lane });
  toast(`Moved to ${lane}`);
  await refresh(id);
}

async function refresh(cardId) {
  await loadBoard();
  if (state.cardId && (!cardId || cardId === state.cardId)) {
    state.card = await api("GET", `/api/cards/${state.cardId}?html`).catch(() => null);
    renderDetail();
  }
}

$("#sheet").addEventListener("click", async (e) => {
  const t = e.target;
  if (t.closest("[data-close]")) return go(state.project?.key);
  const mv = t.closest("[data-move]");
  if (mv && mv.getAttribute("aria-pressed") !== "true") return moveCard(state.card.id, mv.dataset.move);
  const ch = t.closest("[data-choice]");
  if (ch) {
    // A choice fills that question's answer box (editable); Send submits everything.
    const box = $(`#detail textarea[data-qid="${ch.dataset.choice}"]`);
    const on = ch.getAttribute("aria-pressed") !== "true";
    ch.parentElement.querySelectorAll("[data-choice]").forEach((b) => b.setAttribute("aria-pressed", "false"));
    ch.setAttribute("aria-pressed", String(on));
    if (box) box.value = on ? ch.dataset.value : "";
    return;
  }
  if (t.closest("[data-archive-card]")) { if (await archiveFlow(state.card.id)) return go(state.project?.key); return; }
  if (t.closest("[data-unarchive-card]")) { await api("POST", `/api/cards/${state.card.id}/unarchive`, {}); toast("Back in Backlog"); return refresh(state.card.id); }
  if (t.closest("[data-hold]")) {
    await api("PATCH", `/api/cards/${state.card.id}`, { needs_hari: "yes", needs_hari_reason: "Hari: hold for me" });
    toast("Held: it waits for your Approve");
    return refresh(state.card.id);
  }
  if (t.closest("[data-approve]")) {
    await api("POST", `/api/cards/${state.card.id}/approve`, {});
    toast("Approved; moved to Approved, landing next");
    return refresh(state.card.id);
  }
  if (t.closest("[data-rework]")) {
    const note = (prompt("Rework: what should change?") || "").trim();
    if (!note) return toast("Rework needs a comment");
    await api("POST", `/api/cards/${state.card.id}/rework`, { comment: note });
    toast("Sent back to Building");
    return refresh(state.card.id);
  }
  const ma = t.closest("[data-mockup-approve]");
  if (ma) {
    const v = ma.dataset.variant;
    await api("POST", `/api/questions/${ma.dataset.mockupApprove}/answer`, { answer: v ? `Approve variant ${v}` : "Approve" });
    toast(v ? `Approved ${v}` : "Mockup approved");
    return refresh(state.card.id);
  }
  const mc = t.closest("[data-mockup-approve-comments]");
  if (mc) {
    const note = (prompt("Approve with comments: what should change while building? (e.g. which variant to build)") || "").trim();
    if (!note) return toast("Approve with comments needs a comment");
    await api("POST", `/api/questions/${mc.dataset.mockupApproveComments}/answer`, { answer: `Approve with comments: ${note}` });
    toast("Mockup approved with comments");
    return refresh(state.card.id);
  }
  const mr = t.closest("[data-mockup-rework]");
  if (mr) {
    const note = (prompt("Mockup rework: what should change?") || "").trim();
    if (!note) return toast("Rework needs a comment");
    await api("POST", `/api/questions/${mr.dataset.mockupRework}/answer`, { answer: `Rework: ${note}` });
    toast("Sent the mockup back");
    return refresh(state.card.id);
  }
  if (t.closest("[data-agent-log]")) { state.showLog = !state.showLog; return renderDetail(); }
  if (t.closest("[data-agent-start]")) { await api("POST", `/api/cards/${state.card.id}/agent`, {}); toast("Agent queued"); return refresh(state.card.id); }
  if (t.closest("[data-agent-stop]")) { await api("POST", `/api/cards/${state.card.id}/agent/stop`, {}); toast("Agent stopped"); return refresh(state.card.id); }
  if (t.closest("[data-request-session]")) {
    await api("POST", `/api/cards/${state.card.id}/request-session`, {});
    toast("Session requested");
    return refresh(state.card.id);
  }
  const cp = t.closest("[data-copy]");
  if (cp) {
    try { await navigator.clipboard.writeText(cp.dataset.copy); toast("Copied session id"); }
    catch { prompt("Session id", cp.dataset.copy); }
  }
});

$("#sheet").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.id === "capture") return submitCapture(f);
  if (f.dataset.answersForm !== undefined) {
    const answers = [...f.querySelectorAll("textarea[data-qid]")].map((t) => ({ id: Number(t.dataset.qid), answer: t.value.trim() })).filter((a) => a.answer);
    if (!answers.length) { toast("Write or pick at least one answer"); return; }
    const btn = f.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await api("POST", `/api/cards/${state.card.id}/answers`, { answers });
      f.querySelectorAll("textarea").forEach((t) => (t.value = ""));
      toast(answers.length > 1 ? `Sent ${answers.length} answers` : "Answered");
      await refresh(state.card.id);
    } finally { btn.disabled = false; }
    return;
  }
  const ta = f.querySelector("textarea");
  const text = ta.value.trim();
  if (!text) return;
  const btn = f.querySelector("button");
  btn.disabled = true;
  try {
    if (f.dataset.answerForm) await api("POST", `/api/questions/${f.dataset.answerForm}/answer`, { answer: text });
    else await api("POST", `/api/cards/${state.card.id}/comments`, { text });
    ta.value = "";
    toast(f.dataset.answerForm ? "Answered" : "Posted");
    await refresh(state.card.id);
  } finally { btn.disabled = false; }
});

// Cmd/Ctrl+Enter submits a textarea
$("#sheet").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.target.tagName === "TEXTAREA") { e.preventDefault(); e.target.form.requestSubmit(); return; }
  if (e.key === "Escape") go(state.project?.key);
});

// ---------- live updates ----------
function connect() {
  const token = store.get("lanes-token");
  const es = new EventSource(`/api/stream${token ? `?token=${encodeURIComponent(token)}` : ""}`);
  const dot = $("#conn");
  let timer;
  es.addEventListener("hello", () => { dot.classList.add("live"); dot.title = "Live"; refreshAll(); });
  es.addEventListener("change", (m) => {
    const ev = JSON.parse(m.data);
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!state.projects.some((p) => p.id === ev.project_id)) { state.projects = await api("GET", "/api/projects"); renderProjectPicker(); if (!state.project) return route(); }
      if (ev.project_id === state.project?.id) refresh(); else loadWaiting();
    }, 150);
  });
  es.onerror = () => { dot.classList.remove("live"); dot.title = "Reconnecting…"; };
}
let first = true;
async function refreshAll() {
  if (first) { first = false; return; } // initial load is done by route()
  state.projects = await api("GET", "/api/projects");
  await refresh();
}

window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.project) refresh(); });
setInterval(() => { if (!document.hidden && state.project && !state.cardId) renderBoard(); }, 60000); // keep "ago" fresh

route().then(connect).catch(() => {});
