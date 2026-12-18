// Postgres adapters for vertebra core — implements VertebralStore on node-postgres.
// The SQL semantics mirror the in-memory store exactly (see pg/schema.sql); the
// relay ships separately so the publisher can be a cron, a worker, or LISTEN/NOTIFY.
//
// Integration tests need a live Postgres (docker compose). Unit tests of the SQL
// strings live in test/pg.test.ts; the correctness model is the in-memory suite.
import type { Actor, Transaction, VertebralEvent, VertebralStore } from "../index.js";

export interface PgClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export class PgVertebralStore implements VertebralStore {
  constructor(private client: PgClient, private module: string) {}

  async getState(subjectId: string): Promise<string | null> {
    const r = await this.client.query(
      "SELECT state FROM vertebral_subjects WHERE module = $1 AND subject_id = $2",
      [this.module, subjectId],
    );
    return r.rows[0]?.state ?? null;
  }

  /** atomic: state write + outbox insert commit together (DESIGN.md §2.3). */
  async transaction(fn: (tx: Transaction) => Promise<void>): Promise<void> {
    const client = this.client as PgClient & { __inTx?: boolean };
    if (client.__inTx) throw new Error("nested transaction");
    client.__inTx = true;
    try {
      await client.query("BEGIN");
      const writes: any[] = [];
      const events: VertebralEvent[] = [];
      await fn({
        write: (w) => writes.push(w),
        outbox: (e) => events.push(e),
      });
      for (const w of writes) {
        await this.client.query(
          `INSERT INTO vertebral_subjects (module, subject_id, state, fields)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (module, subject_id) DO UPDATE
           SET state = $3, fields = $4, updated_at = now()`,
          [this.module, w.subjectId, w.state, JSON.stringify(w.fields ?? {})],
        );
      }
      for (const e of events) {
        await this.client.query(
          `INSERT INTO vertebral_outbox (event_type, occurred_at, actor, subject_id, ids)
           VALUES ($1,$2,$3,$4,$5)`,
          [e.type, e.occurredAt, JSON.stringify(e.actor), e.subjectId, JSON.stringify(e.ids)],
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await this.client.query("ROLLBACK");
      client.__inTx = false;
      throw e;
    }
    client.__inTx = false;
  }
}

export interface RelayOptions {
  /** polls the outbox with SKIP LOCKED and hands batches to publish */
  publish: (events: VertebralEvent[]) => Promise<void>;
  batchSize?: number;
  intervalMs?: number;
}

/** The outbox relay: claim → publish → mark published. Multiple relays are safe
 *  (FOR UPDATE SKIP LOCKED). Run as a setInterval in-process or a cron. */
export async function relayOnce(client: PgClient, opts: RelayOptions): Promise<number> {
  const batch = opts.batchSize ?? 100;
  const r = await client.query(
    `SELECT id, event_type, occurred_at, actor, subject_id, ids
     FROM vertebral_outbox WHERE NOT published
     ORDER BY id LIMIT ${batch} FOR UPDATE SKIP LOCKED`,
  );
  if (!r.rows.length) return 0;
  const events: VertebralEvent[] = r.rows.map((row) => ({
    type: row.event_type,
    occurredAt: row.occurred_at.toISOString(),
    actor: row.actor,
    subjectId: row.subject_id,
    ids: row.ids,
  }));
  await opts.publish(events);
  const ids = r.rows.map((row) => row.id);
  await client.query("UPDATE vertebral_outbox SET published = true, published_at = now() WHERE id = ANY($1)", [ids]);
  return events.length;
}
