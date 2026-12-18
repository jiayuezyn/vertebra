# Designing a workflow rules engine that AI is allowed to drive

*The long-form design note behind [vertebra](https://github.com/jiayuezyn/vertebra). Read this if you are about to let a coding agent execute writes against a production database — or if your team has five places that change the same row and you only just noticed.*

---

## The problem is not "can the LLM write correct code"

It is: **when the agent is wrong, what stops it?**

Every team that lets an AI operate on real data eventually writes the same sentences in an incident review: the agent had permission nobody remembered granting; it ran a bulk action nobody previewed; it "fixed" something by editing a table five other systems also write to; and the audit trail was a log stream nobody reads. None of that is a prompt problem. All of it is an architecture problem.

So before building vertebra, my rules were boring:

1. **A fact has one owner.** If two modules can compute "is this deleted", both are wrong.
2. **Every write goes through one path.** UI, API, cron, AI agent — same door.
3. **The door can refuse.** Permissions at the door, dry-run before the door opens, approval when the door is big enough to hurt someone.
4. **Everything the door lets through is written down**, append-only, by the framework — not by the developer who remembers to.

Then the rules engine is just the door, repeated.

## What "AI is allowed to drive" actually requires

An agent is a caller. That sentence is the whole model, and every failure I've seen comes from breaking it in one of four ways:

**1. The agent gets its own permissions.** A service account with "admin because it's easier" means every mistake is unlimited. In vertebra the agent carries `viaUserId` — the human it acts for — and the permission check runs against *that person's current role*. The agent literally cannot do anything its user couldn't have done by hand. When the user's role shrinks, the agent's powers shrink with it.

**2. The agent skips the door.** If writes happen through services directly, an agent with file access can call anything. The fix is not a policy; it's making the sanctioned path the easiest path: one registry, generated tool lists, and every registered call audited. When adding a capability means "register an action", the agent never needs a side door.

**3. The agent can't preview.** Humans read before they submit. Agents must too — and so must the human who approves. Bulk actions in vertebra are structurally unable to run without a dry-run plan attached: the real subjects, the real numbers. "It would email roughly our KL customers" is not a plan; "these 1,847 customers, RM2,300 of vouchers" is.

**4. The agent's mistakes are invisible.** Denials are audited with the same care as successes. A spike of denials is the earliest signal that someone is asking the agent for things it shouldn't do — which is a training problem for the humans, not a punishment for the agent.

## The parts that have nothing to do with AI

The AI story gets the attention, but the boring half is where most of the value is:

- **State machines per module.** "Deleted" is a transition, not a boolean someone forgets to filter. A transition from the wrong state throws before the write, not after.
- **Events carry IDs only.** Queues are read by more eyes than databases. A name in a queue message is un-deletable PII; an ID resolved at display time, under the viewer's permissions, is not.
- **The outbox.** A state change and its event commit in one transaction. A change without its event, or an event for a rolled-back change, is a correctness bug — not an eventual-consistency footnote.
- **Per-step checkpoints.** When step 3 fails after step 1 sent the email, the retry must not send the email again. The run records each step's completion; the retry skips what succeeded.
- **Failed steps never compensate.** The state change that triggered the rule was correct. Best-effort follow-through fails forward.
- **Waiting is a state.** "Profile incomplete" parks the run and resumes on the referenced event. It is not an error, not a retry, not lost work.
- **Idempotency keys.** `hash(rule + subject + source event)` — the same delivery claimed twice claims once. Overlapping crons and manual drains agree through `FOR UPDATE SKIP LOCKED`, and an expired lease gets stolen instead of stuck.

## What the tests taught me

I shipped vertebra with 44 tests across five packages, and I want to report the embarrassing part: the tests found four real design bugs while I was writing the framework that was supposed to prevent bugs.

- The "IDs only" event initially filtered free text by *string type* — a note field ("party for Jane") sailed through as a string. The fix was structural: the event payload only accepts caller-whitelisted IDs. PII cannot reach the event because there is no field for it.
- The transition published the event *and* the in-memory store published on commit. Every event fired twice. Publishing belongs to exactly one layer.
- The worker's stale-lock recovery didn't steal locks from runs in `running` status — the exact situation recovery exists for.
- Worker locks were never released on save, so a run that finished as `retrying` stayed locked forever.

Each one is a bug the guardrails-in-spirit would have shipped. That's the argument for the framework: not "I am smart now", but "the test suite argues with me before production does". (And after shipping, a ponytail audit cut ~50 lines of speculative flexibility — an unused bus parameter threaded through every transition, a wildcard channel branch that could never fire, a retry alias that was its own twin. The tests stayed green through every cut, which is the point of having them.)

## What I would do differently at scale

- The in-memory worker is honest for hundreds of runs a day. At millions, hand the durability question to something like Temporal and keep vertebra's module/action layer in front of it.
- Postgres adapters (outbox relay with `SKIP LOCKED`, append-only audit with an immutability trigger) are shipped as SQL and TypeScript; the live-database integration suite is the next commit, not an afterthought.
- Rules-as-data needs a versioning story the moment two rules overlap: rule IDs are stable, but "what did this rule look like when it ran?" needs the definition snapshotted into the run.

## The stack

- vertebra is **inside your app** — one Postgres schema, no cluster, no cloud.
- The agent harness you already have (Claude Code, Codex, Cursor) is the browser, the hands, and the judgment. vertebra is the door.
- Guardrails for *how agents write code* ([agent-guardrails](https://github.com/jiayuezyn/agent-guardrails)) and guardrails for *what they're allowed to change* (vertebra) are the same idea at two layers. A team that deploys both gets an agent that plans before it codes and asks before it writes.

---

*The repo: [jiayuezyn/vertebra](https://github.com/jiayuezyn/vertebra) — five packages, 44 tests, one worked example that runs end to end. The design doc with the full worked example is in `docs/DESIGN.md`; the honest prior-art comparison (Medusa v2, Temporal, Inngest, n8n) is in `docs/PRIOR_ART.md`.*
