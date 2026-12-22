// vertebra rules — DESIGN.md §6: rules are data, runs are durable.
// when event → if condition → do steps, executed by a worker that can never
// double-run (idempotency key + atomic claim) and never repeats a succeeded
// step (per-step checkpoints).

import type { Actor, VertebralEvent } from "@vertebra/core";

export interface RuleDef {
  id: string;
  /** event type this rule matches (exactly one — a rule matching many events
   *  is several rules; keeps the idempotency key simple) */
  when: string;
  /** optional predicate over { event, subject state lookup via ctx }; false = skip (no run row) */
  if?: (event: VertebralEvent) => boolean | Promise<boolean>;
  /** steps in order; each gets the event + prior outputs. */
  steps: { name: string; run: (input: StepInput) => Promise<unknown> }[];
}

export interface StepInput {
  event: VertebralEvent;
  /** outputs of previously-successful steps in this run */
  prior: Record<string, unknown>;
}

export type RunStatus = "queued" | "running" | "retrying" | "waiting" | "done" | "failed";

export interface RunStep {
  name: string;
  status: "ok" | "failed";
  output?: unknown;
}

export interface Run {
  id: string;                       // idempotency key: hash(ruleId + subjectId + sourceEventId)
  ruleId: string;
  subjectId: string;
  sourceEventId: string;
  event: VertebralEvent;
  status: RunStatus;
  steps: RunStep[];
  attempts: number;
  lockedBy?: string;
  lockedUntil?: number;
  nextAttemptAt?: number;
  waitingOn?: string;               // event type that resumes a waiting run (DESIGN §6.6)
  waitingSubject?: string;          // ...and only when it fires for this subject
}

export interface RunStore {
  /** insert if the idempotency key is new; returns the run, or null if it already
   *  exists (duplicate delivery → claim nothing). MUST be atomic (ON CONFLICT). */
  createRun(run: Run): Promise<Run | null>;
  /** atomic claim: only if queued/retrying AND lock free/expired. Returns null otherwise. */
  claim(workerId: string, now: number): Promise<Run | null>;
  save(run: Run): Promise<void>;
  get(id: string): Promise<Run | null>;
  /** waiting runs whose waitingOn + waitingSubject match a fired event resume to queued.
   *  Subject-scoped: approving claim A must never wake the run waiting on claim B. */
  resumeWaiting(eventType: string, now: number, subjectId?: string): Promise<string[]>;
  /** all runs (tests) */
  all(): Promise<Run[]>;
}

export interface WorkerOptions {
  workerId?: string;
  /** seconds per tick */
  intervalMs?: number;
  /** backoff schedule for retrying (seconds), jittered per attempt */
  backoffSeconds?: number[];
  maxAttempts?: number;
  /** injectable clock — tests advance it instead of sleeping */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BACKOFF = [2, 8, 32];

function runKey(ruleId: string, subjectId: string, sourceEventId: string): string {
  // in-memory stores can just concat; real stores hash this (Postgres adapter: sha256)
  return `${ruleId}::${subjectId}::${sourceEventId}`;
}

/** Registry of rules + the worker loop. One instance per app. */
export class RuleEngine {
  private rules = new Map<string, RuleDef>();
  private workerId: string;
  private backoff: number[];
  private maxAttempts: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;

  constructor(public store: RunStore, opts: WorkerOptions = {}) {
    this.workerId = opts.workerId ?? "worker-1";
    this.backoff = opts.backoffSeconds ?? DEFAULT_BACKOFF;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  register(rule: RuleDef): void {
    if (this.rules.has(rule.id)) throw new Error(`rule ${rule.id} already registered`);
    if (!rule.steps.length) throw new Error(`rule ${rule.id} has no steps`);
    this.rules.set(rule.id, rule);
  }

  /** Called for every committed event (subscribed to the EventBus). For each
   *  matching rule: if-condition → createRun (idempotent). */
  async onEvent(event: VertebralEvent): Promise<string[]> {
    const created: string[] = [];
    for (const rule of this.rules.values()) {
      if (rule.when !== event.type) continue;
      if (rule.if && !(await rule.if(event))) continue;
      const run: Run = {
        id: runKey(rule.id, event.subjectId, `${event.type}@${event.occurredAt}@${JSON.stringify(event.ids)}`),
        ruleId: rule.id,
        subjectId: event.subjectId,
        sourceEventId: `${event.type}@${event.occurredAt}`,
        event,
        status: "queued",
        steps: [],
        attempts: 0,
      };
      const createdRun = await this.store.createRun(run);
      if (createdRun) created.push(createdRun.id); // null = duplicate delivery, skipped
    }
    return created;
  }

  /** Resume waiting runs when their event fires (DESIGN §6.6). */
  async onResumeEvent(event: VertebralEvent): Promise<void> {
    await this.store.resumeWaiting(event.type, this.now(), event.subjectId);
  }

  /** One drain pass: claim and execute as many runs as possible. Overlapping
   *  callers are safe — claims are atomic. Returns processed run ids. */
  async tick(): Promise<string[]> {
    const processed: string[] = [];
    let run = await this.store.claim(this.workerId, this.now());
    while (run) {
      processed.push(run.id);
      run = await this.store.claim(this.workerId, this.now());
    }
    await Promise.all(processed.map((id) => this.execute(id)));
    return processed;
  }

  /** Drain until nothing claimable (manual / cron use). */
  async drain(maxPasses = 50): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxPasses; i++) {
      const ids = await this.tick();
      total += ids.length;
      if (!ids.length) break;
    }
    return total;
  }

  private async execute(runId: string): Promise<void> {
    const run = await this.store.get(runId);
    if (!run) return;
    const rule = this.rules.get(run.ruleId);
    if (!rule) { run.status = "failed"; await this.store.save(run); return; }

    run.status = "running";
    run.attempts += 1;
    const prior: Record<string, unknown> = {};
    for (const step of rule.steps) {
      const done = run.steps.find((s) => s.name === step.name && s.status === "ok");
      if (done) { prior[step.name] = done.output; continue; } // checkpoint: never repeat (§6.4)
      try {
        const output = await step.run({ event: run.event, prior });
        // a step may park the run: it returns { waiting: reason, resumeOn: eventType }
        const wait = output as { waiting?: string; resumeOn?: string; resumeSubject?: string };
        if (wait && typeof wait === "object" && wait.waiting) {
          run.status = "waiting";
          run.waitingOn = wait.resumeOn;
          run.waitingSubject = wait.resumeSubject ?? run.subjectId;
          run.steps.push({ name: step.name, status: "ok", output });
          await this.store.save(run);
          return;
        }
        prior[step.name] = output;
        run.steps.push({ name: step.name, status: "ok", output });
      } catch (e) {
        run.steps.push({ name: step.name, status: "failed", output: String(e).slice(0, 300) });
        // §6.5: a failed step NEVER undoes earlier steps — they stay in run.steps
        if (run.attempts >= this.maxAttempts) {
          run.status = "failed";
        } else {
          const delay = (this.backoff[Math.min(run.attempts - 1, this.backoff.length - 1)] ?? 32) * 1000;
          run.status = "retrying";
          run.nextAttemptAt = this.now() + delay;
        }
        await this.store.save(run);
        return;
      }
    }
    run.status = "done";
    await this.store.save(run);
  }

}

/** Utility for rule authors: park a step until an event fires (DESIGN §6.6).
 *  By default it waits for that event on the run's own subject; pass
 *  `resumeSubject` to wait on a related one (e.g. the customer of a voucher). */
export const waitFor = (resumeOn: string, reason: string, resumeSubject?: string) =>
  ({ waiting: reason, resumeOn, ...(resumeSubject ? { resumeSubject } : {}) });

export { inMemoryRunStore } from "./in-memory-store.js";
