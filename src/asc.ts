// Minimal App Store Connect API client: ES256 JWT from a .p8 key, GET JSON / bytes.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type AscConfig = { issuerId: string; keyId: string; keyPath: string };

/**
 * Reads LANES_ASC_ISSUER_ID / LANES_ASC_KEY_ID / LANES_ASC_KEY_PATH, falling back to fastlane's env names
 * and then to the key files in ~/.appstoreconnect/private_keys (key id taken from AuthKey_<ID>.p8).
 * A configured path that doesn't exist is skipped.
 */
export function ascConfig(): AscConfig | null {
  const issuerId = process.env.LANES_ASC_ISSUER_ID || process.env.FASTLANE_API_ISSUER_ID || process.env.APP_STORE_CONNECT_ISSUER_ID;
  if (!issuerId) return null;
  const idFrom = (p: string) => p.match(/AuthKey_([A-Z0-9]+)\.p8$/)?.[1] ?? "";
  const dir = join(homedir(), ".appstoreconnect", "private_keys");
  let found: string[] = [];
  try { found = readdirSync(dir).filter((f) => /^AuthKey_[A-Z0-9]+\.p8$/.test(f)).map((f) => join(dir, f)); } catch {}
  const wantId = process.env.LANES_ASC_KEY_ID || process.env.FASTLANE_API_KEY_ID || "";
  const candidates = [
    process.env.LANES_ASC_KEY_PATH,
    process.env.FASTLANE_API_KEY_PATH,
    ...found.filter((f) => wantId && idFrom(f) === wantId),
    ...(found.length === 1 ? found : []),
  ].filter((p): p is string => !!p && existsSync(p));
  const keyPath = candidates[0];
  if (!keyPath) return null;
  const keyId = idFrom(keyPath) || process.env.LANES_ASC_KEY_ID || process.env.FASTLANE_API_KEY_ID || "";
  return keyId ? { issuerId, keyId, keyPath } : null;
}

const b64url = (b: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof b === "string" ? b : b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");

let cached: { token: string; exp: number; keyId: string } | null = null;

async function token(cfg: AscConfig): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.keyId === cfg.keyId && cached.exp - 60 > now) return cached.token;
  const pem = readFileSync(cfg.keyPath, "utf8");
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const exp = now + 15 * 60; // Apple allows up to 20 minutes
  const head = b64url(JSON.stringify({ alg: "ES256", kid: cfg.keyId, typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: cfg.issuerId, iat: now, exp, aud: "appstoreconnect-v1" }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`));
  cached = { token: `${head}.${body}.${b64url(sig)}`, exp, keyId: cfg.keyId };
  return cached.token;
}

export class AscError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function ascGet(cfg: AscConfig, pathOrUrl: string): Promise<any> {
  return ascRequest(cfg, "GET", pathOrUrl);
}

/** Any App Store Connect API call (GET, DELETE, …). Throws AscError on a non-2xx answer. */
export async function ascRequest(cfg: AscConfig, method: string, pathOrUrl: string): Promise<any> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `https://api.appstoreconnect.apple.com${pathOrUrl}`;
  const res = await fetch(url, { method, headers: { authorization: `Bearer ${await token(cfg)}` } });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try { detail = JSON.parse(text).errors?.map((e: any) => `${e.title}: ${e.detail}`).join("; ") || detail; } catch {}
    throw new AscError(res.status, `App Store Connect ${res.status} for ${new URL(url).pathname}: ${detail}`);
  }
  return text ? JSON.parse(text) : {};
}

/** Downloads a (pre-signed) asset URL; these don't take the bearer token. */
export async function fetchBytes(url: string): Promise<{ bytes: ArrayBuffer; type: string }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${res.status} for ${new URL(url).host}`);
  return { bytes: await res.arrayBuffer(), type: res.headers.get("content-type") ?? "application/octet-stream" };
}
