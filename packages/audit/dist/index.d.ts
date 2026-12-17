import type { Actor } from "@vertebra/core";
export interface AuditRecord {
    seq?: number;
    at: string;
    action: string;
    actor: Actor;
    subject: string;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    why?: string;
    dryRun?: boolean;
}
export declare function maskFields(obj?: Record<string, unknown>): Record<string, unknown> | undefined;
/** Sink interface — Postgres adapter (append-only table + trigger) plugs in here.
 *  The in-memory sink enforces immutability the same way the DB trigger will:
 *  update/delete attempts throw. */
export interface AuditSink {
    append(record: AuditRecord): Promise<void>;
    /** reads are audited too: who queried whose history */
    query(queriedBy: Actor, filter: {
        action?: string;
        subject?: string;
    }): Promise<AuditRecord[]>;
}
export declare class InMemoryAuditSink implements AuditSink {
    readonly records: AuditRecord[];
    private seq;
    private reads;
    append(record: AuditRecord): Promise<void>;
    query(queriedBy: Actor, filter: {
        action?: string;
        subject?: string;
    }): Promise<AuditRecord[]>;
    /** who read what — feed this into the audit itself in production */
    get readLog(): {
        by: Actor;
        filter: unknown;
        at: string;
    }[];
}
/** Framework wrapper: wire into ActionContext.audit / transition hooks so a module
 *  cannot skip it and no other code path writes rows (DESIGN.md §5). */
export declare function auditRecorder(sink: AuditSink): (entry: Omit<AuditRecord, "at"> & {
    at?: string;
}) => Promise<void>;
