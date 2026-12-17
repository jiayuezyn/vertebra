// vertebra audit — DESIGN.md §5: append-only records, PII-masked diffs,
// reads-of-audit are themselves auditable.
/** Masked by default in diffs: values for keys matching these become "[masked]".
 *  PII surface in audit stays small (DESIGN.md §5). */
const MASK_KEY_RE = /(email|phone|password|name|address|token|secret|iban|card)/i;
export function maskFields(obj) {
    if (!obj)
        return undefined;
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        out[k] = MASK_KEY_RE.test(k) && v != null ? "[masked]" : v;
    }
    return out;
}
export class InMemoryAuditSink {
    records = [];
    seq = 0;
    reads = [];
    async append(record) {
        // immutability: the caller's object is copied; no handle to mutate is returned
        this.records.push({ ...record, seq: ++this.seq, before: maskFields(record.before), after: maskFields(record.after) });
    }
    async query(queriedBy, filter) {
        this.reads.push({ by: queriedBy, filter, at: new Date().toISOString() });
        return this.records.filter((r) => (!filter.action || r.action === filter.action) && (!filter.subject || r.subject === filter.subject));
    }
    /** who read what — feed this into the audit itself in production */
    get readLog() {
        return [...this.reads];
    }
}
/** Framework wrapper: wire into ActionContext.audit / transition hooks so a module
 *  cannot skip it and no other code path writes rows (DESIGN.md §5). */
export function auditRecorder(sink) {
    return (entry) => sink.append({ ...entry, at: entry.at ?? new Date().toISOString() });
}
