import { describe, it, expect } from "vitest";
import { ActionRegistry, type ActionContext, type Actor } from "../src/index.js";

const actor: Actor = { kind: "agent", id: "agent1", viaUserId: "A12" };
const clerk: Actor = { kind: "user", id: "clerk1" };

function ctx(over: Partial<ActionContext> = {}): ActionContext {
  return {
    actor,
    permissions: ["vouchers:redeem"],
    audit: over.audit,
    ...over,
  };
}

const registry = new ActionRegistry();
registry.register<{ customerId: string }, { redeemed: string }>({
  name: "vouchers.redeem",
  permission: "vouchers:redeem",
  approval: { mode: "none" },
  run: async (args) => ({ redeemed: args.customerId }),
});

// a bulk action: gift vouchers to a resolved audience
registry.register<{ tag: string }, { gifted: number }>({
  name: "vouchers.giftByTag",
  permission: "vouchers:gift",
  bulk: { maxSubjects: 50 },
  plan: async (args) => ({
    subjects: args.tag === "vip" ? Array.from({ length: 120 }, (_, i) => `C${i}`) : ["C1", "C2"],
    summary: { voucherValue: 10 },
  }),
  run: async (args) => ({ gifted: args.tag === "vip" ? 120 : 2 }),
});

// a per-call approval action
registry.register({
  name: "tenants.suspend",
  permission: "platform:suspend",
  approval: { mode: "per-call" },
  run: async () => ({ suspended: true }),
});

describe("permission gate (agents are callers, not a side door)", () => {
  it("denies an actor without the permission — and audits the denial", async () => {
    const audits: string[] = [];
    await expect(
      registry.call("vouchers.redeem", { customerId: "C88" }, ctx({ permissions: ["other:thing"], audit: (a) => audits.push(a.decision) }))
    ).rejects.toThrow(/lacks permission/);
    expect(audits).toEqual(["denied"]);
  });

  it("grants when the bound user holds it — audit shows granted", async () => {
    const audits: string[] = [];
    const r = await registry.call<{ redeemed: string }>("vouchers.redeem", { customerId: "C88" }, ctx({ audit: (a) => audits.push(a.decision) }));
    expect(r.status).toBe("ok");
    expect(r.result!.redeemed).toBe("C88");
    expect(audits).toEqual(["granted"]);
  });

  it("toolsFor generates the agent tool list filtered by permissions", () => {
    const tools = registry.toolsFor(["vouchers:redeem"]);
    expect(tools.map((t) => t.name)).toEqual(["vouchers.redeem"]);
    expect(registry.toolsFor(["vouchers:redeem", "vouchers:gift", "platform:suspend"]).length).toBe(3);
  });
});

describe("bulk guard: dry-run is mandatory above the threshold", () => {
  it("vip (120 subjects > 50) without approval → awaiting-approval + real plan", async () => {
    const audits: string[] = [];
    const r = await registry.call<{ gifted: number }>("vouchers.giftByTag", { tag: "vip" }, ctx({ permissions: ["vouchers:redeem", "vouchers:gift"], audit: (a) => audits.push(a.decision) }));
    expect(r.status).toBe("awaiting-approval");
    expect(r.plan!.subjects).toHaveLength(120);
    expect(r.plan!.summary).toEqual({ voucherValue: 10 });
    expect(audits[0]).toBe("awaiting-approval");
  });

  it("with an approval grant it runs — audit records who approved", async () => {
    const audits: { decision: string; reason?: string }[] = [];
    const r = await registry.call<{ gifted: number }>(
      "vouchers.giftByTag",
      { tag: "vip" },
      ctx({ permissions: ["vouchers:redeem", "vouchers:gift"], approval: { approvedBy: clerk, requestId: "req1" }, audit: (a) => audits.push({ decision: a.decision, reason: a.reason }) })
    );
    expect(r.status).toBe("ok");
    expect(r.result!.gifted).toBe(120);
    expect(audits[audits.length - 1]).toMatchObject({ decision: "approved-run", reason: "approved by clerk1" });
  });

  it("dry-run computes the plan and writes nothing", async () => {
    const r = await registry.call<{ gifted: number }>("vouchers.giftByTag", { tag: "vip" }, ctx({ permissions: ["vouchers:redeem", "vouchers:gift"], dryRun: true }));
    expect(r.status).toBe("dry-run");
    expect(r.plan!.subjects).toHaveLength(120);
    expect(r.result).toBeUndefined();
  });

  it("small audience (2 ≤ 50) runs without approval", async () => {
    const r = await registry.call<{ gifted: number }>("vouchers.giftByTag", { tag: "regular" }, ctx({ permissions: ["vouchers:redeem", "vouchers:gift"] }));
    expect(r.status).toBe("ok");
  });
});

describe("per-call approval", () => {
  it("parks until an approval grant exists", async () => {
    const r1 = await registry.call("tenants.suspend", {}, ctx({ permissions: ["platform:suspend"] }));
    expect(r1.status).toBe("awaiting-approval");
    const r2 = await registry.call("tenants.suspend", {}, ctx({ permissions: ["platform:suspend"], approval: { approvedBy: clerk, requestId: "req2" } }));
    expect(r2.status).toBe("ok");
  });
});

describe("registry hygiene", () => {
  it("rejects duplicate registration (one catalogue, one definition)", () => {
    const reg = new ActionRegistry();
    const def = { name: "x.y", permission: "p", run: async () => 1 };
    reg.register(def);
    expect(() => reg.register(def)).toThrow(/already registered/);
  });
  it("rejects non-namespaced names", () => {
    const reg = new ActionRegistry();
    expect(() => reg.register({ name: "nope", permission: "p", run: async () => 1 })).toThrow(/namespaced/);
  });
  it("unregistered action calls fail loudly", async () => {
    await expect(registry.call("ghost.action", {}, ctx())).rejects.toThrow(/not registered/);
  });
});
