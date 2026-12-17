import { describe, it, expect, vi } from "vitest";
import { EventBus, type VertebralEvent, type Actor } from "@vertebra/core";
import { InMemoryAuditSink } from "@vertebra/audit";
import { ChannelHub, type Channel } from "../src/index.js";

const event = (type: string, subjectId: string): VertebralEvent => ({
  type, occurredAt: "2026-12-16T10:00:00Z", actor: { kind: "user", id: "c" }, subjectId, ids: { subjectId },
});
const sink = new InMemoryAuditSink();

function fakeChannel(name: string, fail = false): Channel & { sends: unknown[] } {
  const sends: unknown[] = [];
  return {
    name,
    sends,
    render: async (e) => ({ text: `${e.type} on ${e.subjectId}`, recipients: ["ops-team"] }),
    send: async (text) => { sends.push(text); if (fail) return { ok: false, error: "503" }; return { ok: true }; },
  };
}

describe("channels: alert, never block (DESIGN.md §7)", () => {
  it("a delivered event lands in the channel AND an audit row is written", async () => {
    const bus = new EventBus();
    const ch = fakeChannel("slack");
    new ChannelHub(bus, sink).subscribe(ch, ["voucher.redeemed"]);
    await bus.publish(event("voucher.redeemed", "V123"));
    expect(ch.sends).toEqual(["voucher.redeemed on V123"]);
    const row = sink.records.at(-1)!;
    expect(row.action).toBe("notify.slack");
    expect(row.after).toMatchObject({ ok: true, recipients: 1 });
  });

  it("a channel outage NEVER throws into the publisher — failure is recorded, not propagated", async () => {
    const bus = new EventBus();
    const ch = fakeChannel("slack", true);
    new ChannelHub(bus, sink).subscribe(ch, ["voucher.redeemed"]);
    await expect(bus.publish(event("voucher.redeemed", "V123"))).resolves.toBeUndefined(); // state change unaffected
    const row = sink.records.at(-1)!;
    expect(row.after).toMatchObject({ ok: false, error: "503" });
  });

  it("a channel that throws in render is contained the same way", async () => {
    const bus = new EventBus();
    const bad: Channel = { name: "broken", render: async () => { throw new Error("render exploded"); }, send: async () => ({ ok: true }) };
    new ChannelHub(bus, sink).subscribe(bad, ["voucher.redeemed"]);
    await expect(bus.publish(event("voucher.redeemed", "V999"))).resolves.toBeUndefined();
    expect(sink.records.at(-1)!.after!.ok).toBe(false);
  });

  it("other subscribers still run even if the channel fails (bus fan-out unaffected)", async () => {
    const bus = new EventBus();
    const other = vi.fn();
    const ch = fakeChannel("slack", true);
    bus.on("voucher.redeemed", other);
    new ChannelHub(bus, sink).subscribe(ch, ["voucher.redeemed"]);
    await bus.publish(event("voucher.redeemed", "V1"));
    expect(other).toHaveBeenCalledTimes(1);
    expect(ch.sends).toHaveLength(1); // attempted, failed, recorded
  });
});
