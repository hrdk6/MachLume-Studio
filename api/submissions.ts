import { randomUUID } from "node:crypto";
import { deviceClass, MAX_BODY_BYTES, SubmissionSchema, submissionBackend } from "../shared/fleet.js";
import { db, ensureSchema, rateLimit } from "./_lib/db.js";
import { clientIp, corsHeaders, ipHash, json, newDeleteToken, originRejected, readJson, tokenMatches, withCors } from "./_lib/http.js";

const WRITES_PER_HOUR = 20;

/**
 * POST   /api/submissions          opt-in result upload; returns { id, deleteToken } once
 * DELETE /api/submissions?id=...   with "Authorization: Bearer <deleteToken>": removes it
 */
export default {
  async fetch(req: Request): Promise<Response> {
    return withCors(req, await handle(req));
  },
};

async function handle(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
    if (req.method !== "POST" && req.method !== "DELETE") return json({ error: "Method not allowed." }, 405, { Allow: "POST, DELETE, OPTIONS" });
    if (originRejected(req)) return json({ error: "Origin not allowed." }, 403);
    try {
      await ensureSchema();
      if (!(await rateLimit(ipHash(clientIp(req)), WRITES_PER_HOUR))) return json({ error: "Too many requests; try again in an hour." }, 429, { "Retry-After": "3600" });
      return req.method === "POST" ? await create(req) : await remove(req);
    } catch (e) {
      console.error("submissions:", (e as Error).message);
      return json({ error: "Server error." }, 500);
    }
}

async function create(req: Request): Promise<Response> {
  const body = await readJson(req, MAX_BODY_BYTES);
  if (!body.ok) return json({ error: body.error }, body.status);
  const parsed = SubmissionSchema.safeParse(body.value);
  if (!parsed.success)
    return json({ error: "Invalid submission.", issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message })) }, 422);
  const s = parsed.data;
  if (!s.measure && s.runs.length === 0) return json({ error: "Nothing to submit: no ceilings and no runs." }, 422);
  const sql = db();
  const existing = (await sql`SELECT id FROM submissions WHERE idempotency_key = ${s.idempotencyKey}`) as { id: string }[];
  if (existing[0]) return json({ id: existing[0].id, duplicate: true }, 200);
  const id = randomUUID();
  const { token, hash } = newDeleteToken();
  const inserted = (await sql`
    INSERT INTO submissions (id, schema_version, idempotency_key, delete_token_hash, device_class, payload)
    VALUES (${id}, ${s.schemaVersion}, ${s.idempotencyKey}, ${hash}, ${deviceClass(s.device, submissionBackend(s))}, ${JSON.stringify(s)}::jsonb)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id`) as { id: string }[];
  if (!inserted[0]) {
    const again = (await sql`SELECT id FROM submissions WHERE idempotency_key = ${s.idempotencyKey}`) as { id: string }[];
    return json({ id: again[0]?.id, duplicate: true }, 200);
  }
  return json({ id, deleteToken: token }, 201);
}

async function remove(req: Request): Promise<Response> {
  const id = new URL(req.url).searchParams.get("id") ?? "";
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!/^[0-9a-f-]{36}$/i.test(id) || token.length < 20 || token.length > 100) return json({ error: "Missing or malformed id or token." }, 400);
  const sql = db();
  const rows = (await sql`SELECT delete_token_hash FROM submissions WHERE id = ${id}`) as { delete_token_hash: string }[];
  // Same response for "no such id" and "wrong token", so ids cannot be probed.
  if (!rows[0] || !tokenMatches(token, rows[0].delete_token_hash)) return json({ error: "Not found." }, 404);
  await sql`DELETE FROM submissions WHERE id = ${id}`;
  return json({ deleted: true }, 200);
}
