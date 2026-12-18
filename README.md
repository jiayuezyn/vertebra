# vertebra

**The backbone for modular backends.** Each module is a vertebra: it owns its state, declares its links to other modules, and exposes actions. Events run along the cord between them. Every change is permission-checked, audited, and can be dry-run before it happens — whether a person, a scheduled rule, or an AI agent asked for it.

For teams that build, build, build and only later discover that five places change the same row.

> Status: **all five packages v0.1 shipped** — core (state machines, IDs-only
> events, relations), actions (registry, dry-run, approvals), rules (idempotent
> worker with per-step checkpoints), audit (append-only, masked), channels
> (alert-never-block). 39 tests green across packages. Next: Postgres adapters
> (outbox relay + append-only table), first real user (loyaltycrm).

## The five parts

| Part | Rule | Gives you |
|---|---|---|
| **Modules + state** | Each module declares its states and transitions. Only that module changes its state. | One owner per concept; no copy-pasted "is this deleted?" queries |
| **Events** | A state change emits an event carrying **IDs only**, never names, emails or money values. | Safe fan-out; nothing sensitive leaks into queues, logs or third parties |
| **Relations** | Modules link through declared relations, never by reading each other's tables. | A dependency graph you can draw, check and test |
| **Actions** | Every operation is a registered action with a permission, a dry-run and an approval policy. UI, API, rules and AI agents all call the same action. | One path for every write; an AI can do exactly what its user can, no more |
| **Audit** | Every action and state change writes one immutable record: who (person / rule / agent), what, before → after, why. | Answers "who changed this and why" without digging through logs |

**Channels** (Slack, email, WhatsApp, webhooks) plug in as event subscribers. They alert; they never block the change.

**Rules** are data, not code: *when* event → *if* conditions → *do* actions. Conditions and actions come from registries, so adding one is one file, not a new branch in the runner.

## Design commitments

- **Idempotent runs.** One run per rule + subject + source; replays never double-send.
- **Atomic claim, backoff retry, stale-lock recovery** in the worker; overlapping drains never run a job twice.
- **Steps that succeeded are not repeated** on retry.
- **A failed step never undoes** the change that triggered it.
- **"Waiting" is a state, not a failure** (e.g. waiting on a person to complete their profile).
- **Dry-run first:** see the real subjects and numbers a rule or bulk action would touch before enabling it.
- **Author-bound permissions:** a rule or agent cannot do anything its author is not allowed to do.
- **Nothing hard-deleted:** soft markers plus immutable history.

## Why the tests matter

[docs/POST.md](docs/POST.md) — the long-form design note, including the four real
design bugs the test suite caught while the framework was being written.

## Roadmap

1. ~~`docs/DESIGN.md` — the model, with one worked example.~~ ✅ (+ `docs/PRIOR_ART.md`)
2. ~~`@vertebra/core` — module, state machine, event bus (in-process + Postgres outbox).~~ ✅ v0.1 — in-memory store; Postgres adapter + outbox relay next
3. ~~`@vertebra/actions` — registry, permission hook, dry-run, approval policy.~~ ✅ v0.1 — 11 tests: denial audits, bulk threshold → mandatory dry-run/approval, per-call parking, `toolsFor` (agent tool list filtered by permissions).
4. ~~`@vertebra/audit` — immutable audit records, human / rule / agent actors.~~ ✅ v0.1 — PII-masked diffs, append-only semantics, reads-of-audit logged.
5. ~~`@vertebra/rules` — when / if / do runner with registries and worker.~~ ✅ v0.1 — idempotency keys, atomic claim + stale-lock recovery, backoff 2s→8s→32s, per-step checkpoints (no double email), waiting-as-state. 10 tests.
6. ~~`@vertebra/channels` — Slack, email, webhook subscribers.~~ ✅ v0.1 — alert-never-block, render-at-send-time, every delivery audited. 4 tests.
7. `examples/` — a small app; first real user: an AI-native loyalty CRM.

```sh
pnpm add @vertebra/core
![core tests](docs/screenshots/core-tests.png)   # after publish; until then: clone + pnpm install + pnpm test
```

## Prior art

Medusa v2 (modules, module links, workflows, subscribers — commerce-focused), Temporal and Inngest (durable execution), n8n (visual automation). vertebra is domain-agnostic, sits inside your app, and is designed for AI agents to drive safely.

## License

TBD (MIT planned).
