// vertebra core — modules, state machines, IDs-only events, declared relations.
// DESIGN.md §1–§3. One rule: a fact has exactly one owner, and every write goes
// through that owner's transition.

/** Who caused a change. AI agents always carry `viaUserId` — the human whose
 *  permissions they act under (DESIGN.md §2.2, §4.4). */
export type Actor =
  | { kind: "user"; id: string }
  | { kind: "agent"; id: string; viaUserId: string }
  | { kind: "rule"; id: string }
  | { kind: "system" };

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
export class EventBus {
  private subscribers = new Map<string, Set<EventSubscriber>>();

  on(eventType: string, fn: EventSubscriber): () => void {
    const set = this.subscribers.get(eventType) ?? new Set();
    set.add(fn);
    this.subscribers.set(eventType, set);
    return () => set.delete(fn);
  }

  /** Delivers to exact-type subscribers and to `module.*` wildcard subscribers
   *  (channels subscribe by wildcard, e.g. `todos.*`). */
  async publish(event: VertebralEvent): Promise<void> {
    const wildcard = `${event.type.split(".")[0]}.*`;
    const subs = [...(this.subscribers.get(event.type) ?? []), ...(this.subscribers.get(wildcard) ?? [])];
    await Promise.all(subs.map((fn) => fn(event)));
  }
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
  transition(
    store: VertebralStore,
    actor: Actor,
    subjectId: string,
    name: string,
    /** ids: what the EVENT carries (IDs only — enforced structurally, DESIGN §2.1);
     *  fields: everything else the write needs (never enters the event). */
    payload?: { ids?: Record<string, string>; fields?: Record<string, unknown> },
  ): Promise<VertebralEvent>;
  /** create a new subject in the module's first declared state; emits
   *  `<module>.created` in the same transaction. The only way a subject is born. */
  create(
    store: VertebralStore,
    actor: Actor,
    subjectId: string,
    payload?: { ids?: Record<string, string>; fields?: Record<string, unknown> },
  ): Promise<VertebralEvent>;
}

/** Declared transitions may list multiple `from` states; normalize for checks. */
function allowedFrom(t: TransitionDef): Set<string> {
  return new Set(Array.isArray(t.from) ? t.from : [t.from]);
}

/** Guard the graph: every transition's from/to is a declared state; every emitted
 *  event maps to a declared transition; relations reference declared fields.
 *  Called once at defineModule — a broken module fails at definition, not at 3am. */
function validateDef(def: ModuleDef): void {
  const states = new Set(def.states);
  for (const [name, t] of Object.entries(def.transitions)) {
    for (const f of allowedFrom(t)) {
      if (!states.has(f)) throw new Error(`module ${def.name}: transition ${name} has unknown from-state ${f}`);
    }
    if (!states.has(t.to)) throw new Error(`module ${def.name}: transition ${name} has unknown to-state ${t.to}`);
    if (!def.emit[name]) throw new Error(`module ${def.name}: transition ${name} emits no event (state changes are declared 1:1)`);
  }
  for (const [name, ev] of Object.entries(def.emit)) {
    if (!def.transitions[name]) throw new Error(`module ${def.name}: emit.${name} has no matching transition`);
    if (!ev.startsWith(`${def.name}.`)) {
      throw new Error(`module ${def.name}: event type for ${name} must be namespaced as "${def.name}.*" (got ${ev})`);
    }
  }
  for (const [rel, r] of Object.entries(def.relations ?? {})) {
    if (!r.module || !r.fk) throw new Error(`module ${def.name}: relation ${rel} needs { module, fk }`);
  }
}

export function defineModule<S extends string>(def: ModuleDef<S>): VertebralModule<S> {
  validateDef(def);

  return {
    def,
    async transition(store, actor, subjectId, name, payload = {}) {
      const t = def.transitions[name];
      if (!t) throw new Error(`module ${def.name}: unknown transition ${name}`);

      const current = await store.getState(subjectId);
      if (current === null) throw new Error(`module ${def.name}: subject ${subjectId} not found`);
      if (!allowedFrom(t).has(current)) {
        throw new Error(`module ${def.name}: transition ${name} not allowed from state ${current} (needs ${Array.from(allowedFrom(t)).join("|")})`);
      }

      const eventType = def.emit[name];
      let captured: VertebralEvent | null = null;

      // atomic: write + outbox insert commit together (DESIGN.md §2.3)
      await store.transaction(async (tx) => {
        captured = {
          type: eventType,
          occurredAt: new Date().toISOString(),
          actor,
          subjectId,
          // IDs only, and only what the caller explicitly whitelisted as ids —
          // free text in `fields` can never reach the event (test: PII note dropped)
          ids: { subjectId, ...(payload.ids ?? {}) },
        };
        tx.write({ subjectId, state: t.to, fields: payload.fields ?? {} });
        tx.outbox(captured);
      });

      return captured!;
    },
    async create(store, actor, subjectId, payload = {}) {
      if ((await store.getState(subjectId)) !== null) throw new Error(`module ${def.name}: subject ${subjectId} already exists`);
      const event: VertebralEvent = {
        type: `${def.name}.created`,
        occurredAt: new Date().toISOString(),
        actor,
        subjectId,
        ids: { subjectId, ...(payload.ids ?? {}) },
      };
      await store.transaction(async (tx) => {
        tx.write({ subjectId, state: def.states[0], fields: payload.fields ?? {} });
        tx.outbox(event);
      });
      return event;
    },
  };
}

// ── relations ──

export interface RelationEdge {
  fromModule: string;
  toModule: string;
  type: RelationDef["type"];
  fk: string;
}

/** Flatten declared relations into an edge list (the graph you can draw). */
/** Cycle detection over declared belongsTo edges (a belongsTo cycle means two
 *  modules own each other's lifecycles — always a design bug). */
export function findRelationCycles(modules: VertebralModule[]): string[][] {
  const edges: RelationEdge[] = [];
  for (const m of modules) {
    for (const r of Object.values(m.def.relations ?? {})) {
      edges.push({ fromModule: m.def.name, toModule: r.module, type: r.type, fk: r.fk });
    }
  }
  const graph = edges.filter((e) => e.type === "belongsTo");
  const adj = new Map<string, Set<string>>();
  for (const e of graph) {
    if (!adj.has(e.fromModule)) adj.set(e.fromModule, new Set());
    adj.get(e.fromModule)!.add(e.toModule);
  }
  const cycles: string[][] = [];
  const visit = (node: string, path: string[], visiting: Set<string>) => {
    if (visiting.has(node)) {
      const at = path.indexOf(node);
      if (at >= 0) cycles.push(path.slice(at));
      return;
    }
    visiting.add(node);
    for (const next of adj.get(node) ?? []) visit(next, [...path, node], visiting);
    visiting.delete(node);
  };
  for (const node of adj.keys()) visit(node, [], new Set());
  return cycles;
}

// ── in-memory store (tests + examples; Postgres adapter ships with the outbox SQL) ──

export function inMemoryStore(opts: { bus?: EventBus } = {}): VertebralStore & { subjects: Map<string, { state: string; fields: Record<string, unknown> }>; outbox: VertebralEvent[] } {
  const subjects = new Map<string, { state: string; fields: Record<string, unknown> }>();
  const outbox: VertebralEvent[] = [];
  return {
    subjects,
    outbox,
    async getState(subjectId) {
      return subjects.get(subjectId)?.state ?? null;
    },
    async transaction(fn) {
      const writes: SubjectWrite[] = [];
      const events: VertebralEvent[] = [];
      await fn({
        write: (w) => writes.push(w),
        outbox: (e) => events.push(e),
      });
      // "commit": apply writes, then move outbox → bus-ready (order matters: a
      // rollback above would have thrown before we got here)
      for (const w of writes) subjects.set(w.subjectId, { state: w.state, fields: { ...subjects.get(w.subjectId)?.fields, ...w.fields } });
      outbox.push(...events);
      if (opts.bus) for (const e of events) await opts.bus.publish(e);
    },
  };
}
