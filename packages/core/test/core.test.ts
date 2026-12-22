import { describe, it, expect, vi } from "vitest";
import {
  defineModule,
  EventBus,
  inMemoryStore,
  findRelationCycles,
  type VertebralModule,
} from "../src/index.js";

const vouchers = defineModule({
  name: "vouchers",
  states: ["DRAFT", "ACTIVE", "REDEEMED", "VOID"] as const,
  transitions: {
    ISSUE: { from: "DRAFT", to: "ACTIVE" },
    redeem: { from: "ACTIVE", to: "REDEEMED" },
    void: { from: ["ACTIVE", "REDEEMED"], to: "VOID" },
  },
  emit: {
    ISSUE: "vouchers.issued",
    redeem: "vouchers.redeemed",
    void: "vouchers.voided",
  },
  relations: {
    customer: { type: "belongsTo", module: "customers", fk: "customerId" },
  },
});

// fresh store+bus per test — outbox/bus state must never leak between tests
function fresh() {
  const bus = new EventBus();
  const store = inMemoryStore({ bus });
  const seed = async (id: string) => {
    store.subjects.set(id, { state: "DRAFT", fields: {} }); // the module created it in DRAFT earlier
    await vouchers.transition(store, { kind: "user", id: "clerk1" }, id, "ISSUE");
  };
  return { bus, store, seed };
}

// ── state machine (DESIGN.md §1) ──

describe("state machine", () => {
  it("transitions only along declared edges", async () => {
    const { store, bus, seed } = fresh();
    await seed("v1");
    const ev = await vouchers.transition(store, { kind: "user", id: "clerk1" }, "v1", "redeem", { customerId: "C88" });
    expect(ev.type).toBe("vouchers.redeemed");
    expect(store.subjects.get("v1")!.state).toBe("REDEEMED");
  });

  it("rejects a transition from an undeclared from-state", async () => {
    const { store, bus, seed } = fresh();
    await seed("v2");
    // a fresh DRAFT subject: redeem is DRAFT → REDEEMED, which no edge declares
    store.subjects.set("v2-draft", { state: "DRAFT", fields: {} });
    await expect(
      vouchers.transition(store, { kind: "user", id: "c" }, "v2-draft", "redeem", {})
    ).rejects.toThrow(/not allowed from state DRAFT/);
    // and the state is untouched (write rejected before the transaction)
    expect(store.subjects.get("v2-draft")!.state).toBe("DRAFT");
  });

  it("rejects unknown transitions and missing subjects", async () => {
    const { store, bus, seed } = fresh();
    await seed("v3");
    await expect(vouchers.transition(store, { kind: "user", id: "c" }, "v3", "explode")).rejects.toThrow(/unknown transition/);
    await expect(vouchers.transition(store, { kind: "user", id: "c" }, "nope", "ISSUE")).rejects.toThrow(/not found/);
  });

  it("module definition itself fails fast on broken graphs", () => {
    expect(() =>
      defineModule({
        name: "bad",
        states: ["A"] as const,
        transitions: { go: { from: "A", to: "Z" } }, // Z not declared
        emit: { go: "bad.gone" },
      })
    ).toThrow(/unknown to-state Z/);

    expect(() =>
      defineModule({
        name: "bad2",
        states: ["A", "B"] as const,
        transitions: { go: { from: "A", to: "B" } }, // emits nothing
        emit: {},
      })
    ).toThrow(/emits no event/);
  });
});

// ── events: IDs only + outbox atomicity (DESIGN.md §2) ──

describe("events", () => {
  it("events carry ids only — the payload has no field that could hold PII", async () => {
    const { store, bus, seed } = fresh();
    await seed("v4");
    const ev = await vouchers.transition(store, { kind: "agent", id: "agent1", viaUserId: "A12" }, "v4", "redeem", { ids: { customerId: "C88" }, fields: { note: "birthday party for Jane" } });
    expect(ev.actor).toEqual({ kind: "agent", id: "agent1", viaUserId: "A12" });
    expect(JSON.stringify(ev.ids)).toContain("C88");
    // free text was dropped at the boundary — structural (ids are whitelisted), not by convention
    expect(JSON.stringify(ev.ids)).not.toContain("Jane");
    // …and it still reached the write, so nothing was lost to the caller
    expect(JSON.stringify(store.subjects.get("v4")!.fields)).toContain("Jane");
  });

  it("outbox insert and state write commit together; subscriber sees it after commit", async () => {
    const { store, bus, seed } = fresh();
    const spy = vi.fn();
    bus.on("vouchers.redeemed", spy);
    await seed("v5");
    await vouchers.transition(store, { kind: "user", id: "c" }, "v5", "redeem", { ids: { customerId: "C88" } });
    expect(store.outbox).toHaveLength(2); // ISSUE + REDEEMED, both durable
    expect(store.outbox[1].type).toBe("vouchers.redeemed");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(1); // the store publishes on commit — the transition must not double-publish
    expect(spy.mock.calls[0][0].ids.customerId).toBe("C88");
  });

  it("a failed transition enqueues nothing (rollback discards the outbox row)", async () => {
    const { store, bus } = fresh();
    const before = store.outbox.length;
    await expect(
      vouchers.transition(store, { kind: "user", id: "c" }, "v-missing", "redeem")
    ).rejects.toThrow();
    expect(store.outbox.length).toBe(before);
  });
});

// ── relations (DESIGN.md §3) ──

describe("relations", () => {
  const customers = defineModule({
    name: "customers",
    states: ["ACTIVE", "ARCHIVED"] as const,
    transitions: { archive: { from: "ACTIVE", to: "ARCHIVED" } },
    emit: { archive: "customers.archived" },
  });

  it("the graph is data — draw it", () => {
    const modules: VertebralModule[] = [vouchers, customers];
    const cycles = findRelationCycles(modules);
    expect(cycles).toHaveLength(0);
  });

  it("detects a belongsTo cycle (two modules owning each other's lifecycle)", () => {
    const a = defineModule({ name: "a", states: ["S"] as const, transitions: {}, emit: {}, relations: { b: { type: "belongsTo", module: "b", fk: "bId" } } });
    const b = defineModule({ name: "b", states: ["S"] as const, transitions: {}, emit: {}, relations: { a: { type: "belongsTo", module: "a", fk: "aId" } } });
    expect(findRelationCycles([a, b]).length).toBeGreaterThan(0);
  });

  it("event types are namespaced per module (no cross-module identity confusion)", () => {
    expect(() =>
      defineModule({ name: "c", states: ["A", "B"] as const, transitions: { go: { from: "A", to: "B" } }, emit: { go: "someoneelse.didit" } })
    ).toThrow(/namespaced/);
  });
});

describe("EventBus wildcard", () => {
  it("delivers to exact and module.* subscribers, not to other modules", async () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("vouchers.redeemed", () => { seen.push("exact"); });
    bus.on("vouchers.*", () => { seen.push("wildcard"); });
    bus.on("customers.*", () => { seen.push("other"); });
    await bus.publish({ type: "vouchers.redeemed", occurredAt: "t", actor: { kind: "system" }, subjectId: "V1", ids: {} });
    expect(seen.sort()).toEqual(["exact", "wildcard"]);
  });
});

describe("create", () => {
  it("births a subject in the first state with a created event; never twice", async () => {
    const bus = new EventBus();
    const store = inMemoryStore({ bus });
    const seen: string[] = [];
    bus.on("vouchers.created", (e) => { seen.push(e.subjectId); });
    await vouchers.create(store, { kind: "system" }, "V9", { fields: { note: "secret text" } });
    expect(await store.getState("V9")).toBe("DRAFT");
    expect(seen).toEqual(["V9"]);
    expect(JSON.stringify(store.outbox)).not.toContain("secret text");
    await expect(vouchers.create(store, { kind: "system" }, "V9")).rejects.toThrow(/already exists/);
  });
});
