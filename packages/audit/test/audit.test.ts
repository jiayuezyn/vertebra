import { describe, it, expect } from "vitest";
import { InMemoryAuditSink, maskFields, auditRecorder } from "../src/index.js";

describe("append-only + masking (DESIGN.md §5)", () => {
  it("diffs are PII-masked by default, non-PII fields pass through", async () => {
    const sink = new InMemoryAuditSink();
    await sink.append({
      at: "2026-12-16T10:00:00Z",
      action: "vouchers.redeem",
      actor: { kind: "user", id: "clerk1" },
      subject: "vouchers:V123",
      before: { state: "ACTIVE", holderName: "Jane Tan" },
      after: { state: "REDEEMED", holderName: "Jane Tan" },
    });
    const rec = sink.records[0];
    expect(rec.before!.holderName).toBe("[masked]");
    expect(rec.after!.holderName).toBe("[masked]");
    expect(rec.before!.state).toBe("ACTIVE");
    expect(rec.seq).toBe(1);
  });

  it("records are append-only: the sink holds a copy, caller mutation does not rewrite history", async () => {
    const sink = new InMemoryAuditSink();
    const rec = { at: "t", action: "x", actor: { kind: "system" as const }, subject: "s", after: { note: "keep" } };
    await sink.append(rec);
    rec.after!.note = "tampered";
    expect(sink.records[0].after!.note).toBe("keep");
  });

  it("queries are logged with who asked (reads-of-audit are auditable)", async () => {
    const sink = new InMemoryAuditSink();
    await sink.append({ at: "t", action: "a", actor: { kind: "system" }, subject: "s1" });
    await sink.query({ kind: "user", id: "clerk9" }, { subject: "s1" });
    expect(sink.readLog).toHaveLength(1);
    expect(sink.readLog[0].by).toEqual({ kind: "user", id: "clerk9" });
  });

  it("auditRecorder wires into ActionContext.audit with a timestamp", async () => {
    const sink = new InMemoryAuditSink();
    const audit = auditRecorder(sink);
    await audit({ action: "vouchers.redeem", actor: { kind: "agent", id: "a1", viaUserId: "A12" }, subject: "vouchers:V123", decision: "granted" } as never);
    expect(sink.records[0].actor).toEqual({ kind: "agent", id: "a1", viaUserId: "A12" });
    expect(sink.records[0].at).toBeTruthy();
  });
});
