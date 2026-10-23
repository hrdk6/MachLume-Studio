import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

let client: NeonQueryFunction<false, false> | null = null;
let ready: Promise<void> | null = null;

export function db(): NeonQueryFunction<false, false> {
  if (!client) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    client = neon(url);
  }
  return client;
}

/**
 * Idempotent schema setup, once per function instance. Stored per submission: the validated
 * payload (coarse fields only, see shared/fleet.ts), a device-class string for grouping, the
 * client-generated idempotency key, and the SHA-256 of the delete token. Rate limiting keeps only
 * a daily-salted HMAC of the IP per hour window, deleted after two days. No raw IPs, no cookies,
 * no accounts.
 */
export function ensureSchema(): Promise<void> {
  if (!ready) {
    const sql = db();
    ready = (async () => {
      await sql`CREATE TABLE IF NOT EXISTS submissions (
        id uuid PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now(),
        schema_version int NOT NULL,
        idempotency_key uuid NOT NULL UNIQUE,
        delete_token_hash text NOT NULL,
        device_class text NOT NULL,
        payload jsonb NOT NULL
      )`;
      await sql`CREATE INDEX IF NOT EXISTS submissions_created_at ON submissions (created_at DESC)`;
      await sql`CREATE TABLE IF NOT EXISTS rate_limits (
        ip_hash text NOT NULL,
        window_start timestamptz NOT NULL,
        count int NOT NULL,
        PRIMARY KEY (ip_hash, window_start)
      )`;
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

/** Counts this request against the hourly window; returns false once the limit is exceeded. */
export async function rateLimit(ipHash: string, limitPerHour: number): Promise<boolean> {
  const sql = db();
  const rows = (await sql`
    INSERT INTO rate_limits (ip_hash, window_start, count)
    VALUES (${ipHash}, date_trunc('hour', now()), 1)
    ON CONFLICT (ip_hash, window_start) DO UPDATE SET count = rate_limits.count + 1
    RETURNING count`) as { count: number }[];
  if (Math.random() < 0.05) await sql`DELETE FROM rate_limits WHERE window_start < now() - interval '2 days'`;
  return (rows[0]?.count ?? 0) <= limitPerHour;
}
