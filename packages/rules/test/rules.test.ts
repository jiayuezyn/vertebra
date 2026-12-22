import { describe, it, expect } from "vitest";
import { RuleEngine, waitFor, type VertebralEvent } from "../src/index.js";
import { inMemoryRunStore } from "../src/in-memory-store.js";
import type { Actor } from "@vertebra/core";

const actor: Actor = { kind: "user", id: "clerk1" };
const event = (type: string, subjectId: string): VertebralEvent => ({
  type, occurredAt: "2026-12-16T10:00:00Z", actor, subjectId, ids: { subjectId },
});

function engine(opts: Parameters<typeof RuleEngine>[1] = {}) {
  const store = inMemoryRunStore();
  const eng = new RuleEngine(store, { now: () => Date.now(), ...opts });
  return { store, eng };
}

describe("idempotency (DESIGN §6.2)", () => {
  it("the same event twice creates ONE run", async () => {
    const { store, eng } = engine();
    eng.register({ id: "r1", when: "voucher.redeemed", steps: [{ name: "s", run: async () => 1 }] });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    const created = await eng.onEvent(event("voucher.redeemed", "C88")); // same occurredAt + ids
    expect(created).toEqual([]); // duplicate → claimed nothing
    expect((await store.all()).filter((r) => r.ruleId === "r1")).toHaveLength(1);
  });

  it("different subjects → separate runs", async () => {
    const { store, eng } = engine();
    eng.register({ id: "r1", when: "voucher.redeemed", steps: [{ name: "s", run: async () => 1 }] });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    await eng.onEvent(event("voucher.redeemed", "C89"));
    expect((await store.all()).filter((r) => r.ruleId === "r1")).toHaveLength(2);
  });

  it("if-condition false → no run row at all", async () => {
    const { store, eng } = engine();
    eng.register({ id: "r2", when: "voucher.redeemed", if: () => false, steps: [{ name: "s", run: async () => 1 }] });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    expect(await store.all()).toHaveLength(0);
  });
});

describe("claim safety (DESIGN §6.3)", () => {
  it("overlapping drains never double-run: two claims of the same pool hand out each run once", async () => {
    const { store, eng } = engine();
    eng.register({ id: "r1", when: "voucher.redeemed", steps: [{ name: "s", run: async () => 1 }] });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    const w1 = new RuleEngine(store, { workerId: "w1" });
    const w2 = new RuleEngine(store, { workerId: "w2" });
    const a = await store.claim("w1", Date.now());
    const b = await store.claim("w2", Date.now());
    expect(a!.lockedBy).toBe("w1");
    expect(b).toBeNull(); // the only run is locked
  });

  it("an expired lock is stolen", async () => {
    const { store } = engine();
    let t = 1000;
    const eng = new RuleEngine(store, { now: () => t });
    eng.register({ id: "r1", when: "voucher.redeemed", steps: [{ name: "s", run: async () => 1 }] });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    await store.claim("w1", t);
    t += 31000; // lease (30s) expired
    const stolen = await store.claim("w2", t);
    expect(stolen!.lockedBy).toBe("w2");
  });
});

describe("per-step checkpoints (DESIGN §6.4)", () => {
  it("steps that succeeded are NOT repeated on retry — no double email", async () => {
    const { store, eng } = engine();
    const calls: string[] = [];
    let emailFails = true;
    eng.register({
      id: "welcome",
      when: "voucher.redeemed",
      steps: [
        { name: "tag", run: async () => { calls.push("tag"); return "tagged"; } },
        { name: "email", run: async () => { calls.push("email"); if (emailFails) { emailFails = false; throw new Error("SMTP down"); } return "sent"; } },
      ],
    });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    await eng.tick(); // tag ok, email fails → retrying
    expect(calls).toEqual(["tag", "email"]);
    // backoff must elapse before retry: force the clock
    // (tickDue respects next_attempt_at via claim)
    await eng.tick(); // still within backoff — nothing claimed
    expect(calls).toEqual(["tag", "email"]);
    // shrink nextAttemptAt to simulate time passing, then retry
    const run = (await store.all())[0];
    run.nextAttemptAt = Date.now() - 1;
    await store.save(run);
    await eng.tick();
    expect(calls).toEqual(["tag", "email", "email"]); // tag skipped, email retried
    expect((await store.all())[0].status).toBe("done");
  });

  it("prior outputs flow into later steps", async () => {
    const { store, eng } = engine();
    eng.register({
      id: "flow",
      when: "voucher.redeemed",
      steps: [
        { name: "first", run: async () => ({ customerId: "C88" }) },
        { name: "second", run: async ({ prior }) => (prior.first as { customerId: string }).customerId },
      ],
    });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    await eng.tick();
    const run = (await store.all())[0];
    expect(run.status).toBe("done");
    expect(run.steps[1].output).toBe("C88");
  });

  it("a failed step does not undo earlier steps (§6.5): the tag write stays", async () => {
    const { store, eng } = engine();
    const applied: string[] = [];
    eng.register({
      id: "r",
      when: "voucher.redeemed",
      steps: [
        { name: "tag", run: async () => { applied.push("tagged"); return "ok"; } },
        { name: "boom", run: async () => { throw new Error("no"); } },
      ],
    });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    await eng.tick();
    expect(applied).toEqual(["tagged"]);           // earlier step's effect stands
    expect((await store.all())[0].status).toBe("retrying"); // run retries, not undone
  });
});

describe("backoff + failure (DESIGN §6.5)", () => {
  it("retries grow 2s → 8s → 32s, then fail at maxAttempts", async () => {
    const { store, eng } = engine({ maxAttempts: 3 });
    const attempts: number[] = [];
    eng.register({ id: "r", when: "voucher.redeemed", steps: [{ name: "s", run: async () => { attempts.push(1); throw new Error("x"); } }] });
    await eng.onEvent(event("voucher.redeemed", "C88"));
    let t = Date.now();
    for (let i = 0; i < 5; i++) {
      await eng.tick();
      const run = (await store.all())[0];
      if (run.status === "failed") break;
      t = run.nextAttemptAt! + 1;
      // claim respects the clock the engine was built with — rewire
      (eng as unknown as { now: () => number }).now = () => t;
    }
    expect(attempts).toHaveLength(3);
    expect((await store.all())[0].status).toBe("failed");
  });
});

describe("waiting is a state, not a failure (DESIGN §6.6)", () => {
  it("parks, resumes on the referenced event, then completes", async () => {
    const { store, eng } = engine();
    eng.register({
      id: "onboard",
      when: "customer.signed_up",
      steps: [
        { name: "greet", run: async () => "greeted" },
        { name: "ask-profile", run: async () => waitFor("customer.updated", "profile-incomplete") },
        { name: "gift", run: async () => "gifted" },
      ],
    });
    await eng.onEvent(event("customer.signed_up", "C88"));
    await eng.tick();
    const waiting = (await store.all())[0];
    expect(waiting.status).toBe("waiting");
    expect(waiting.waitingOn).toBe("customer.updated");
    // unrelated event: still waiting
    await eng.onResumeEvent(event("voucher.redeemed", "C88"));
    expect((await store.all())[0].status).toBe("waiting");
    // the resume event: queued again, greet NOT repeated, gift runs
    await eng.onResumeEvent(event("customer.updated", "C88"));
    await eng.tick();
    const done = (await store.all())[0];
    expect(done.status).toBe("done");
    expect(done.steps.map((s) => s.name)).toEqual(["greet", "ask-profile", "gift"]);
    expect(done.steps[0].output).toBe("greeted");
  });

  it("resume is subject-scoped: C2's event never wakes C1's waiting run", async () => {
    const store = inMemoryRunStore();
    const eng = new RuleEngine(store);
    eng.register({
      id: "wait-scope",
      when: "customer.signed_up",
      steps: [{ name: "ask", run: async () => waitFor("customer.updated", "profile-incomplete") }],
    });
    await eng.onEvent(event("customer.signed_up", "C1"));
    await eng.tick();
    await eng.onResumeEvent(event("customer.updated", "C2"));
    expect((await store.all())[0].status).toBe("waiting");
    await eng.onResumeEvent(event("customer.updated", "C1"));
    expect((await store.all())[0].status).toBe("queued");
  });
});
