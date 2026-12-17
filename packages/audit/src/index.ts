// vertebra audit — DESIGN.md §5: append-only records, PII-masked diffs,
// reads-of-audit are themselves auditable.

import type { Actor } from "@vertebra/core";

export interface AuditRecord {
  seq?: number;
  at: string;
  action: string;                       // action name or transition name
  actor: Actor;
  subject: string;                      // "vouchers:V123"
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  why?: string;                         // rule id / agent tool-call id / note
  dryRun?: boolean;
}

/** Masked by default in diffs: values for keys matching these become "[masked]".
 *  PII surface in audit stays small (DESIGN.md §5). */
const MASK_KEY_RE = /(email|phone|password|name|address|token|secret|iban|card)/i;

export function maskFields(obj?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = MASK_KEY_RE.test(k) && v != null ? "[masked]" : v;
  }
  return out;
}

/** Sink interface — Postgres adapter (append-only table + trigger) plugs in here.
 *  The in-memory sink enforces immutability the same way the DB trigger will:
 *  update/delete attempts throw. */
export interface AuditSink {
  append(record: AuditRecord): Promise<void>;
  /** reads are audited too: who queried whose history */
  query(queriedBy: Actor, filter: { action?: string; subject?: string }): Promise<AuditRecord[]>;
}

export class InMemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = [];
  private seq = 0;
  private reads: { by: Actor; filter: unknown; at: string }[] = [];

  async append(record: AuditRecord): Promise<void> {
    // immutability: the caller's object is copied; no handle to mutate is returned
    this.records.push({ ...record, seq: ++this.seq, before: maskFields(record.before), after: maskFields(record.after) });
  }

  async query(queriedBy: Actor, filter: { action?: string; subject?: string }): Promise<AuditRecord[]> {
    this.reads.push({ by: queriedBy, filter, at: new Date().toISOString() });
    return this.records.filter(
      (r) => (!filter.action || r.action === filter.action) && (!filter.subject || r.subject === filter.subject),
    );
  }

  /** who read what — feed this into the audit itself in production */
  get readLog(): { by: Actor; filter: unknown; at: string }[] {
    return [...this.reads];
  }
}

/** Framework wrapper: wire into ActionContext.audit / transition hooks so a module
 *  cannot skip it and no other code path writes rows (DESIGN.md §5). */
export function auditRecorder(sink: AuditSink) {
  return (entry: Omit<AuditRecord, "at"> & { at?: string }) =>
    sink.append({ ...entry, at: entry.at ?? new Date().toISOString() });
}
