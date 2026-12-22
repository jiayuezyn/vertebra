/** Who caused a change. AI agents always carry `viaUserId` — the human whose
 *  permissions they act under (DESIGN.md §2.2, §4.4). */
export type Actor = {
    kind: "user";
    id: string;
} | {
    kind: "agent";
    id: string;
    viaUserId: string;
} | {
    kind: "rule";
    id: string;
} | {
    kind: "system";
};
/** Event payloads carry IDs ONLY — no names, emails, money values, no free text
 *  from the row (DESIGN.md §2.1). The type enforces it structurally: there is no
 *  field for anything else. */
export interface VertebralEvent<TIds extends Record<string, string> = Record<string, string>> {
    type: string;
    occurredAt: string;
    actor: Actor;
    subjectId: string;
    ids: TIds;
}
export type EventSubscriber = (event: VertebralEvent) => void | Promise<void>;
/** In-process bus. Channels and rules subscribe; nothing here is a durable queue —
 *  the outbox is the durability story (DESIGN.md §2.3). */
export declare class EventBus {
    private subscribers;
    on(eventType: string, fn: EventSubscriber): () => void;
    /** Delivers to exact-type subscribers and to `module.*` wildcard subscribers
     *  (channels subscribe by wildcard, e.g. `todos.*`). */
    publish(event: VertebralEvent): Promise<void>;
}
/** A transition's write effect, executed INSIDE the same transaction as the
 *  state change + outbox insert (DESIGN.md §2.3 — a state change without its
 *  event is a correctness bug). */
export interface SubjectWrite {
    subjectId: string;
    state: string;
    fields: Record<string, unknown>;
}
export interface Transaction {
    /** upsert the subject's state + fields within the transaction */
    write(write: SubjectWrite): void;
    /** enqueue an event; published on commit, discarded on rollback */
    outbox(event: VertebralEvent): void;
}
/** Storage is injected — vertebra does not own your database (DESIGN.md §8). */
export interface VertebralStore {
    /** read the subject's current state; null if it doesn't exist */
    getState(subjectId: string): Promise<string | null>;
    /** run fn atomically: everything inside commits, or nothing does */
    transaction(fn: (tx: Transaction) => Promise<void>): Promise<void>;
}
export interface TransitionDef {
    from: string | readonly string[];
    to: string;
}
export interface RelationDef {
    type: "belongsTo" | "hasMany" | "belongsToMany";
    module: string;
    fk: string;
}
export interface ModuleDef<S extends string = string> {
    name: string;
    states: readonly S[];
    transitions: Record<string, TransitionDef>;
    /** state-change name → event type (1:1, declared — DESIGN.md §1) */
    emit: Record<string, string>;
    relations?: Record<string, RelationDef>;
}
export interface VertebralModule<S extends string = string> {
    def: ModuleDef<S>;
    /** execute a named transition: validates against the state machine, runs the
     *  write inside one transaction with the outbox event. Publishing is the
     *  store's job (in-memory publishes on commit; the Postgres adapter's outbox
     *  relay publishes) — the transition must not publish twice. */
    transition(store: VertebralStore, actor: Actor, subjectId: string, name: string, 
    /** ids: what the EVENT carries (IDs only — enforced structurally, DESIGN §2.1);
     *  fields: everything else the write needs (never enters the event). */
    payload?: {
        ids?: Record<string, string>;
        fields?: Record<string, unknown>;
    }): Promise<VertebralEvent>;
    /** create a new subject in the module's first declared state; emits
     *  `<module>.created` in the same transaction. The only way a subject is born. */
    create(store: VertebralStore, actor: Actor, subjectId: string, payload?: {
        ids?: Record<string, string>;
        fields?: Record<string, unknown>;
    }): Promise<VertebralEvent>;
}
export declare function defineModule<S extends string>(def: ModuleDef<S>): VertebralModule<S>;
export interface RelationEdge {
    fromModule: string;
    toModule: string;
    type: RelationDef["type"];
    fk: string;
}
/** Flatten declared relations into an edge list (the graph you can draw). */
/** Cycle detection over declared belongsTo edges (a belongsTo cycle means two
 *  modules own each other's lifecycles — always a design bug). */
export declare function findRelationCycles(modules: VertebralModule[]): string[][];
export declare function inMemoryStore(opts?: {
    bus?: EventBus;
}): VertebralStore & {
    subjects: Map<string, {
        state: string;
        fields: Record<string, unknown>;
    }>;
    outbox: VertebralEvent[];
};
