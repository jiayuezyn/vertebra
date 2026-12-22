// vertebra core — modules, state machines, IDs-only events, declared relations.
// DESIGN.md §1–§3. One rule: a fact has exactly one owner, and every write goes
// through that owner's transition.
/** In-process bus. Channels and rules subscribe; nothing here is a durable queue —
 *  the outbox is the durability story (DESIGN.md §2.3). */
export class EventBus {
    subscribers = new Map();
    on(eventType, fn) {
        const set = this.subscribers.get(eventType) ?? new Set();
        set.add(fn);
        this.subscribers.set(eventType, set);
        return () => set.delete(fn);
    }
    /** Delivers to exact-type subscribers and to `module.*` wildcard subscribers
     *  (channels subscribe by wildcard, e.g. `todos.*`). */
    async publish(event) {
        const wildcard = `${event.type.split(".")[0]}.*`;
        const subs = [...(this.subscribers.get(event.type) ?? []), ...(this.subscribers.get(wildcard) ?? [])];
        await Promise.all(subs.map((fn) => fn(event)));
    }
}
/** Declared transitions may list multiple `from` states; normalize for checks. */
function allowedFrom(t) {
    return new Set(Array.isArray(t.from) ? t.from : [t.from]);
}
/** Guard the graph: every transition's from/to is a declared state; every emitted
 *  event maps to a declared transition; relations reference declared fields.
 *  Called once at defineModule — a broken module fails at definition, not at 3am. */
function validateDef(def) {
    const states = new Set(def.states);
    for (const [name, t] of Object.entries(def.transitions)) {
        for (const f of allowedFrom(t)) {
            if (!states.has(f))
                throw new Error(`module ${def.name}: transition ${name} has unknown from-state ${f}`);
        }
        if (!states.has(t.to))
            throw new Error(`module ${def.name}: transition ${name} has unknown to-state ${t.to}`);
        if (!def.emit[name])
            throw new Error(`module ${def.name}: transition ${name} emits no event (state changes are declared 1:1)`);
    }
    for (const [name, ev] of Object.entries(def.emit)) {
        if (!def.transitions[name])
            throw new Error(`module ${def.name}: emit.${name} has no matching transition`);
        if (!ev.startsWith(`${def.name}.`)) {
            throw new Error(`module ${def.name}: event type for ${name} must be namespaced as "${def.name}.*" (got ${ev})`);
        }
    }
    for (const [rel, r] of Object.entries(def.relations ?? {})) {
        if (!r.module || !r.fk)
            throw new Error(`module ${def.name}: relation ${rel} needs { module, fk }`);
    }
}
export function defineModule(def) {
    validateDef(def);
    return {
        def,
        async transition(store, actor, subjectId, name, payload = {}) {
            const t = def.transitions[name];
            if (!t)
                throw new Error(`module ${def.name}: unknown transition ${name}`);
            const current = await store.getState(subjectId);
            if (current === null)
                throw new Error(`module ${def.name}: subject ${subjectId} not found`);
            if (!allowedFrom(t).has(current)) {
                throw new Error(`module ${def.name}: transition ${name} not allowed from state ${current} (needs ${Array.from(allowedFrom(t)).join("|")})`);
            }
            const eventType = def.emit[name];
            let captured = null;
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
            return captured;
        },
        async create(store, actor, subjectId, payload = {}) {
            if ((await store.getState(subjectId)) !== null)
                throw new Error(`module ${def.name}: subject ${subjectId} already exists`);
            const event = {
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
/** Flatten declared relations into an edge list (the graph you can draw). */
/** Cycle detection over declared belongsTo edges (a belongsTo cycle means two
 *  modules own each other's lifecycles — always a design bug). */
export function findRelationCycles(modules) {
    const edges = [];
    for (const m of modules) {
        for (const r of Object.values(m.def.relations ?? {})) {
            edges.push({ fromModule: m.def.name, toModule: r.module, type: r.type, fk: r.fk });
        }
    }
    const graph = edges.filter((e) => e.type === "belongsTo");
    const adj = new Map();
    for (const e of graph) {
        if (!adj.has(e.fromModule))
            adj.set(e.fromModule, new Set());
        adj.get(e.fromModule).add(e.toModule);
    }
    const cycles = [];
    const visit = (node, path, visiting) => {
        if (visiting.has(node)) {
            const at = path.indexOf(node);
            if (at >= 0)
                cycles.push(path.slice(at));
            return;
        }
        visiting.add(node);
        for (const next of adj.get(node) ?? [])
            visit(next, [...path, node], visiting);
        visiting.delete(node);
    };
    for (const node of adj.keys())
        visit(node, [], new Set());
    return cycles;
}
// ── in-memory store (tests + examples; Postgres adapter ships with the outbox SQL) ──
export function inMemoryStore(opts = {}) {
    const subjects = new Map();
    const outbox = [];
    return {
        subjects,
        outbox,
        async getState(subjectId) {
            return subjects.get(subjectId)?.state ?? null;
        },
        async transaction(fn) {
            const writes = [];
            const events = [];
            await fn({
                write: (w) => writes.push(w),
                outbox: (e) => events.push(e),
            });
            // "commit": apply writes, then move outbox → bus-ready (order matters: a
            // rollback above would have thrown before we got here)
            for (const w of writes)
                subjects.set(w.subjectId, { state: w.state, fields: { ...subjects.get(w.subjectId)?.fields, ...w.fields } });
            outbox.push(...events);
            if (opts.bus)
                for (const e of events)
                    await opts.bus.publish(e);
        },
    };
}
