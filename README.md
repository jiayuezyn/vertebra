# vertebra

**A backbone for modular backends, built so people, scheduled rules and AI agents can all change data safely.**

Each module is a vertebra. It owns its state, declares its links to other modules, and exposes actions. Events travel between them. Every change is permission-checked, audited, and can be dry-run first.

## Why

Most backends don't fall apart because of one bad decision. They fall apart because nobody decided who owns what. A team builds feature after feature, and one day five different places update the same row, each with its own idea of the rules.

I've cleaned that up more than once. The fix was always the same: give every concept one owner, make every write go through one path, and record who did what. vertebra is that fix written down as a small framework, before the mess instead of after it.

It matters more now that AI agents write code and call APIs. An agent should be able to do exactly what the person who asked it can do. No more, nothing it can't explain afterwards, and nothing big without a dry-run first.

## What

```mermaid
flowchart LR
  P["👤 Person"] --> A
  R["⚙️ Rule"] --> A
  G["🤖 AI agent<br/>(acts for a person)"] --> A
  A["Action registry<br/>permission · dry-run · approval"] --> M["Module transition"]
  M --> T[("One transaction<br/>row + outbox event")]
  T --> B(["Event bus<br/>IDs only"])
  B --> RE["Rules engine"]
  B --> CH["Channels"]
  RE -.calls actions too.-> A
  A --> AU[("Audit trail")]
  CH --> AU
```

Everyone who changes data, a person, a rule or an AI agent, goes through the same door. Four more diagrams (inside an action call, the rule-run lifecycle, one claim start to finish, why the agent can't go rogue): [docs/FLOWS.md](docs/FLOWS.md).

Five packages, each with one job:

| Package | Rule | You get |
|---|---|---|
| `core` | Modules declare their states and transitions. Subjects are born through `create()` and change only through the owning module's transitions. Events carry **IDs only**. Modules link through declared relations, not each other's tables. | One owner per concept. Nothing sensitive leaks into queues or logs. A dependency graph you can check. |
| `actions` | Every write is a registered action with a permission, a dry-run and an approval policy. UI, API, rules and agents call the same action. | One path for every write. `toolsFor(user)` gives an agent only the actions its user may run. |
| `rules` | *When* event, *if* conditions, *do* actions. Data, not code. | Idempotent runs, atomic claim, backoff retry, per-step checkpoints (no double email), "waiting" as a state. |
| `audit` | Every action and state change writes one immutable record: who, what, before → after, why. | "Who changed this and why?" answered without digging through logs. Personal data masked in diffs. |
| `channels` | Slack, email, webhooks subscribe to events. | Alerts that never block the change. Every delivery audited. |

Status: all five at v0.1 with tests, plus Postgres adapters (transactional outbox, append-only audit table) and two example apps. Not on npm yet.

The design note, including four real bugs the tests caught while it was being built: [docs/POST.md](docs/POST.md). Full model: [docs/DESIGN.md](docs/DESIGN.md). What I studied first: [docs/PRIOR_ART.md](docs/PRIOR_ART.md).

## How to use

```sh
git clone https://github.com/jiayuezyn/vertebra && cd vertebra
pnpm install && pnpm build && pnpm test
```

**See it work: the expense-claims app.**

```sh
pnpm --filter @vertebra/example-claims-app start    # → http://localhost:4321
```

![claims app](docs/screenshots/claims-app.png)

Staff submit claims, a manager approves, finance pays in bulk, and an AI helper bot acts for staff. Small claims are approved by a rule. Big ones wait for the manager. Tick "accounting is down" to watch a rule retry without repeating its earlier steps, or "email is down" to see alerts fail while claims keep moving. Every click shows up in the event stream, the rule runs and the audit trail. The page lists six things to try.

**The code to copy from:** [examples/claims-app/server.ts](examples/claims-app/server.ts) (one module, four actions, two rules, one channel, about 200 lines). The smaller [examples/todo-app](examples/todo-app/todo-app.ts) runs the same ideas as a terminal script.

## License

MIT
