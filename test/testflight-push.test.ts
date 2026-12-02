import { describe, it, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LANES_DB ??= join(mkdtempSync(join(tmpdir(), "lanes-test-")), "lanes.db");
const store = await import("../src/db");

const P = "tfpush";
beforeAll(() => { store.upsertProject(P, null); });

describe("TestFlight push stages", () => {
  it("records stages of the current push, one entry per stage change", () => {
    store.recordStage(P, "1.0.0 (1)", "bump", { by: "manual push" });
    store.recordStage(P, "1.0.0 (1)", "archive");
    store.recordStage(P, "1.0.0 (1)", "archive", { detail: "still archiving" }); // same stage: no new entry
    const st = store.pushState(P);
    expect(st.current?.build).toBe("1.0.0 (1)");
    expect(st.current?.stage).toBe("archive");
    expect(st.current?.started_by).toBe("manual push");
    expect(st.current?.stages.map((e) => e.stage)).toEqual(["bump", "archive"]);
    expect(st.current?.stages[1].detail).toBe("still archiving");
  });

  it("rejects an unknown stage", () => {
    expect(() => store.recordStage(P, "1.0.0 (1)", "frobnicate")).toThrow(/unknown stage/);
  });

  it("marks ready/failed terminal and sets ok", () => {
    store.recordStage(P, "1.0.0 (1)", "upload");
    store.recordStage(P, "1.0.0 (1)", "processing", { processing_state: "PROCESSING" });
    store.recordStage(P, "1.0.0 (1)", "ready", { detail: "testers can install" });
    const cur = store.pushState(P).current!;
    expect(cur.stage).toBe("ready");
    expect(cur.ok).toBe(true);
    expect(cur.done_at).toBeTruthy();
  });

  it("a new build retires the previous push into history (newest first, capped at 10)", () => {
    store.recordStage(P, "1.0.0 (2)", "bump");
    const st = store.pushState(P);
    expect(st.current?.build).toBe("1.0.0 (2)");
    expect(st.history[0]?.build).toBe("1.0.0 (1)");
    // Push 12 more builds; history never exceeds 10.
    for (let i = 3; i <= 14; i++) store.recordStage(P, `1.0.0 (${i})`, "bump");
    expect(store.pushState(P).history.length).toBe(10);
  });

  it("failed stage records the error", () => {
    store.recordStage(P, "2.0.0 (1)", "archive");
    store.recordStage(P, "2.0.0 (1)", "failed", { detail: "xcodebuild exit 65", error: "archive failed" });
    const cur = store.pushState(P).current!;
    expect(cur.stage).toBe("failed");
    expect(cur.ok).toBe(false);
    expect(cur.error).toBe("archive failed");
  });

  it("pushStageSeconds and medianUploadSeconds compute from stage timestamps", () => {
    // Build a synthetic finished push with known upload duration.
    const push: store.PushRecord = {
      id: "x", build: "9.9.9 (1)", started_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:05:00.000Z",
      stage: "ready", stages: [
        { stage: "upload", at: "2026-01-01T00:00:00.000Z" },
        { stage: "processing", at: "2026-01-01T00:02:00.000Z" }, // upload took 120s
        { stage: "ready", at: "2026-01-01T00:05:00.000Z" },
      ], done_at: "2026-01-01T00:05:00.000Z", ok: true,
    };
    expect(store.pushStageSeconds(push, "upload")).toBe(120);
    const st: store.PushState = { current: null, history: [push, { ...push, stages: [
      { stage: "upload", at: "2026-01-01T00:00:00.000Z" }, { stage: "processing", at: "2026-01-01T00:03:00.000Z" },
    ] }] };
    expect(store.medianUploadSeconds(st)).toBe(150); // median of 120 and 180
  });
});
