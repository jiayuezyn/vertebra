/**
 * examples/todo-app — the smallest app that exercises all five vertebra packages.
 * One module (todos), one action registry with bulk guard, one rule with a waiting
 * step, one channel, one audit sink. Run: pnpm exec tsx todo-app.ts (from this folder)
 */
import {
  defineModule, EventBus, inMemoryStore, findRelationCycles, type VertebralModule,
} from "@vertebra/core";
import { ActionRegistry, type ActionContext } from "@vertebra/actions";
import { RuleEngine, inMemoryRunStore, waitFor } from "@vertebra/rules";
import { InMemoryAuditSink, maskFields } from "@vertebra/audit";
import { ChannelHub } from "@vertebra/channels";

// ── 1. the module: states + transitions declared, events 1:1, IDs only ──
const todos: VertebralModule = defineModule({
  name: "todos",
  states: ["OPEN", "DONE", "ARCHIVED"] as const,
  transitions: {
    add:      { from: "OPEN", to: "OPEN" },
    complete: { from: "OPEN", to: "DONE" },
    archive:  { from: "DONE", to: "ARCHIVED" },
  },
  emit: {
    add:      "todos.added",
    complete: "todos.completed",
    archive:  "todos.archived",
  },
  relations: { owner: { type: "belongsTo", module: "users", fk: "ownerId" } },
});

// ── wiring first: stores + bus (everything below subscribes to these) ──
const bus = new EventBus();
const store = inMemoryStore({ bus });
const runStore = inMemoryRunStore();
const auditSink = new InMemoryAuditSink();

// ── 2. action registry: the ONE path UI/API/rules/agents all take ──
const registry = new ActionRegistry();
const ctx = {
  actor: { kind: "user", id: "clerk1" } as Actor,
  permissions: ["todos:write", "todos:archive"],
  audit: (e) => auditSink.append({ ...e, subject: e.action }),
};

registry.register<{ title: string; ownerId: string }, { id: string }>({
  name: "todos.add",
  permission: "todos:write",
  run: async (args, c) => {
    const id = `T${Math.random().toString(36).slice(2, 8)}`;
    // creation: the row starts OPEN, then the declared transition records it
    (store as any).subjects.set(id, { state: "OPEN", fields: {} });
    await todos.transition(store, bus, c.actor, id, "add", { ids: { ownerId: args.ownerId }, fields: { title: args.title } });
    return { id };
  },
});

registry.register<{ todoIds: string }, { archived: string[] }>({
  name: "todos.bulkArchive",
  permission: "todos:archive",
  bulk: { maxSubjects: 2 },                     // > 2 → dry-run + approval mandatory
  plan: async (args) => ({ subjects: args.todoIds.split(","), summary: { operation: "archive" } }),
  run: async (args, c) => {
    const archived: string[] = [];
    for (const id of args.todoIds.split(",")) {
      await todos.transition(store, bus, c.actor, id, "archive", {});
      archived.push(id);
    }
    return { archived };
  },
});

// ── 3. rules: when event → if condition → do steps ──
const engine = new RuleEngine(runStore, { workerId: "demo-worker" });
engine.register({
  id: "celebrate-completion",
  when: "todos.completed",
  if: (e) => e.ids.subjectId.startsWith("T"),
  steps: [
    { name: "notify", run: async ({ event }) => `notified about ${event.ids.subjectId}` },
    {
      name: "review-then-archive",
      // a step can park the run: waiting is a state, not a failure (DESIGN §6.6)
      run: async () => waitFor("todos.approved", "awaiting-owner-approval"),
    },
  ],
});

// ── 4. channels: they alert, they never block ──
const hub = new ChannelHub(bus, auditSink);
hub.subscribe(
  {
    name: "slack",
    render: async (e) => ({ text: `[demo-slack] ${e.type} on ${e.subjectId}`, recipients: ["#ops"] }),
    send: async (text) => { console.log("  slack →", text); return { ok: true }; },
  },
  ["todos.*"],
);

// ── demo run ──
async function main() {
  console.log("─ add (through the action registry) ─");
  const added = await registry.call<{ id: string }>("todos.add", { title: "ship vertebra v0.1", ownerId: "U1" }, ctx);
  console.log("  added:", added.result!.id);

  console.log("─ permission gate: a caller without the permission is denied + audited ─");
  try {
    await registry.call("todos.add", { title: "nope", ownerId: "U1" }, { ...ctx, permissions: ["something:else"] });
  } catch (e) {
    console.log("  denied:", (e as Error).message);
  }

  console.log("─ complete (emits todos.completed → rule fires → slack alerts) ─");
  await todos.transition(store, bus, ctx.actor, added.result!.id, "complete", { ids: { ownerId: "U1" } });
  const created = await engine.onEvent({
    type: "todos.completed", occurredAt: new Date().toISOString(),
    actor: ctx.actor, subjectId: added.result!.id, ids: { subjectId: added.result!.id },
  });
  console.log("  rule runs created:", created.length);
  await engine.drain();
  console.log("  rule parked at:", (await runStore.all())[0].status, "(waiting is a state — resume on todos.approved)");

  console.log("─ bulk archive: dry-run → over threshold → approval → run ─");
  const dry = await registry.call("todos.bulkArchive", { todoIds: added.result!.id }, { ...ctx, dryRun: true });
  console.log("  dry-run plan:", JSON.stringify(dry.plan));
  const over = await registry.call("todos.bulkArchive", { todoIds: "T1,T2,T3" }, ctx);
  console.log("  over threshold:", over.status, "—", (over.plan?.subjects.length ?? 0), "subjects (needs approval to run)");
  // seed the subjects the approval would archive, then run with the grant
  for (const id of ["T1", "T2", "T3"]) (store as any).subjects.set(id, { state: "DONE", fields: {} });
  const withApproval = await registry.call("todos.bulkArchive", { todoIds: "T1,T2,T3" },
    { ...ctx, approval: { approvedBy: { kind: "user", id: "owner1" }, requestId: "req-1" } });
  console.log("  with approval:", withApproval.status, JSON.stringify(withApproval.result));

  console.log("─ audit (append-only) ─");
  for (const r of auditSink.records.slice(0, 5)) {
    console.log("  ", JSON.stringify(maskFields({ action: r.action, subject: r.subject, decision: (r as any).decision })));
  }

  console.log("─ relations: the graph you can check ─");
  const cycles = findRelationCycles([todos]);
  console.log("  cycles:", cycles.length === 0 ? "none ✓" : cycles);
}

main().catch((e) => { console.error(e); process.exit(1); });
