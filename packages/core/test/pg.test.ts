import { describe, it, expect } from "vitest";
import { defineModule, EventBus, type VertebralStore } from "../src/index.js";
import { PgVertebralStore as PgStore, relayOnce } from "../src/pg/store.js";

// The Postgres adapter must mirror the in-memory semantics. This suite runs the
// SAME logic against a fake PgClient that records SQL, so the queries stay honest
// (right tables, right order: BEGIN → writes+outbox → COMMIT, ROLLBACK on failure)
// without a live database. A live-PG integration test is the follow-up.

function fakeClient() {
  const log: string[] = [];
  return {
    log,
    async query(sql: string) {
      log.push(sql.replace(/\s+/g, " ").trim());
      return { rows: [] };
    },
  };
}

const vouchers = defineModule({
  name: "vouchers",
  states: ["DRAFT", "ACTIVE", "REDEEMED"] as const,
  transitions: {
    ISSUE: { from: "DRAFT", to: "ACTIVE" },
    redeem: { from: "ACTIVE", to: "REDEEMED" },
  },
  emit: { ISSUE: "vouchers.issued", redeem: "vouchers.redeemed" },
});

describe("PgVertebralStore SQL shape", () => {
  it("BEGIN → state upsert + outbox insert → COMMIT, in one transaction", async () => {
    const client = fakeClient();
    const store = new PgStore(client as never, "vouchers");
    await store.transaction(async (tx) => {
      tx.write({ subjectId: "V123", state: "ACTIVE", fields: {} });
      tx.outbox({ type: "voucher.issued", occurredAt: "t", actor: { kind: "user", id: "c" }, subjectId: "V123", ids: { subjectId: "V123" } });
    });
    expect(client.log[0]).toBe("BEGIN");
    expect(client.log.some((s) => s.includes("INSERT INTO vertebral_subjects"))).toBe(true);
    expect(client.log.some((s) => s.includes("INSERT INTO vertebral_outbox"))).toBe(true);
    expect(client.log[client.log.length - 1]).toBe("COMMIT");
  });

  it("a failure inside fn rolls back and re-throws — outbox row discarded with the write", async () => {
    const client = fakeClient();
    const store = new PgStore(client as never, "vouchers");
    await expect(
      store.transaction(async (tx) => {
        tx.write({ subjectId: "V123", state: "ACTIVE", fields: {} });
        tx.outbox({ type: "voucher.issued", occurredAt: "t", actor: { kind: "user", id: "c" }, subjectId: "V123", ids: {} });
        throw new Error("domain logic failed");
      }),
    ).rejects.toThrow("domain logic failed");
    expect(client.log).toContain("ROLLBACK");
    expect(client.log).not.toContain("COMMIT");
  });

  it("nested transactions are rejected (one tx per store call)", async () => {
    const client = fakeClient();
    (client as any).__inTx = true;
    const store = new PgStore(client as never, "vouchers");
    await expect(store.transaction(async () => {})).rejects.toThrow(/nested/);
  });
});

describe("relay", () => {
  it("publishes claimed batches and marks them published", async () => {
    const published: unknown[][] = [];
    const rows = [{ event_type: "voucher.redeemed", occurred_at: new Date(), actor: {}, subject_id: "V1", ids: {} }];
    const client = {
      async query(sql: string) {
        if (sql.includes("SELECT")) return { rows };
        if (sql.includes("UPDATE")) return { rows: [] };
        return { rows: [] };
      },
    };
    const n = await relayOnce(client as never, { publish: async (evs) => published.push(evs) });
    expect(n).toBe(1);
    expect(published[0][0].type).toBe("voucher.redeemed");
  });
});

describe("core is adapter-agnostic", () => {
  it("any VertebralStore implementation drives the same module transitions", async () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("vouchers.issued", (e) => seen.push(e.type));
    const store: VertebralStore = {
      async getState() { return "DRAFT"; },
      // like the in-memory store: publish on commit (publishing is the store's job)
      async transaction(fn) {
        const events: any[] = [];
        await fn({ write: () => {}, outbox: (e) => events.push(e) });
        for (const e of events) await bus.publish(e);
      },
    };
    await vouchers.transition(store, bus, { kind: "user", id: "c" }, "V1", "ISSUE");
    expect(seen).toEqual(["vouchers.issued"]);
  });
});
