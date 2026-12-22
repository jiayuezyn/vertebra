// In-memory RunStore implementing the exact semantics the Postgres adapter must
// reproduce (SQL for the adapter ships in packages/rules/src/pg.sql):
//   createRun  → INSERT ... ON CONFLICT DO NOTHING
//   claim      → UPDATE ... WHERE status IN ('queued','retrying')
//                AND (locked_until IS NULL OR locked_until < now)
//                AND (next_attempt_at IS NULL OR next_attempt_at <= now)
//                RETURNING *
import type { Run, RunStore } from "./index.js";

export function inMemoryRunStore(): RunStore & { runs: Map<string, Run> } {
  const runs = new Map<string, Run>();

  return {
    runs,
    async createRun(run) {
      if (runs.has(run.id)) return null; // ON CONFLICT DO NOTHING — duplicate delivery
      runs.set(run.id, { ...run, steps: [...run.steps] });
      return runs.get(run.id)!;
    },
    async claim(workerId, now) {
      for (const run of runs.values()) {
        const lockHeld = !!run.lockedUntil && run.lockedUntil >= now;
        if (lockHeld) continue;
        // lock free (or lease expired = stealable, any status — that is stale-lock recovery)
        const due =
          run.status === "queued" ||
          run.status === "running" || // only reachable here with an expired lease
          (run.status === "retrying" && (run.nextAttemptAt ?? 0) <= now);
        if (!due) continue;
        run.status = "running";
        run.lockedBy = workerId;
        run.lockedUntil = now + 30000; // 30s lease
        return run;
      }
      return null;
    },
    async save(run) {
      // the lock is only held while a run is mid-execution; any saved status
      // (retrying/waiting/done/failed) releases it
      const snapshot = JSON.parse(JSON.stringify(run));
      if (snapshot.status !== "running") { snapshot.lockedBy = undefined; snapshot.lockedUntil = undefined; }
      runs.set(run.id, snapshot);
    },
    async get(id) {
      const r = runs.get(id);
      return r ? JSON.parse(JSON.stringify(r)) : null;
    },
    async resumeWaiting(eventType, _now, subjectId) {
      const resumed: string[] = [];
      for (const run of runs.values()) {
        if (run.status === "waiting" && run.waitingOn === eventType &&
            (subjectId === undefined || run.waitingSubject === undefined || run.waitingSubject === subjectId)) {
          run.status = "queued";
          run.waitingOn = undefined;
          run.waitingSubject = undefined;
          resumed.push(run.id);
        }
      }
      return resumed;
    },
    async all() {
      return [...runs.values()].map((r) => JSON.parse(JSON.stringify(r)));
    },
  };
}
