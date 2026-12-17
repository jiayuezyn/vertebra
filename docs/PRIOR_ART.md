# vertebra vs prior art

Honest comparison, read before building. The claim is not "nothing exists" — it is "the combination is not on the shelf, and the reason it's not is a decision worth writing down."

## Medusa v2 (commerce framework)

**What it has that vertebra borrows:**
- Modules as isolated services with their own data, joined by **Module Links** instead of foreign keys — the declared-relation idea, proven at scale.
- **Workflows** as long-running, compensable, step-checkpointed functions — the `run` + per-step checkpoint model (§6.4) is close to Medusa's workflow steps with `compensate`.
- Event subscribers as the integration glue.
- The "modules + starter" packaging: you compose an app from modules; vertebra's `examples/` follows the same play.

**Where vertebra differs, and why:**
| Medusa v2 | vertebra |
|---|---|
| Domain: commerce. The module inventory (products, orders, carts…) is the product. | Domain-agnostic: the *backbone* is the product; modules are yours. |
| Workflows are developer code (TS functions with steps). | Rules are **data** (when/if/do against registries) so non-code writers — including AI agents and admins — can define them; custom code enters as registry actions, not inline scripts. |
| AI story: agents call Medusa's APIs like any client. | Actions carry **dry-run + approval policy + author-permission binding** as first-class framework semantics; an agent gets a generated, permission-filtered tool list and every call is audited with `viaUserId`. |
| Events may carry payloads freely. | Events are **IDs-only by design rule**, with display-time rendering in channels — a hard rule, not a convention. |

Honest risk: Medusa is years ahead on polish. If a team's problem is commerce, use Medusa. vertebra is for the team whose problem is "our own five modules, five writers per fact, and an AI we're afraid of".

## Temporal (durable execution)

**What it borrows:** durability semantics — runs survive crashes, steps are checkpointed, retries with backoff, `await` on human approval as a first-class state (Temporal signals → vertebra's `waiting` state), and the "durable" mental model itself.

**Where vertebra differs:**
- Temporal is an **infrastructure platform** (separate cluster, SDK per language, its own DB). vertebra is a **library inside your app** — one Postgres schema, no cluster. A solo engineer can adopt it in an afternoon; adopting Temporal is an architecture decision with an ops contract.
- Temporal's unit is the workflow function; vertebra's unit is the **module boundary**. Temporal will happily let workflow code read any table — it doesn't know what a module is. vertebra's core value (one owner per fact, declared relations, action-gated writes) is precisely the thing Temporal doesn't opine on.
- Rules-as-data don't fit Temporal's model well: you'd end up with a workflow-per-rule and the permission/dry-run layer rebuilt by hand.

Honest risk: Temporal's worker is production-grade in ways a homegrown worker never will be. If durability at massive scale is the problem, Temporal is the right answer and vertebra's worker (§6) should be honest that it targets the "hundreds of runs/day" tier, not millions.

## Inngest (event-driven serverless functions)

**What it borrows:** the event-triggered model (`when event → run`), fan-out, throttling/concurrency controls, the DX of "define a function, it subscribes", and idempotency keys as a first-class concept.

**Where vertebra differs:**
- Inngest is a **SaaS/cloud runtime**; your functions and your event data live in their cloud. vertebra is local-first (the whole point of the IDs-only rule is that event data never needs to leave your infrastructure).
- Inngest functions are still code. The when/if/do rule object with **registry conditions/actions, dry-run previews, and approval gates** has no Inngest equivalent — the closest is "write another function".
- No module/state-machine/relations layer at all.

## n8n / Zapier / Make (visual automation)

**What it borrows:** the registry idea — nodes/integrations as pluggable components — and channels as subscribers.

**Where vertebra differs:** those are *between-app* automation tools. vertebra is *inside* one app, enforcing its module boundaries. n8n can watch your DB and post to Slack; it cannot be the write path that guarantees one owner per fact, and its triggers poll rather than transact with your outbox.

## react-jsonschema-form / SurveyJS / Form.io (forms — for later `@vertebra/forms`)

Schema-driven rendering and validation are solved; do not rebuild them. The differentiator (per the plan) is **schema versioning with a data migrator** — old answers transformed to a new schema with warnings and an audit trail — which none treat as a core feature. That is a later package; noted here so nobody "simplifies" vertebra into rebuilding a form renderer.

## The one-sentence positioning

> Medusa sells you modules for commerce, Temporal sells you durable execution, Inngest sells you event-driven functions, n8n sells you app-to-app automation — **vertebra is the smallest thing that makes your own modules safe to build, safe to connect, and safe for an AI to drive, inside your own app and your own database.**

## Borrow-list (concrete, for implementation)

| From | Borrow | Into |
|---|---|---|
| Medusa v2 | Module Links declaration shape; workflow step checkpointing | relations (§3); run steps (§6.4) |
| Temporal | `await`-style human approval as durable state; retry/backoff discipline | `waiting` state (§6.6); worker backoff (§6.3) |
| Inngest | Idempotency-key DX; concurrency/throttle knobs per rule | run key (§6.2); worker claim (§6.3) |
| n8n | Registry packaging of integrations | channels (§7) |
| Medusa | "starter + modules" repo shape | `examples/` + loyaltycrm as first user |
