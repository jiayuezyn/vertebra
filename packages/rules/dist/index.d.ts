import type { VertebralEvent } from "@vertebra/core";
export interface RuleDef {
    id: string;
    /** event type this rule matches (exactly one — a rule matching many events
     *  is several rules; keeps the idempotency key simple) */
    when: string;
    /** optional predicate over { event, subject state lookup via ctx }; false = skip (no run row) */
    if?: (event: VertebralEvent) => boolean | Promise<boolean>;
    /** steps in order; each gets the event + prior outputs. */
    steps: {
        name: string;
        run: (input: StepInput) => Promise<unknown>;
    }[];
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
    id: string;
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
    waitingOn?: string;
    waitingSubject?: string;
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
/** Registry of rules + the worker loop. One instance per app. */
export declare class RuleEngine {
    store: RunStore;
    private rules;
    private workerId;
    private backoff;
    private maxAttempts;
    readonly now: () => number;
    readonly sleep: (ms: number) => Promise<void>;
    constructor(store: RunStore, opts?: WorkerOptions);
    register(rule: RuleDef): void;
    /** Called for every committed event (subscribed to the EventBus). For each
     *  matching rule: if-condition → createRun (idempotent). */
    onEvent(event: VertebralEvent): Promise<string[]>;
    /** Resume waiting runs when their event fires (DESIGN §6.6). */
    onResumeEvent(event: VertebralEvent): Promise<void>;
    /** One drain pass: claim and execute as many runs as possible. Overlapping
     *  callers are safe — claims are atomic. Returns processed run ids. */
    tick(): Promise<string[]>;
    /** Drain until nothing claimable (manual / cron use). */
    drain(maxPasses?: number): Promise<number>;
    private execute;
}
/** Utility for rule authors: park a step until an event fires (DESIGN §6.6).
 *  By default it waits for that event on the run's own subject; pass
 *  `resumeSubject` to wait on a related one (e.g. the customer of a voucher). */
export declare const waitFor: (resumeOn: string, reason: string, resumeSubject?: string) => {
    resumeSubject?: string | undefined;
    waiting: string;
    resumeOn: string;
};
export { inMemoryRunStore } from "./in-memory-store.js";
