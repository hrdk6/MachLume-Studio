import { MIN_GROUP_N, SubmissionSchema, summarize, type Submission } from "../shared/fleet.js";
import { db, ensureSchema } from "./_lib/db.js";
import { corsHeaders, json, withCors } from "./_lib/http.js";

/**
 * GET /api/fleet: aggregates only (medians and quartiles per device class and GPU vendor, the
 * prediction-error distribution). A group appears only with at least MIN_GROUP_N submissions;
 * individual records are never returned.
 */
export default {
  async fetch(req: Request): Promise<Response> {
    return withCors(req, await handle(req));
  },
};

async function handle(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
    if (req.method !== "GET") return json({ error: "Method not allowed." }, 405, { Allow: "GET, OPTIONS" });
    try {
      await ensureSchema();
      const sql = db();
      const rows = (await sql`SELECT payload FROM submissions ORDER BY created_at DESC LIMIT 5000`) as { payload: unknown }[];
      // Re-validate on the way out: a row that no longer matches the schema is skipped, not trusted.
      const subs = rows.map((r) => SubmissionSchema.safeParse(r.payload)).filter((p) => p.success).map((p) => p.data as Submission);
      return json({ summary: summarize(subs, MIN_GROUP_N), generatedAt: new Date().toISOString() });
    } catch (e) {
      console.error("fleet:", (e as Error).message);
      return json({ error: "Server error." }, 500);
    }
}
