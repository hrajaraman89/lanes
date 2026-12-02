// Attachment response headers: everything sandboxed; HTML mockups may run scripts but never get same-origin access.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LANES_DB ??= join(mkdtempSync(join(tmpdir(), "lanes-test-")), "lanes.db");
const store = await import("../src/db");

test("HTML attachments: sandbox allows scripts, not same-origin, network or forms", () => {
  const csp = store.attachmentHeaders({ mime: "text/html;charset=utf-8", filename: "mockup.html" })["content-security-policy"];
  const sandbox = csp.split(";")[0].trim().split(/\s+/);
  expect(sandbox).toEqual(["sandbox", "allow-scripts"]);
  expect(csp).not.toContain("allow-same-origin");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("form-action 'none'");
});

test("other attachments stay fully sandboxed", () => {
  for (const mime of ["image/png", "application/pdf", "text/plain", "image/svg+xml"])
    expect(store.attachmentHeaders({ mime, filename: "f" })["content-security-policy"]).toBe("sandbox");
});

test("HTML attachment URLs are versioned past the old immutable cache", async () => {
  const c = store.createCard({ project: "att", title: "mockup" }, "human");
  const [html, png] = await store.addAttachments(c.id, [
    new File(["<p>x</p>"], "m.html", { type: "text/html" }),
    new File(["x"], "s.png", { type: "image/png" }),
  ], "claude");
  expect(html.url).toBe(`/api/attachments/${html.id}?v=2`);
  expect(png.url).toBe(`/api/attachments/${png.id}`);
});
