# How vertebra works, in five pictures

Each picture uses the expense-claims example app (`examples/claims-app`). Run it and you can watch every step below happen live.

## 1. The big picture: one path in, one record out

Whoever asks for a change, a person, a scheduled rule or an AI agent, goes through the same door. The change and its event commit together. Everything downstream reacts to the event, never to the database row.

```mermaid
flowchart LR
  P["👤 Person"] --> A
  R["⚙️ Rule"] --> A
  G["🤖 AI agent<br/>(acts for a person)"] --> A
  A["Action registry<br/>permission · dry-run · approval"] --> M["Module transition<br/>claims: SUBMITTED → APPROVED"]
  M --> T[("One transaction<br/>row + outbox event")]
  T --> B(["Event bus<br/>IDs only"])
  B --> RE["Rules engine"]
  B --> CH["Channels<br/>email · Slack · webhook"]
  RE -.calls actions too.-> A
  A --> AU[("Audit trail<br/>append-only")]
  CH --> AU
```

**Why it holds:** there is no second door. A rule that approves a claim calls the same `claims.approve` action a manager clicks, so it gets the same permission check and leaves the same audit record.

## 2. Inside one action call

The order is fixed. Nothing runs before the permission check, and nothing big runs without a dry-run and a sign-off.

```mermaid
flowchart TD
  S(["registry.call(action, args, caller)"]) --> P{"Caller holds<br/>the permission?"}
  P -- no --> D["Denied<br/>audit: denied"]
  P -- yes --> PL["Plan: which subjects<br/>would this touch?"]
  PL --> BK{"More subjects than<br/>the bulk limit?"}
  BK -- "yes, no approval yet" --> W["Stop: awaiting approval<br/>audit: awaiting-approval<br/>plan shown to approver"]
  BK -- no --> AP{"Approval policy<br/>needs sign-off?"}
  AP -- "yes, none given" --> W
  AP -- no --> DR{"Dry-run<br/>requested?"}
  DR -- yes --> DRY["Return the plan<br/>nothing changed<br/>audit: dry-run"]
  DR -- no --> RUN["Run it"]
  RUN --> OK["Audit: granted<br/>or approved-run, by whom"]
  W -. "approver re-calls<br/>with a grant" .-> S
```

In the app: Farah pays 4 approved claims at once. The bulk limit is 2, so she gets the plan (4 claims, RM1,215) and the call stops. Ben, who holds `claims:approve`, signs off and the same call runs.

## 3. How a workflow rule runs

A rule is data: **when** an event happens, **if** a condition holds, **do** these steps. The worker moves each run through clear states.

```mermaid
stateDiagram-v2
  [*] --> queued: event matched a rule<br/>(one run per rule + subject + event)
  queued --> running: worker claims it (atomic, leased)
  running --> done: every step ok
  running --> waiting: a step asked to wait for event X
  waiting --> queued: X fires for this same subject
  running --> retrying: a step threw
  retrying --> running: after backoff 3s · 6s · 12s
  retrying --> failed: too many attempts
  running --> queued: lease expired (worker crashed)
  done --> [*]
  failed --> [*]
```

What makes this safe for real work:

| Guarantee | What it prevents |
|---|---|
| One run per rule + subject + source event | A duplicated event sends two emails |
| Atomic claim with a lease | Two workers run the same job |
| Steps that succeeded are skipped on retry | Retrying step 3 re-sends step 1's notice |
| A failed step never undoes the change | Accounting being down un-approves the claim |
| "Waiting" is a state, scoped to its subject | Approving claim C1 wakes the run waiting on C2 |
| Channels never block | A dead SMTP server stops payments |

## 4. One claim, start to finish

Aina submits RM850. The accounting system is down when Ben approves it.

```mermaid
sequenceDiagram
  actor Aina
  actor Ben
  participant Act as Action registry
  participant Claims as claims module
  participant Bus as Event bus
  participant Rules as Rules worker
  participant Acc as Accounting
  participant Audit

  Aina->>Act: claims.submit RM850
  Act->>Claims: create + submit
  Claims->>Bus: claims.submitted {subjectId, claimantId}
  Act->>Audit: granted (aina)
  Bus->>Rules: start claim-review, auto-approve-small
  Rules->>Rules: auto-approve: RM850 > RM100, skip
  Rules->>Rules: claim-review: notify manager ✓
  Rules->>Rules: wait for claims.approved on C2
  Ben->>Act: claims.approve C2
  Act->>Claims: SUBMITTED → APPROVED
  Claims->>Bus: claims.approved {subjectId}
  Act->>Audit: granted (ben)
  Bus->>Rules: resume claim-review for C2
  Rules->>Acc: post ledger row
  Acc-->>Rules: unreachable ✗
  Note over Rules: retrying in 3s. Notice step is NOT repeated.<br/>The claim stays APPROVED.
  Rules->>Acc: post ledger row (try 3)
  Acc-->>Rules: ok ✓
  Note over Rules: run done
```

## 5. Why the AI agent can't go rogue

The agent's tool list is generated from the permissions of the person it acts for. It can't call what isn't in the list, and if it tries the call directly, the registry denies it and records the attempt.

```mermaid
flowchart LR
  U["Aina's permissions<br/>claims:submit"] --> TF["registry.toolsFor()"]
  TF --> TL["Agent's tool list<br/>claims.submit only"]
  TL --> AG["🤖 Helper bot"]
  AG -- "claims.submit" --> OK["✓ runs<br/>actor = helper-bot via aina"]
  AG -- "claims.approve" --> NO["✗ denied<br/>and audited"]
```

The audit trail always shows both names, the agent and the person it acted for, so "who did this?" never has the answer "the AI".
