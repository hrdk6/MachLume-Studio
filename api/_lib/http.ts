import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The desktop app's origin: Tauri serves its UI from http://tauri.localhost on Windows. */
export const DESKTOP_ORIGIN = "http://tauri.localhost";

/**
 * Browser origins allowed to call the API (CORS): the website (APP_ORIGIN) and the desktop app.
 * With APP_ORIGIN unset (local dev) the API is same-origin only.
 */
export function allowedOrigins(): string[] {
  const site = process.env.APP_ORIGIN?.replace(/\/$/, "");
  return site ? [site, DESKTOP_ORIGIN] : [];
}

/** CORS headers for this request: the request's own origin is echoed only when it is allowed. */
export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin")?.replace(/\/$/, "");
  if (!origin || !allowedOrigins().includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

/** Adds this request's CORS headers to a response. */
export function withCors(req: Request, res: Response): Response {
  for (const [k, v] of Object.entries(corsHeaders(req))) res.headers.set(k, v);
  return res;
}

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra },
  });
}

/**
 * Browsers always send Origin on cross-origin and on POST/DELETE requests. A request carrying a
 * different Origin is refused. Requests without one (curl, server-to-server) are allowed but
 * rate-limited; CORS cannot stop non-browser clients anyway.
 */
export function originRejected(req: Request): boolean {
  const origin = req.headers.get("origin");
  const allowed = allowedOrigins();
  if (!origin || allowed.length === 0) return false;
  return !allowed.includes(origin.replace(/\/$/, ""));
}

/** First hop of x-forwarded-for as set by Vercel's edge; never stored, only hashed. */
export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  return (fwd?.split(",")[0] ?? req.headers.get("x-real-ip") ?? "unknown").trim();
}

/**
 * Keyed hash of the IP with a salt that rotates every UTC day, so stored hashes cannot be linked
 * across days or reversed without the secret. Used only for rate limiting.
 */
export function ipHash(ip: string, now = new Date()): string {
  const secret = process.env.IP_HASH_SECRET;
  if (!secret) throw new Error("IP_HASH_SECRET is not set");
  const day = now.toISOString().slice(0, 10);
  return createHmac("sha256", secret).update(`${day}:${ip}`).digest("hex").slice(0, 32);
}

export function newDeleteToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256(token) };
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function tokenMatches(token: string, hash: string): boolean {
  const a = Buffer.from(sha256(token), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Read a JSON body with a hard size cap (the declared length can lie, so count bytes read). */
export async function readJson(req: Request, maxBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return { ok: false, status: 413, error: "Body too large." };
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) return { ok: false, status: 415, error: "Expected application/json." };
  const reader = req.body?.getReader();
  if (!reader) return { ok: false, status: 400, error: "Empty body." };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) return { ok: false, status: 413, error: "Body too large." };
    chunks.push(value);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, status: 400, error: "Body is not valid JSON." };
  }
}
