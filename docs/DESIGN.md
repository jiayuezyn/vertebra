# vertebra — design

Status: **Proposed**. This document is the contract; `@vertebra/core` implements it. Nothing here is built yet.

One rule governs every decision below: **a fact has exactly one owner, and every write goes through that owner's action.** Everything else — events, relations, rules, audit, AI agents — is machinery that keeps that rule true under load, under retry, and under an AI that asks politely at 3am.

## 0. The worked example (read this first)

"Customer redeems voucher V123 for a free latte." End to end:

```
1. REQUEST        POST /actions/vouchers.redeem  { voucherId: "V123", customerId: "C88" }
                  (any caller: web UI, mobile API, a rule, an AI agent — same endpoint)

2. ACTION         action: vouchers.redeem
                  permission: caller must hold `vouchers:redeem`
                    - human clerk → her staff role has it
                    - AI agent → agent's BOUND USER must have it (author-permission binding, §4.5)
                  dryRun?: true → returns the computed effects, touches nothing, audit rows
                  marked dry_run:true — "what would happen" is auditable too
                  approvalPolicy: none (low-risk action)

3. STATE CHANGE   voucher V123: ACTIVE → REDEEMED   (only module vouchers may write this)
                  redeemedBy: C88, redeemedAt: now, orderId: null

4. EVENT          voucher.redeemed  { voucherId: "V123", customerId: "C88", redeemedAt }
                  IDs ONLY. No names ("Jane Tan"), no email, no voucher value.
                  Emitting is part of the state change's transaction (outbox, §2.3).

5. RULE MATCH     rule "welcome-flow-after-redemption":
                    when voucher.redeemed
                    if customer.orders_count == 0            (registry condition)
                    do channels.slack.postMessage            (registry action)
                    do customer.tag { tag: "first-redemption" }
                  run created in the worker with idempotency key:
                    rule_01HTX… + subject C88 + source event_01HTY…
                  (same event re-delivered → same key → run skipped, §6.2)

6. RUN            step 1  customer.tag        → ok        (writes customer.tags, emits customer.tagged)
                  step 2  channels.slack      → FAILS (Slack 5xx)
                  → run status: retrying; step 1 NOT re-executed on retry (§6.4)
                  → the failed step does NOT undo customer.tag (§6.5)

7. RETRY          worker re-claims after backoff (2s → 8s → 32s, jittered);
                  step 2 skipped (already ok), step 3 runs → ok
                  → run status: done

8. CHANNEL        slack post lands in #cafe-ops: "Voucher redeemed by customer C88
                  (first redemption) — https://app/customers/C88"  (channel renders the
                  IDs into human text AT DISPLAY TIME, it never receives PII)

9. AUDIT          3 immutable rows:
                  action    vouchers.redeem   actor=clerk:A12   voucher ACTIVE→REDEEMED
                  action    customer.tag      actor=rule:01HTX… customer tags []→[first-redemption]
                  notify    channels.slack    actor=rule:01HTX… status=retry→ok
                  Rows are append-only; nothing updates or deletes them (§5).
```

If you only remember one thing: **every arrow above crosses a declared boundary.** The caller never touches the voucher table; the rule never touches the customer table; the Slack channel never learns the customer's name.

## 1. Modules + state

A module owns a table (or aggregate) and declares:

```ts
const voucherModule = defineModule({
  name: 'vouchers',
  states: ['DRAFT', 'ACTIVE', 'REDEEMED', 'EXPIRED', 'VOID'] as const,
  transitions: {
    ISSUE:      { from: 'DRAFT',    to: 'ACTIVE'   },
    redeem:     { from: 'ACTIVE',   to: 'REDEEMED' },
    expire:     { from: ['ACTIVE'], to: 'EXPIRED'  },
    void:       { from: ['ACTIVE', 'REDEEMED'], to: 'VOID' }, // compensate, never delete
  },
  emit: {
    ISSUE:    'voucher.issued',
    redeem:   'voucher.redeemed',
    // … state → event is 1:1 and declared, not implicit
  },
});
```

- **Only the module can execute a transition.** The function is `module.transition(subjectId, name, payload)` — there is no other write path to that state column. A second writer is a design bug, not a shortcut.
- Transitions are validated against the machine: `VOID` from `DRAFT` throws, it doesn't "just update the field".
- Soft deletion is a transition (`void`/`archive`), never `DELETE`. Every queryable read path filters through the module.
- The state column is the module's; other columns may have their own owners *within* the module (e.g. `redemptionCount` is owned by the redeem transition, not a random endpoint).

**Not-a-goal:** vertebra does not own your database or your HTTP layer. It wraps the write path you already have.

## 2. Events

### 2.1 IDs only

An event payload is `{ type, occurredAt, actor, subjectId, ids, meta }`. **No names, emails, phone numbers, money values, or free text from the row.** Reasons:

- Queues and logs are read by more eyes than the database is.
- PII in a queue is un-deletable; a row can be corrected, a replayed message cannot be un-sent.
- Third-party channels (Slack/WhatsApp) must never receive PII from the event bus; the channel renders human text at display time by looking IDs up through relations (§3) with the *viewer's* permissions.

Need the customer's email in the Slack message? The channel resolves `customerId` → email at send time, checks the *recipient's* channel permissions, and formats. The event still carries only `C88`.

### 2.2 Actor

Every event names its actor: `{ kind: 'user'|'rule'|'agent'|'system', id, viaUserId? }`. An AI agent acting for user A12 carries `viaUserId: A12` — the audit trail answers "the agent did it, on whose authority".

### 2.3 Outbox, not fire-and-forget

Event emission happens **in the same transaction as the state change** (Postgres outbox table; a background relay publishes to the in-process bus / queue). A state change without its event, or an event for a change that rolled back, is a correctness bug. Cost: one INSERT per change. Worth it.

## 3. Relations

Modules never read each other's tables. They declare relations:

```ts
voucherModule.relations = {
  customer: { type: 'belongsTo', module: 'customers', fk: 'customerId' },
};
```

- Cross-module reads go through the owning module's query API, filtered by the relation. `vouchers.withCustomer(C88)` calls `customers.getVisible(C88, viewerPerms)` — the customer module applies its own soft-delete/scope filters.
- The relation graph is data. vertebra can draw it, detect cycles, and (in tests) assert that no module imports a table it has no declared relation to — the arch-test.
- **Why this matters for AI agents:** an agent's available joins are exactly the declared relations. "Who redeemed vouchers last week?" is answerable through declared paths; "SELECT * FROM customers JOIN vouchers" without a relation is rejected by the SQL guard, not by hope.

## 4. Actions

### 4.1 One registry, one path

Every operation — UI button, REST endpoint, scheduled rule, AI agent tool-call — resolves to a registered action:

```ts
defineAction({
  name: 'vouchers.redeem',
  module: 'vouchers',
  permission: 'vouchers:redeem',
  approvalPolicy: { mode: 'none' },        // or { mode: 'per-call' } / { mode: 'threshold', count: 100 }
  dryRun: true,                            // always available; some actions require it first
  bulk: { maxSubjects: 50 },               // > this → dry-run + approval required
  run: async (ctx, { voucherId, customerId }) => { /* only this code transitions the state */ },
});
```

### 4.2 Dry-run

`dryRun: true` executes the action's *plan* phase: resolves the subjects, computes the effects, returns them — writes nothing. Bulk and rule-enable flows require a dry-run result attached to the approval request, so the approver sees the real people and numbers, not a description of them.

### 4.3 Approval policy

`per-call` actions park in `awaiting_approval` (a state, not an error); an approved run carries the approver's actor. Approval thresholds can be count-based (bulk) or value-based.

### 4.4 AI agents are callers, not a side door

An agent's tool list is generated from the action registry, filtered by its bound user's permissions. The agent cannot construct an action call that its user couldn't have made; the audit row shows `actor=agent, viaUserId`. This is the whole "AI allowed to drive" story: the same permission wall every human passes through.

### 4.5 Author-permission binding

A saved rule's actions are checked twice: against the rule **author's** permissions at save time (you cannot save a rule you couldn't run by hand) and against the **triggering context's** permissions at run time (if the author's role shrank, the rule skips and logs, it doesn't escalate).

## 5. Audit

One append-only table. `who (actor + viaUserId) / what (action or transition) / subject / before → after (JSON) / why (rule id or agent tool-call id) / when / dry_run?`.

- Rows are written by the framework inside the action/transition wrapper — a module cannot skip it, and no other code path writes audit rows.
- `before → after` is the field diff, not the whole row (PII surface stays small; the diff of a PII column shows masked values by default).
- Nothing updates or deletes audit rows — enforcement is a DB-level trigger in addition to "we just won't", because "we just won't" is not enforcement.
- Reads of audit are themselves auditable (who queried who's history) — a separate, cheaper log.

## 6. Rules + worker

### 6.1 Rules are data

`{ when: eventPattern, if: [conditionRef…], do: [actionRef…] }`. Conditions and actions come from **registries** — adding one is one file in `registry/`, registered by name, versioned. The runner has no per-rule branches. A rule that would need custom code is a new registry action, not a script field.

### 6.2 Idempotency

Run key = `hash(ruleId + subjectId + sourceEventId)`. The worker claims with `INSERT … ON CONFLICT DO NOTHING`; a duplicate delivery claims nothing. Retries reuse the same run row, so the key is stable across attempts.

### 6.3 Atomic claim + stale locks

`UPDATE runs SET locked_by=$worker, locked_until=now()+30s WHERE id=$id AND (locked_until IS NULL OR locked_until < now()) RETURNING *` — overlapping crons and manual drains can't double-claim. `locked_until` passed → any worker may steal the run; steps guard against partial re-execution via per-step completion marks (§6.4).

### 6.4 Steps are individually checkpointed

Each step writes `{ runId, seq, actionRef, status, output }` before/after execution. On retry, steps with status `ok` are skipped — no double email because step 3 failed. Step inputs come from the run record, not from re-deriving the world.

### 6.5 Failure semantics

A failed step marks the run `failed`/`retrying`. **It never compensates earlier steps.** The state change that triggered the rule already happened and is correct; the rule's job is best-effort follow-through. If a flow genuinely needs all-or-nothing across actions, that is one action with one transaction, not a rule.

### 6.6 Waiting is a state

`{ status: 'waiting', reason: 'profile-incomplete', resumeOn: 'customer.updated' }` — the run parks and re-matches when the referenced event fires. Not a retry, not a failure, not lost.

## 7. Channels

Slack, email, WhatsApp, webhooks = event subscribers with a display-time permission check. Rules of the road: **channels alert, they never block the change** (a Slack outage is a red badge in the dashboard, not a failed state change), and every outbound message records an audit row with the resolved recipients.

## 8. What vertebra deliberately does not do

- **No HTTP layer / no auth system.** It wraps your write path; you keep Express/Fastify/Next and your auth.
- **No distributed transactions across modules.** Relations are read-side; side effects are events. If you need 2PC you have a modeling problem.
- **No visual builder.** Rules are data with a schema; a UI over it is an app, not the backbone.
- **No multi-tenant magic.** Tenant scoping is a module-level filter you declare once and the read path enforces — vertebra checks that you declared it, it doesn't invent it.
- **Language-agnostic spec?** v1 is TypeScript (the first user, loyaltycrm, is TS). The design doc above is the spec; the parts are small enough to port.

## 9. Package layout

```
@vertebra/core      defineModule, transition, state machine, outbox, bus, relations
@vertebra/actions   registry, permission hook, dry-run, approval, bulk guard
@vertebra/audit     append-only records + masking + read-auditing
@vertebra/rules     when/if/do runner, registries, worker (claim, backoff, checkpoints)
@vertebra/channels  slack / email / webhook subscribers
examples/todo-app   the smallest app that exercises all five
```

`core` has no dependency on the others; `rules` depends on `actions`; channels is a plain subscriber. Each package ships with the failing-then-passing tests from this doc (idempotency, claim, checkpoint, outbox).
