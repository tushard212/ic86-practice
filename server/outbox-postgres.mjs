// PostgreSQL implementation of the outbox repository. `query(text, params)` must resolve to { rows };
// it works with a node-postgres Pool (`(t, p) => pool.query(t, p)`) and with PGlite. The database clock
// decides due times and lease expiry, so worker clock skew cannot double-lease a job.

export const outboxSchema = `
CREATE TABLE IF NOT EXISTS notification_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_key text NOT NULL UNIQUE CHECK (length(delivery_key) BETWEEN 1 AND 200),
  channel text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'sent', 'dead', 'unknown')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_owner text,
  lease_expires_at timestamptz,
  pinned_provider_id text,
  provider_id text,
  provider_reference text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'leased') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS notification_outbox_due ON notification_outbox (available_at, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS notification_outbox_expired ON notification_outbox (lease_expires_at) WHERE status = 'leased';
`;

const releaseLease = "lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()";
const fence = "WHERE id = $1 AND lease_token = $2 AND status = 'leased' RETURNING id";

// Call inside the same transaction as the business change (quiz result, granted access). If that
// transaction rolls back, no notification exists; if it commits, the notification cannot be lost.
export async function enqueueNotification(query, { deliveryKey, channel, payload, delayMs = 0 }) {
  const { rows } = await query(
    `INSERT INTO notification_outbox (delivery_key, channel, payload, available_at)
     VALUES ($1, $2, $3::jsonb, now() + $4::bigint * interval '1 millisecond')
     ON CONFLICT (delivery_key) DO NOTHING
     RETURNING id::text AS id`,
    [deliveryKey, channel, JSON.stringify(payload), delayMs],
  );
  return { id: rows[0]?.id ?? null, created: rows.length === 1 };
}

export function createPostgresOutboxRepository({ query }) {
  if (typeof query !== "function") throw new TypeError("A query(text, params) function is required");
  const changed = async (text, params) => (await query(text, params)).rows.length === 1;
  return Object.freeze({
    async claim({ workerId, limit, leaseMs }) {
      // SKIP LOCKED lets many workers claim different rows concurrently without blocking each other.
      const { rows } = await query(
        `WITH due AS (
           SELECT id FROM notification_outbox
           WHERE (status = 'pending' AND available_at <= now())
              OR (status = 'leased' AND lease_expires_at <= now())
           ORDER BY available_at, id
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE notification_outbox AS o
         SET status = 'leased', lease_token = gen_random_uuid(), lease_owner = $2,
             lease_expires_at = now() + $3::bigint * interval '1 millisecond',
             attempts = o.attempts + 1, updated_at = now()
         FROM due
         WHERE o.id = due.id
         RETURNING o.id::text AS id, o.delivery_key, o.channel, o.payload, o.attempts,
                   o.lease_token::text AS lease_token, o.pinned_provider_id`,
        [limit, workerId, leaseMs],
      );
      return rows.map(row => ({
        id: row.id, deliveryKey: row.delivery_key, channel: row.channel, payload: row.payload,
        attempts: Number(row.attempts), leaseToken: row.lease_token, pinnedProviderId: row.pinned_provider_id,
      }));
    },
    complete: (job, { providerId, reference }) => changed(
      `UPDATE notification_outbox SET status = 'sent', provider_id = $3, provider_reference = $4, last_error = NULL, ${releaseLease} ${fence}`,
      [job.id, job.leaseToken, providerId ?? null, reference ?? null],
    ),
    reschedule: (job, { delayMs, lastError = null, pinnedProviderId = null }) => changed(
      `UPDATE notification_outbox SET status = 'pending', available_at = now() + $3::bigint * interval '1 millisecond',
         last_error = $4, pinned_provider_id = $5, ${releaseLease} ${fence}`,
      [job.id, job.leaseToken, delayMs, lastError, pinnedProviderId],
    ),
    deadLetter: (job, { reason }) => changed(
      `UPDATE notification_outbox SET status = 'dead', last_error = $3, ${releaseLease} ${fence}`,
      [job.id, job.leaseToken, reason ?? null],
    ),
    markUnknown: (job, { providerId, reason }) => changed(
      `UPDATE notification_outbox SET status = 'unknown', provider_id = $3, last_error = $4, ${releaseLease} ${fence}`,
      [job.id, job.leaseToken, providerId ?? null, reason ?? null],
    ),
  });
}
