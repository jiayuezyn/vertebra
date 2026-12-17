// vertebra actions — DESIGN.md §4: the one path every caller takes.
// UI, API, rules and AI agents resolve to a registered action with:
//   permission → dry-run → approval → run → audit hook.
// Everything else in the app is forbidden from performing a registered
// operation by any other route. That "forbidden" is a convention here; the
// framework's job is to make the right path the easiest path.
export class ActionRegistry {
    actions = new Map();
    register(def) {
        if (this.actions.has(def.name))
            throw new Error(`action ${def.name} already registered (one catalogue, one definition)`);
        if (!def.name.includes("."))
            throw new Error(`action name must be namespaced module.operation (got ${def.name})`);
        this.actions.set(def.name, def);
    }
    get(name) {
        const a = this.actions.get(name);
        if (!a)
            throw new Error(`action ${name} not registered`);
        return a;
    }
    /** The agent tool list: generated from the catalogue, filtered by the
     *  bound user's permissions (DESIGN.md §4.4 — agents are callers, not a side door). */
    toolsFor(permissions) {
        const held = new Set(permissions);
        return [...this.actions.values()]
            .filter((a) => held.has(a.permission))
            .map((a) => ({ name: a.name, permission: a.permission, canBulk: !!a.bulk }));
    }
    /** THE one path. Order matters and is not negotiable:
     *  permission → dry-run plan (bulk guard) → approval gate → run. */
    async call(name, args, ctx) {
        const a = this.get(name);
        const at = (ctx.now ?? (() => new Date().toISOString()))();
        const denied = { action: name, actor: ctx.actor, decision: "denied", at };
        // 1. permission — the caller must hold it, agents included (viaUserId binding
        //    happens upstream: the permissions here ARE the bound user's)
        if (!new Set(ctx.permissions).has(a.permission)) {
            ctx.audit?.({ ...denied, reason: `missing permission ${a.permission}` });
            throw new Error(`action ${name}: caller lacks permission ${a.permission}`);
        }
        // 2. dry-run: resolve the plan for bulk/risky actions — compute, write nothing
        let plan;
        if (a.plan) {
            const raw = await a.plan(args, ctx);
            plan = raw ? { subjects: raw.subjects, summary: raw.summary ?? {} } : undefined;
            if (plan && a.bulk && plan.subjects.length > a.bulk.maxSubjects && !ctx.approval) {
                // over the bulk threshold without an approval grant → mandatory dry-run stop
                ctx.audit?.({ action: name, actor: ctx.actor, decision: ctx.dryRun ? "dry-run" : "awaiting-approval", subjects: plan.subjects, at, reason: `${plan.subjects.length} subjects > bulk.maxSubjects ${a.bulk.maxSubjects}` });
                if (ctx.dryRun)
                    return { status: "dry-run", plan };
                return { status: "awaiting-approval", plan };
            }
        }
        // 3. approval gate
        const needsApproval = a.approval?.mode === "per-call" ||
            (a.approval?.mode === "threshold" && !!plan && plan.subjects.length >= a.approval.count);
        if (needsApproval && !ctx.approval) {
            ctx.audit?.({ action: name, actor: ctx.actor, decision: "awaiting-approval", subjects: plan?.subjects, at });
            return { status: "awaiting-approval", plan };
        }
        // 4. dry-run requested → stop here: compute, never touch anything
        if (ctx.dryRun) {
            ctx.audit?.({ action: name, actor: ctx.actor, decision: "dry-run", subjects: plan?.subjects, at });
            return { status: "dry-run", plan };
        }
        // 5. run
        const result = await a.run(args, ctx);
        ctx.audit?.({
            action: name,
            actor: ctx.actor,
            decision: ctx.approval ? "approved-run" : "granted",
            subjects: plan?.subjects,
            at,
            reason: ctx.approval ? `approved by ${ctx.approval.approvedBy.id}` : undefined,
        });
        return { status: "ok", result };
    }
}
