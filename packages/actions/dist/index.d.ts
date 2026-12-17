import type { Actor } from "@vertebra/core";
export interface ActionContext {
    actor: Actor;
    /** the permission the caller holds — injected by your auth layer; vertebra
     *  checks but never fetches permissions itself (DESIGN.md §8: no auth system). */
    permissions: Iterable<string>;
    /** dry-run flag — resolved from the call, never from the definition alone */
    dryRun?: boolean;
    /** approval grant, when the action's policy required one */
    approval?: {
        approvedBy: Actor;
        requestId: string;
    };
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
    plan?: {
        subjects: string[];
        summary: Record<string, unknown>;
    };
}
export interface ActionDef<TArgs = unknown, TResult = unknown> {
    /** namespaced: `module.operation`, e.g. `vouchers.redeem` */
    name: string;
    /** the permission a caller must hold — same string your auth layer issues */
    permission: string;
    /** resolve the subjects this call would touch, WITHOUT side effects.
     *  Required for actions that can bulk or be risky — the dry-run plan. */
    plan?: (args: TArgs, ctx: ActionContext) => Promise<{
        subjects: string[];
        summary?: Record<string, unknown>;
    }>;
    /** bulk policy: above maxSubjects, a dry-run + approval grant is mandatory */
    bulk?: {
        maxSubjects: number;
    };
    /** approval policy: none (default), per-call, or threshold by subject count */
    approval?: {
        mode: "none";
    } | {
        mode: "per-call";
    } | {
        mode: "threshold";
        count: number;
    };
    run: (args: TArgs, ctx: ActionContext) => Promise<TResult>;
}
export declare class ActionRegistry {
    private actions;
    register<TArgs, TResult>(def: ActionDef<TArgs, TResult>): void;
    get(name: string): ActionDef;
    /** The agent tool list: generated from the catalogue, filtered by the
     *  bound user's permissions (DESIGN.md §4.4 — agents are callers, not a side door). */
    toolsFor(permissions: Iterable<string>): {
        name: string;
        permission: string;
        canBulk: boolean;
    }[];
    /** THE one path. Order matters and is not negotiable:
     *  permission → dry-run plan (bulk guard) → approval gate → run. */
    call<T = unknown>(name: string, args: unknown, ctx: ActionContext): Promise<RunResult<T>>;
}
