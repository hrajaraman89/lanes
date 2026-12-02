// Pulls TestFlight beta feedback (screenshots + comments) and crash submissions from App Store Connect
// into a project's Backlog. Each submission becomes one card, keyed tf-shot-<id> / tf-crash-<id>, so
// polling is idempotent. Configure per project with `lanes project testflight <key> --bundle-id …`.
import { AscError, ascConfig, ascGet, fetchBytes, type AscConfig } from "./asc";
import * as store from "./db";

export type TestflightSettings = {
  bundle_id: string;
  app_id?: string;
  since?: string;          // ISO date; only submissions created after this are imported
  last_poll_at?: string;
  last_ok_poll_at?: string; // last poll that completed without error: a burst closes only after one

  last_error?: string | null;
  imported?: number;
};

const BACKFILL_DAYS = Number(process.env.LANES_TESTFLIGHT_BACKFILL_DAYS ?? 7);
const INTERVAL_MIN = Number(process.env.LANES_TESTFLIGHT_INTERVAL_MIN ?? 10);
/** While a burst of feedback is open, poll this often so it can close promptly (it needs a poll after it settles). */
const BURST_INTERVAL_MIN = Number(process.env.LANES_TESTFLIGHT_BURST_INTERVAL_MIN ?? 2);
export const pollIntervalMin = () => (store.anyOpenBurst() ? Math.min(BURST_INTERVAL_MIN, INTERVAL_MIN) : INTERVAL_MIN);

const settingsOf = (p: store.Project) => (p.meta as any).testflight as TestflightSettings | undefined;
function saveSettings(p: store.Project, t: TestflightSettings) {
  const fresh = store.getProject(p.id)!;
  store.upsertProject(fresh.key, undefined, undefined, { meta: { ...fresh.meta, testflight: t } as any });
}

export function configureProject(ref: string, bundleId: string | null) {
  const p = store.getProject(ref);
  if (!p) throw new store.HttpError(404, `project ${ref} not found`);
  if (!bundleId) {
    const { testflight: _drop, ...rest } = p.meta as any;
    store.upsertProject(p.key, undefined, undefined, { meta: rest });
    return null;
  }
  const t: TestflightSettings = { bundle_id: bundleId };
  saveSettings(p, t);
  return t;
}

/** Re-import submissions newer than `since` (ISO date) on the next poll; existing cards are skipped by key. */
export function rewind(since: string) {
  if (Number.isNaN(Date.parse(since))) throw new store.HttpError(400, `bad since: ${since}`);
  for (const p of store.listProjects().filter(settingsOf)) saveSettings(p, { ...settingsOf(p)!, since: new Date(since).toISOString() });
}

export function status() {
  const cfg = ascConfig();
  return {
    credentials: cfg ? { key_id: cfg.keyId, key_path: cfg.keyPath } : null,
    interval_min: INTERVAL_MIN,
    burst_interval_min: BURST_INTERVAL_MIN,
    current_interval_min: pollIntervalMin(),
    projects: store.listProjects().filter(settingsOf).map((p) => ({ project: p.key, ...settingsOf(p)! })),
  };
}

// ---------- mapping (exported for tests) ----------
// Attributes worth showing on the card; Apple sends more (disk bytes, screen points, platform…).
const SHOW: Record<string, string> = {
  deviceModel: "Device", osVersion: "OS", connectionType: "Network", batteryPercentage: "Battery %",
  appUptimeInMilliseconds: "App uptime (ms)", pairedAppleWatch: "Paired Watch", locale: "Locale", timeZone: "Time zone",
};
function details(a: Record<string, any>, buildLabel: string | null): string {
  const lines: string[] = [];
  if (buildLabel) lines.push(`- Build: ${buildLabel}`);
  if (a.email) lines.push(`- Tester: ${a.email}`);
  if (a.createdDate) lines.push(`- Sent: ${a.createdDate}`);
  for (const [k, label] of Object.entries(SHOW)) {
    const v = a[k];
    if (v === null || v === undefined || v === "" || typeof v === "object") continue;
    lines.push(`- ${label}: ${v}`);
  }
  return lines.join("\n");
}

function titleFrom(comment: string | undefined, fallback: string) {
  const first = (comment ?? "").split("\n").map((l) => l.trim()).find(Boolean);
  if (!first) return fallback;
  return first.length > 90 ? first.slice(0, 87) + "…" : first;
}

export function mapScreenshot(sub: any, buildLabel: string | null) {
  const a = sub.attributes ?? {};
  const device = [a.deviceModel, a.osVersion && `iOS ${a.osVersion}`].filter(Boolean).join(", ");
  return {
    key: `tf-shot-${sub.id}`,
    title: titleFrom(a.comment, `TestFlight feedback${device ? ` (${device})` : ""}`),
    text: `${(a.comment ?? "").trim() || "(no comment)"}\n\n**TestFlight feedback**\n${details(a, buildLabel)}`,
    from: a.email ?? null,
    images: ((a.screenshots ?? []) as any[]).map((s, i) => ({ url: s.url as string, name: `testflight-${sub.id}-${i + 1}` })).filter((s) => s.url),
  };
}

/** Pulls the useful bits out of an Apple crash report. */
export function parseCrash(log: string | null) {
  if (!log) return null;
  const line = (k: string) => log.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1]?.trim();
  const proc = line("Process")?.split(/\s+/)[0];
  const thread = line("Triggered by Thread") ?? line("Crashed Thread");
  const block = log.match(new RegExp(`^Thread ${thread ?? "\\d+"} Crashed:[^\\n]*\\n([\\s\\S]*?)(?:\\n[ \\t]*\\n|(?![\\s\\S]))`, "m"))?.[1] ?? "";
  const frames = block.split("\n").filter((l) => /^\d+\s+\S/.test(l));
  const symbol = (f: string) => f.replace(/^\d+\s+\S+\s+0x[0-9a-f]+\s+/, "").replace(/\s+\+\s+\d+.*$/, "").trim();
  const binary = (f: string) => f.split(/\s+/)[1];
  const mine = frames.find((f) => proc && binary(f) === proc) ?? frames.find((f) => !/^(lib|Swift|UIKit|Foundation|CoreFoundation|SwiftUI|SwiftData|dyld)/.test(binary(f) ?? ""));
  return {
    version: line("Version"),
    exception: line("Exception Type"),
    reason: line("Termination Reason"),
    topFrame: mine ? symbol(mine) : null,
    frames: frames.slice(0, 8).join("\n"),
  };
}

const meaningful = (c?: string) => !!c && c.trim().length > 12 && !/^crash(ed)?\.?$/i.test(c.trim());

export function mapCrash(sub: any, buildLabel: string | null, logText: string | null) {
  const a = sub.attributes ?? {};
  const info = parseCrash(logText);
  const device = [a.deviceModel, a.osVersion && `iOS ${a.osVersion}`].filter(Boolean).join(", ");
  const version = info?.version ?? buildLabel;
  const auto = `Crash: ${info?.exception?.split(" ")[0] ?? "app crashed"}${info?.topFrame ? ` in ${info.topFrame}` : ""}${version ? ` (${version})` : ""}`;
  const crashDetails = info
    ? `\n- Exception: ${info.exception ?? "?"}${info.reason ? `\n- Termination: ${info.reason}` : ""}${info.topFrame ? `\n- Top app frame: ${info.topFrame}` : ""}${info.frames ? `\n\nCrashed thread:\n\n\`\`\`\n${info.frames}\n\`\`\`` : ""}`
    : "";
  return {
    key: `tf-crash-${sub.id}`,
    title: meaningful(a.comment) ? titleFrom(a.comment, auto) : auto.length > 90 ? auto.slice(0, 87) + "…" : auto,
    text: `${meaningful(a.comment) ? a.comment.trim() + "\n\n" : ""}**TestFlight crash report**${device ? ` on ${device}` : ""}\n${details(a, version ?? null)}${crashDetails}${logText ? "\n\nThe full crash log is attached." : "\n\nNo crash log was available yet."}`,
    from: a.email ?? null,
    log: logText,
  };
}

// ---------- polling ----------
function buildLabels(resp: any): Map<string, string> {
  const m = new Map<string, string>();
  for (const inc of resp.included ?? []) if (inc.type === "builds") m.set(inc.id, inc.attributes?.version ?? inc.id);
  return m;
}

async function listSince(cfg: AscConfig, appId: string, kind: string, since: string) {
  const out: { sub: any; build: string | null }[] = [];
  let url: string | undefined = `/v1/apps/${appId}/${kind}?sort=-createdDate&limit=50&include=build&fields[builds]=version`;
  for (let page = 0; url && page < 10; page++) {
    let resp: any;
    try { resp = await ascGet(cfg, url); }
    catch (e) {
      // Some API versions reject include/fields here; retry plainly once.
      if (page === 0 && e instanceof AscError && e.status === 400) resp = await ascGet(cfg, `/v1/apps/${appId}/${kind}?sort=-createdDate&limit=50`);
      else throw e;
    }
    const labels = buildLabels(resp);
    let older = false;
    for (const sub of resp.data ?? []) {
      if (sub.attributes?.createdDate && sub.attributes.createdDate <= since) { older = true; break; }
      out.push({ sub, build: labels.get(sub.relationships?.build?.data?.id) ?? null });
    }
    url = older ? undefined : resp.links?.next;
  }
  return out.reverse(); // oldest first, so the newest card ends up on top
}

const cardExists = (projectId: number, key: string) =>
  !!store.db.query("SELECT 1 FROM cards WHERE project_id = ? AND key = ?").get(projectId, key);

export async function pollProject(p: store.Project, cfg: AscConfig) {
  const t = { ...settingsOf(p)! };
  if (!t.app_id) {
    const apps = await ascGet(cfg, `/v1/apps?filter[bundleId]=${encodeURIComponent(t.bundle_id)}&fields[apps]=bundleId,name`);
    const app = (apps.data ?? []).find((a: any) => a.attributes?.bundleId === t.bundle_id);
    if (!app) throw new Error(`no App Store Connect app with bundle id ${t.bundle_id}`);
    t.app_id = app.id;
  }
  const since = t.since ?? new Date(Date.now() - BACKFILL_DAYS * 86400_000).toISOString();
  let newest = since;
  let created = 0;

  for (const { sub, build } of await listSince(cfg, t.app_id!, "betaFeedbackScreenshotSubmissions", since)) {
    newest = sub.attributes?.createdDate > newest ? sub.attributes.createdDate : newest;
    const m = mapScreenshot(sub, build);
    if (cardExists(p.id, m.key)) continue;
    const files: File[] = [];
    for (const img of m.images) {
      try {
        const { bytes, type } = await fetchBytes(img.url);
        const ext = type.includes("png") ? "png" : type.includes("jpeg") || type.includes("jpg") ? "jpg" : type.includes("heic") ? "heic" : "img";
        files.push(new File([bytes], `${img.name}.${ext}`, { type }));
      } catch (e) { console.warn(`testflight: screenshot download failed for ${m.key}: ${(e as Error).message}`); }
    }
    await store.addBacklog({ text: m.text, project: p.key, source: "testflight", from: m.from ?? undefined, files, key: m.key, title: m.title });
    created++;
  }

  for (const { sub, build } of await listSince(cfg, t.app_id!, "betaFeedbackCrashSubmissions", since)) {
    newest = sub.attributes?.createdDate > newest ? sub.attributes.createdDate : newest;
    const key = `tf-crash-${sub.id}`;
    if (cardExists(p.id, key)) continue;
    let log: string | null = null;
    try { log = (await ascGet(cfg, `/v1/betaFeedbackCrashSubmissions/${sub.id}/crashLog`)).data?.attributes?.logText ?? null; }
    catch (e) { console.warn(`testflight: crash log unavailable for ${key}: ${(e as Error).message}`); }
    const m = mapCrash(sub, build, log);
    const files = m.log ? [new File([m.log], `crash-${sub.id}.crash`, { type: "text/plain" })] : [];
    await store.addBacklog({ text: m.text, project: p.key, source: "testflight", from: m.from ?? undefined, files, key: m.key, title: m.title });
    created++;
  }

  t.since = newest;
  t.last_poll_at = new Date().toISOString();
  t.last_ok_poll_at = t.last_poll_at;
  t.last_error = null;
  t.imported = (t.imported ?? 0) + created;
  saveSettings(p, t);
  return created;
}

export async function pollAll(): Promise<{ project: string; created?: number; error?: string }[]> {
  const cfg = ascConfig();
  const results: { project: string; created?: number; error?: string }[] = [];
  for (const p of store.listProjects().filter(settingsOf)) {
    if (!cfg) {
      results.push({ project: p.key, error: "no App Store Connect credentials (set LANES_ASC_ISSUER_ID and LANES_ASC_KEY_PATH)" });
      continue;
    }
    try {
      results.push({ project: p.key, created: await pollProject(p, cfg) });
    } catch (e) {
      const msg = (e as Error).message;
      saveSettings(p, { ...settingsOf(p)!, last_poll_at: new Date().toISOString(), last_error: msg });
      results.push({ project: p.key, error: msg });
    }
  }
  return results;
}

let running = false;
export function startPoller() {
  if (INTERVAL_MIN <= 0) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const r of await pollAll()) {
        if (r.error) console.warn(`testflight ${r.project}: ${r.error}`);
        else if (r.created) console.log(`testflight ${r.project}: ${r.created} new card(s)`);
      }
    } finally { running = false; }
  };
  // Every LANES_TESTFLIGHT_BURST_INTERVAL_MIN (2) while a burst is open, else INTERVAL_MIN; checked every 30 s, so a
  // burst that opens mid-wait speeds polling up right away.
  let last = 0;
  setTimeout(() => { last = Date.now(); void tick(); }, 5_000);
  setInterval(() => {
    if (last && Date.now() - last >= pollIntervalMin() * 60_000) { last = Date.now(); void tick(); }
  }, 30_000);
}

// ---------- TestFlight push: Apple processing state ----------
// After the upload, the push script reports stage "processing" and hands off: Lanes polls App Store
// Connect for the build's processingState until VALID (→ "ready") or FAILED/INVALID (→ "failed").

const PROCESSING_POLL_SEC = Number(process.env.LANES_TF_PROCESSING_POLL_SEC ?? 30);
const PROCESSING_MAX_MIN = Number(process.env.LANES_TF_PROCESSING_MAX_MIN ?? 60);
const processingPollers = new Set<string>();

/** "2.23.0 (4)" → { version: "2.23.0", build: "4" }, or null if it doesn't parse. */
function parseBuildLabel(label: string): { version: string; build: string } | null {
  const m = label.match(/^(\d+(?:\.\d+)*)\s*\(([\w.-]+)\)$/);
  return m ? { version: m[1], build: m[2] } : null;
}

async function appIdFor(p: store.Project, cfg: AscConfig): Promise<string | null> {
  const t = settingsOf(p);
  if (!t) return null;
  if (t.app_id) return t.app_id;
  try {
    const apps = await ascGet(cfg, `/v1/apps?filter[bundleId]=${encodeURIComponent(t.bundle_id)}&fields[apps]=bundleId`);
    const app = (apps.data ?? []).find((a: any) => a.attributes?.bundleId === t.bundle_id) ?? (apps.data ?? [])[0];
    if (app) { saveSettings(p, { ...settingsOf(p)!, app_id: app.id }); return app.id; }
  } catch (e) { console.warn(`testflight: app id lookup failed for ${t.bundle_id}: ${(e as Error).message}`); }
  return null;
}

/** App Store Connect processingState (PROCESSING | VALID | FAILED | INVALID) for a build, or null if not found yet. */
export async function fetchProcessingState(cfg: AscConfig, appId: string, version: string, build: string): Promise<string | null> {
  const resp = await ascGet(cfg, `/v1/builds?filter[app]=${appId}&filter[version]=${encodeURIComponent(build)}&include=preReleaseVersion&fields[builds]=version,processingState&fields[preReleaseVersions]=version&limit=20`);
  const pv = new Map<string, string>();
  for (const inc of resp.included ?? []) if (inc.type === "preReleaseVersions") pv.set(inc.id, inc.attributes?.version);
  const builds = (resp.data ?? []).filter((b: any) => b.attributes?.version === build);
  const match = builds.find((b: any) => { const v = pv.get(b.relationships?.preReleaseVersion?.data?.id); return !v || !version || v === version; }) ?? builds[0];
  return match?.attributes?.processingState ?? null;
}

/**
 * Begins (or no-ops if already running) a fast poll of App Store Connect for this build's processingState,
 * updating the push record until it's VALID (ready) or FAILED/INVALID (failed). Best-effort: any error is
 * logged and retried; it stops after PROCESSING_MAX_MIN or once a newer push starts.
 */
export function startProcessingPoll(projectKey: string, buildLabel: string) {
  const key = `${projectKey}:${buildLabel}`;
  if (processingPollers.has(key)) return;
  const parsed = parseBuildLabel(buildLabel);
  if (!parsed) { console.warn(`testflight: can't parse build label "${buildLabel}" for processing poll`); return; }
  processingPollers.add(key);
  const deadline = Date.now() + PROCESSING_MAX_MIN * 60_000;
  const poll = async () => {
    const cfg = ascConfig();
    const p = store.getProject(projectKey);
    if (!cfg || !p) { processingPollers.delete(key); return; }
    // Stop once this build is no longer the push being processed (newer push, or already terminal).
    const cur = store.pushState(projectKey).current;
    if (!cur || cur.build !== buildLabel || (cur.stage !== "processing" && cur.stage !== "upload")) { processingPollers.delete(key); return; }
    try {
      const appId = await appIdFor(p, cfg);
      if (appId) {
        const stateVal = await fetchProcessingState(cfg, appId, parsed.version, parsed.build);
        if (stateVal === "VALID") { store.recordStage(projectKey, buildLabel, "ready", { detail: "Processed: testers can install.", processing_state: stateVal }); processingPollers.delete(key); return; }
        if (stateVal === "FAILED" || stateVal === "INVALID") { store.recordStage(projectKey, buildLabel, "failed", { detail: `App Store Connect processing ${stateVal}.`, processing_state: stateVal }); processingPollers.delete(key); return; }
        if (stateVal) store.recordStage(projectKey, buildLabel, "processing", { processing_state: stateVal });
      }
    } catch (e) { console.warn(`testflight processing poll ${key}: ${(e as Error).message}`); }
    if (Date.now() > deadline) { processingPollers.delete(key); return; }
    setTimeout(() => void poll(), PROCESSING_POLL_SEC * 1000);
  };
  setTimeout(() => void poll(), 2_000);
}

/** On server start, resume processing polls for any project whose current push is mid-upload/processing. */
export function resumeProcessingPolls() {
  for (const p of store.listProjects().filter(settingsOf)) {
    const cur = store.pushState(p.key).current;
    if (cur && (cur.stage === "processing" || cur.stage === "upload")) startProcessingPoll(p.key, cur.build);
  }
}
