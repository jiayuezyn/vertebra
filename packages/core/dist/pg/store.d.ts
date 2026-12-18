import type { Transaction, VertebralEvent, VertebralStore } from "../index.js";
export interface PgClient {
    query(sql: string, params?: unknown[]): Promise<{
        rows: any[];
    }>;
}
export declare class PgVertebralStore implements VertebralStore {
    private client;
    private module;
    constructor(client: PgClient, module: string);
    getState(subjectId: string): Promise<string | null>;
    /** atomic: state write + outbox insert commit together (DESIGN.md §2.3). */
    transaction(fn: (tx: Transaction) => Promise<void>): Promise<void>;
}
export interface RelayOptions {
    /** polls the outbox with SKIP LOCKED and hands batches to publish */
    publish: (events: VertebralEvent[]) => Promise<void>;
    batchSize?: number;
    intervalMs?: number;
}
/** The outbox relay: claim → publish → mark published. Multiple relays are safe
 *  (FOR UPDATE SKIP LOCKED). Run as a setInterval in-process or a cron. */
export declare function relayOnce(client: PgClient, opts: RelayOptions): Promise<number>;
