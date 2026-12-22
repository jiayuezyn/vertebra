// vertebra rules — DESIGN.md §6: rules are data, runs are durable.
// when event → if condition → do steps, executed by a worker that can never
// double-run (idempotency key + atomic claim) and never repeats a succeeded
// step (per-step checkpoints).
const DEFAULT_BACKOFF = [2, 8, 32];
function runKey(ruleId, subjectId, sourceEventId) {
    // in-memory stores can just concat; real stores hash this (Postgres adapter: sha256)
    return `${ruleId}::${subjectId}::${sourceEventId}`;
}
/** Registry of rules + the worker loop. One instance per app. */
export class RuleEngine {
    store;
    rules = new Map();
    workerId;
    backoff;
    maxAttempts;
    now;
    sleep;
    constructor(store, opts = {}) {
        this.store = store;
        this.workerId = opts.workerId ?? "worker-1";
        this.backoff = opts.backoffSeconds ?? DEFAULT_BACKOFF;
        this.maxAttempts = opts.maxAttempts ?? 5;
        this.now = opts.now ?? (() => Date.now());
        this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    }
    register(rule) {
        if (this.rules.has(rule.id))
            throw new Error(`rule ${rule.id} already registered`);
        if (!rule.steps.length)
            throw new Error(`rule ${rule.id} has no steps`);
        this.rules.set(rule.id, rule);
    }
    /** Called for every committed event (subscribed to the EventBus). For each
     *  matching rule: if-condition → createRun (idempotent). */
    async onEvent(event) {
        const created = [];
        for (const rule of this.rules.values()) {
            if (rule.when !== event.type)
                continue;
            if (rule.if && !(await rule.if(event)))
                continue;
            const run = {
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
            if (createdRun)
                created.push(createdRun.id); // null = duplicate delivery, skipped
        }
        return created;
    }
    /** Resume waiting runs when their event fires (DESIGN §6.6). */
    async onResumeEvent(event) {
        await this.store.resumeWaiting(event.type, this.now(), event.subjectId);
    }
    /** One drain pass: claim and execute as many runs as possible. Overlapping
     *  callers are safe — claims are atomic. Returns processed run ids. */
    async tick() {
        const processed = [];
        let run = await this.store.claim(this.workerId, this.now());
        while (run) {
            processed.push(run.id);
            run = await this.store.claim(this.workerId, this.now());
        }
        await Promise.all(processed.map((id) => this.execute(id)));
        return processed;
    }
    /** Drain until nothing claimable (manual / cron use). */
    async drain(maxPasses = 50) {
        let total = 0;
        for (let i = 0; i < maxPasses; i++) {
            const ids = await this.tick();
            total += ids.length;
            if (!ids.length)
                break;
        }
        return total;
    }
    async execute(runId) {
        const run = await this.store.get(runId);
        if (!run)
            return;
        const rule = this.rules.get(run.ruleId);
        if (!rule) {
            run.status = "failed";
            await this.store.save(run);
            return;
        }
        run.status = "running";
        run.attempts += 1;
        const prior = {};
        for (const step of rule.steps) {
            const done = run.steps.find((s) => s.name === step.name && s.status === "ok");
            if (done) {
                prior[step.name] = done.output;
                continue;
            } // checkpoint: never repeat (§6.4)
            try {
                const output = await step.run({ event: run.event, prior });
                // a step may park the run: it returns { waiting: reason, resumeOn: eventType }
                const wait = output;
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
            }
            catch (e) {
                run.steps.push({ name: step.name, status: "failed", output: String(e).slice(0, 300) });
                // §6.5: a failed step NEVER undoes earlier steps — they stay in run.steps
                if (run.attempts >= this.maxAttempts) {
                    run.status = "failed";
                }
                else {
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
export const waitFor = (resumeOn, reason, resumeSubject) => ({ waiting: reason, resumeOn, ...(resumeSubject ? { resumeSubject } : {}) });
export { inMemoryRunStore } from "./in-memory-store.js";
