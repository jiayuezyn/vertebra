// vertebra actions — DESIGN.md §4: the one path every caller takes.
// UI, API, rules and AI agents resolve to a registered action with:
//   permission → dry-run → approval → run → audit hook.
// Everything else in the app is forbidden from performing a registered
// operation by any other route. That "forbidden" is a convention here; the
// framework's job is to make the right path the easiest path.

import type { Actor } from "@vertebra/core";

export interface ActionContext {
  actor: Actor;
  /** the permission the caller holds — injected by your auth layer; vertebra
   *  checks but never fetches permissions itself (DESIGN.md §8: no auth system). */
  permissions: Iterable<string>;
  /** dry-run flag — resolved from the call, never from the definition alone */
  dryRun?: boolean;
  /** approval grant, when the action's policy required one */
  approval?: { approvedBy: Actor; requestId: string };
  /** integrations: audit sink (DESIGN.md §5 — every attempt is recorded) */
  audit?: (entry: AuditEntry) => void;
  now?: () => string;
}

export interface AuditEntry {
  action: string;
  actor: Actor;
  decision: "granted" | "denied" | "dry-run" | "awaiting-approval" | "approved-run";
  reason?: string;
  subjects?: string[];
  at: string;
}

export interface RunResult<T = unknown> {
  status: "ok" | "dry-run" | "awaiting-approval";
  result?: T;
  /** dry-runs attach the computed plan: the real subjects and numbers */
  plan?: { subjects: string[]; summary: Record<string, unknown> };
}

export interface ActionDef<TArgs = unknown, TResult = unknown> {
  /** namespaced: `module.operation`, e.g. `vouchers.redeem` */
  name: string;
  /** the permission a caller must hold — same string your auth layer issues */
  permission: string;
  /** resolve the subjects this call would touch, WITHOUT side effects.
   *  Required for actions that can bulk or be risky — the dry-run plan. */
  plan?: (args: TArgs, ctx: ActionContext) => Promise<{ subjects: string[]; summary?: Record<string, unknown> }>;
  /** bulk policy: above maxSubjects, a dry-run + approval grant is mandatory */
  bulk?: { maxSubjects: number };
  /** approval policy: none (default), per-call, or threshold by subject count */
  approval?: { mode: "none" } | { mode: "per-call" } | { mode: "threshold"; count: number };
  run: (args: TArgs, ctx: ActionContext) => Promise<TResult>;
}

export class ActionRegistry {
  private actions = new Map<string, ActionDef>();

  register<TArgs, TResult>(def: ActionDef<TArgs, TResult>): void {
    if (this.actions.has(def.name)) throw new Error(`action ${def.name} already registered (one catalogue, one definition)`);
    if (!def.name.includes(".")) throw new Error(`action name must be namespaced module.operation (got ${def.name})`);
    this.actions.set(def.name, def as ActionDef);
  }

  get(name: string): ActionDef {
    const a = this.actions.get(name);
    if (!a) throw new Error(`action ${name} not registered`);
    return a;
  }

  /** The agent tool list: generated from the catalogue, filtered by the
   *  bound user's permissions (DESIGN.md §4.4 — agents are callers, not a side door). */
  toolsFor(permissions: Iterable<string>): { name: string; permission: string; canBulk: boolean }[] {
    const held = new Set(permissions);
    return [...this.actions.values()]
      .filter((a) => held.has(a.permission))
      .map((a) => ({ name: a.name, permission: a.permission, canBulk: !!a.bulk }));
  }

  /** THE one path. Order matters and is not negotiable:
   *  permission → dry-run plan (bulk guard) → approval gate → run. */
  async call<T = unknown>(name: string, args: unknown, ctx: ActionContext): Promise<RunResult<T>> {
    const a = this.get(name);
    const at = (ctx.now ?? (() => new Date().toISOString()))();
    const denied = <AuditEntry>{ action: name, actor: ctx.actor, decision: "denied", at };

    // 1. permission — the caller must hold it, agents included (viaUserId binding
    //    happens upstream: the permissions here ARE the bound user's)
    if (!new Set(ctx.permissions).has(a.permission)) {
      ctx.audit?.({ ...denied, reason: `missing permission ${a.permission}` });
      throw new Error(`action ${name}: caller lacks permission ${a.permission}`);
    }

    // 2. dry-run: resolve the plan for bulk/risky actions — compute, write nothing
    let plan: { subjects: string[]; summary: Record<string, unknown> } | undefined;
    if (a.plan) {
      const raw = await a.plan(args, ctx);
      plan = raw ? { subjects: raw.subjects, summary: raw.summary ?? {} } : undefined;
      if (plan && a.bulk && plan.subjects.length > a.bulk.maxSubjects && !ctx.approval) {
        // over the bulk threshold without an approval grant → mandatory dry-run stop
        ctx.audit?.({ action: name, actor: ctx.actor, decision: ctx.dryRun ? "dry-run" : "awaiting-approval", subjects: plan.subjects, at, reason: `${plan.subjects.length} subjects > bulk.maxSubjects ${a.bulk.maxSubjects}` });
        if (ctx.dryRun) return { status: "dry-run", plan } as RunResult<T>;
        return { status: "awaiting-approval", plan } as RunResult<T>;
      }
    }

    // 3. approval gate
    const needsApproval =
      a.approval?.mode === "per-call" ||
      (a.approval?.mode === "threshold" && !!plan && plan.subjects.length >= a.approval.count);
    if (needsApproval && !ctx.approval) {
      ctx.audit?.({ action: name, actor: ctx.actor, decision: "awaiting-approval", subjects: plan?.subjects, at });
      return { status: "awaiting-approval", plan } as RunResult<T>;
    }

    // 4. dry-run requested → stop here: compute, never touch anything
    if (ctx.dryRun) {
      ctx.audit?.({ action: name, actor: ctx.actor, decision: "dry-run", subjects: plan?.subjects, at });
      return { status: "dry-run", plan } as RunResult<T>;
    }

    // 5. run
    const result = await a.run(args, ctx);
    ctx.audit?.({
      action: name,
      actor: ctx.actor,
      decision: ctx.approval ? "approved-run" : "granted",
      subjects: plan?.subjects,
      at,
      reason: ctx.approval ? `approved by ${(ctx.approval.approvedBy as { id?: string }).id}` : undefined,
    });
    return { status: "ok", result } as RunResult<T>;
  }
}
