/**
 * examples/claims-app — an expense-claims workflow you can click through.
 *
 * Shows every vertebra part doing real work:
 *   core      claims module: NEW → SUBMITTED → APPROVED | REJECTED, APPROVED → PAID
 *   actions   submit / approve / reject / payBatch, one path for people, rules and the AI agent
 *   rules     claim-review (notify → wait for manager → post to accounting, with retry)
 *             auto-approve-small (claims ≤ RM100 approved by a rule, through the same action)
 *   channels  email on every claims.* event; can be broken without blocking anything
 *   audit     every attempt, denial, dry-run, approval and delivery, append-only
 *
 * Run: pnpm install && pnpm -r build && pnpm --filter @vertebra/example-claims-app start
 *      → http://localhost:4321
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { defineModule, EventBus, inMemoryStore, type Actor, type VertebralEvent } from "@vertebra/core";
import { ActionRegistry, type ActionContext, type AuditEntry } from "@vertebra/actions";
import { RuleEngine, inMemoryRunStore, waitFor } from "@vertebra/rules";
import { InMemoryAuditSink } from "@vertebra/audit";
import { ChannelHub } from "@vertebra/channels";

const PORT = Number(process.env.PORT ?? 4321);
const AUTO_APPROVE_LIMIT = 100;

// ── people: permissions come from YOUR auth layer; vertebra only checks them ──
type Person = { actor: Actor; label: string; role: string; permissions: string[] };
const PEOPLE: Record<string, Person> = {
  aina:  { actor: { kind: "user", id: "aina" },  label: "Aina",  role: "Staff",   permissions: ["claims:submit"] },
  ben:   { actor: { kind: "user", id: "ben" },   label: "Ben",   role: "Manager", permissions: ["claims:approve"] },
  farah: { actor: { kind: "user", id: "farah" }, label: "Farah", role: "Finance", permissions: ["claims:pay"] },
  // the AI agent acts FOR Aina: same permissions, never more
  agent: { actor: { kind: "agent", id: "helper-bot", viaUserId: "aina" }, label: "Helper bot", role: "AI agent for Aina", permissions: ["claims:submit"] },
};

// ── 1. the module: the only owner of a claim's state ──
const claims = defineModule({
  name: "claims",
  states: ["NEW", "SUBMITTED", "APPROVED", "REJECTED", "PAID"] as const,
  transitions: {
    submit:  { from: "NEW", to: "SUBMITTED" },
    approve: { from: "SUBMITTED", to: "APPROVED" },
    reject:  { from: "SUBMITTED", to: "REJECTED" },
    pay:     { from: "APPROVED", to: "PAID" },
  },
  emit: { submit: "claims.submitted", approve: "claims.approved", reject: "claims.rejected", pay: "claims.paid" },
  relations: { claimant: { type: "belongsTo", module: "users", fk: "claimantId" } },
});

// ── state (in memory; swap for the Postgres adapters in a real app) ──
let bus: EventBus, store: ReturnType<typeof inMemoryStore>, runStore: ReturnType<typeof inMemoryRunStore>;
let audit: InMemoryAuditSink, registry: ActionRegistry, engine: RuleEngine;
let events: VertebralEvent[] = [];
let pending: { id: string; action: string; args: unknown; by: string; plan: unknown }[] = [];
const toggles = { emailDown: false, accountingDown: false };
let seq = 0;

const toAudit = (e: AuditEntry) => {
  void audit.append({ at: e.at, action: e.action, actor: e.actor, subject: (e.subjects ?? []).join(",") || "-", why: [e.decision, e.reason].filter(Boolean).join(": ") });
};

const ctxFor = (who: string, extra: Partial<ActionContext> = {}): ActionContext => {
  const p = PEOPLE[who];
  if (!p) throw new Error(`unknown person ${who}`);
  return { actor: p.actor, permissions: p.permissions, audit: toAudit, ...extra };
};

function boot() {
  bus = new EventBus();
  store = inMemoryStore({ bus });
  runStore = inMemoryRunStore();
  audit = new InMemoryAuditSink();
  registry = new ActionRegistry();
  engine = new RuleEngine(runStore, { workerId: "worker-1", backoffSeconds: [3, 6, 12], maxAttempts: 4 });
  events = [];
  pending = [];
  seq = 0;

  // ── 2. actions: the one path for every write ──
  registry.register<{ amount: number; note: string }, { id: string }>({
    name: "claims.submit",
    permission: "claims:submit",
    run: async (args, c) => {
      const amount = Number(args.amount);
      if (!(amount > 0 && amount < 100000)) throw new Error("amount must be between RM0 and RM100,000");
      const id = `C${++seq}`;
      const claimantId = c.actor.kind === "agent" ? c.actor.viaUserId : (c.actor as { id: string }).id;
      // fields (amount, note) are stored; only IDs travel in events
      await claims.create(store, c.actor, id, { ids: { claimantId }, fields: { amount, note: String(args.note ?? "").slice(0, 80), claimantId } });
      await claims.transition(store, c.actor, id, "submit", { ids: { claimantId } });
      return { id };
    },
  });
  for (const op of ["approve", "reject"] as const) {
    registry.register<{ id: string }, { id: string }>({
      name: `claims.${op}`,
      permission: "claims:approve",
      plan: async (args) => ({ subjects: [args.id] }),
      run: async (args, c) => {
        const owner = store.subjects.get(args.id)?.fields.claimantId;
        if (c.actor.kind === "user" && c.actor.id === owner) throw new Error("you cannot decide your own claim");
        await claims.transition(store, c.actor, args.id, op);
        return { id: args.id };
      },
    });
  }
  registry.register<Record<string, never>, { paid: string[] }>({
    name: "claims.payBatch",
    permission: "claims:pay",
    bulk: { maxSubjects: 2 }, // paying more than 2 at once needs a dry-run and a manager's approval
    plan: async () => {
      const ids = [...store.subjects.entries()].filter(([, s]) => s.state === "APPROVED").map(([id]) => id);
      const total = ids.reduce((sum, id) => sum + Number(store.subjects.get(id)!.fields.amount), 0);
      return { subjects: ids, summary: { claims: ids.length, totalRM: total } };
    },
    run: async (_args, c) => {
      const ids = [...store.subjects.entries()].filter(([, s]) => s.state === "APPROVED").map(([id]) => id);
      for (const id of ids) await claims.transition(store, c.actor, id, "pay");
      return { paid: ids };
    },
  });

  // ── 3. rules: when event → if → do steps ──
  engine.register({
    id: "claim-review",
    when: "claims.submitted",
    steps: [
      { name: "notify-manager", run: async ({ event }) => `asked manager to review ${event.subjectId}` },
      {
        name: "wait-for-decision",
        // check first, then wait: an approval that already happened must not be missed
        run: async ({ event }) => store.subjects.get(event.subjectId)?.state === "APPROVED"
          ? "already approved"
          : waitFor("claims.approved", "waiting on the manager"),
      },
      {
        name: "post-to-accounting",
        run: async ({ event }) => {
          if (toggles.accountingDown) throw new Error("accounting system unreachable");
          return `ledger row L-${event.subjectId}`;
        },
      },
    ],
  });
  engine.register({
    id: "auto-approve-small",
    when: "claims.submitted",
    steps: [{
      name: "approve-if-small",
      run: async ({ event }) => {
        const amount = Number(store.subjects.get(event.subjectId)?.fields.amount);
        if (amount > AUTO_APPROVE_LIMIT) return `skipped: RM${amount} is over RM${AUTO_APPROVE_LIMIT}`;
        // a rule is a caller like any other: same action, same permission check, same audit
        const rule: Actor = { kind: "rule", id: "auto-approve-small" };
        await registry.call("claims.approve", { id: event.subjectId }, {
          actor: rule, permissions: ["claims:approve"], audit: toAudit,
        });
        return `auto-approved RM${amount}`;
      },
    }],
  });
  bus.on("claims.*", async (e) => {
    events.push(e);
    await engine.onResumeEvent(e);
    await engine.onEvent(e);
  });

  // ── 4. channels: alert, never block ──
  new ChannelHub(bus, audit).subscribe({
    name: "email",
    render: async (e) => ({ text: `${e.type} ${e.subjectId}`, recipients: ["finance@example.test"] }),
    send: async () => (toggles.emailDown ? { ok: false, error: "SMTP timeout" } : { ok: true }),
  }, ["claims.*"]);
}

boot();
setInterval(() => { void engine.drain(5); }, 1000); // the worker

// ── HTTP ──
const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "public", "index.html"));

async function state() {
  return {
    people: Object.fromEntries(Object.entries(PEOPLE).map(([k, p]) => [k, { label: p.label, role: p.role, actor: p.actor, tools: registry.toolsFor(p.permissions).map((t) => t.name) }])),
    claims: [...store.subjects.entries()].map(([id, s]) => ({ id, state: s.state, ...s.fields })),
    events: events.slice(-40).reverse(),
    runs: (await runStore.all()).map((r) => ({ ruleId: r.ruleId, subjectId: r.subjectId, status: r.status, attempts: r.attempts, steps: r.steps, waitingOn: r.waitingOn, nextAttemptAt: r.nextAttemptAt })).reverse(),
    audit: [...audit.records].reverse().slice(0, 60),
    pending,
    toggles,
    autoApproveLimit: AUTO_APPROVE_LIMIT,
  };
}

async function readBody(req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 10_000) throw new Error("body too large"); }
  return raw ? JSON.parse(raw) : {};
}

createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(page);
    }
    if (req.method === "GET" && req.url === "/api/state") return send(200, await state());
    if (req.method !== "POST") return send(404, { error: "not found" });
    const body = await readBody(req);

    if (req.url === "/api/call") {
      const { as, action, args = {}, dryRun = false } = body as { as: string; action: string; args?: unknown; dryRun?: boolean };
      const out = await registry.call(action, args, ctxFor(as, { dryRun }));
      if (out.status === "awaiting-approval") pending.push({ id: `P${pending.length + 1}`, action, args, by: as, plan: out.plan });
      return send(200, out);
    }
    if (req.url === "/api/approve-pending") {
      const { pendingId, as } = body as { pendingId: string; as: string };
      const p = pending.find((x) => x.id === pendingId);
      if (!p) return send(404, { error: "no such request" });
      const approver = PEOPLE[as];
      if (!approver?.permissions.includes("claims:approve")) return send(403, { error: `${approver?.label ?? as} cannot approve requests` });
      const out = await registry.call(p.action, p.args, ctxFor(p.by, { approval: { approvedBy: approver.actor, requestId: p.id } }));
      pending = pending.filter((x) => x.id !== pendingId);
      return send(200, out);
    }
    if (req.url === "/api/toggle") {
      const key = body.key as keyof typeof toggles;
      if (!(key in toggles)) return send(400, { error: "unknown toggle" });
      toggles[key] = !toggles[key];
      return send(200, toggles);
    }
    if (req.url === "/api/reset") { boot(); toggles.emailDown = false; toggles.accountingDown = false; return send(200, { ok: true }); }
    return send(404, { error: "not found" });
  } catch (e) {
    return send(400, { error: (e as Error).message });
  }
}).listen(PORT, () => console.log(`claims-app → http://localhost:${PORT}`));
