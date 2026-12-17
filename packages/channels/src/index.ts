// vertebra channels — DESIGN.md §7: event subscribers that alert; they never
// block the change. A channel outage is a red badge in the dashboard, not a
// failed state change. Every outbound message records an audit row.

import { type EventBus, type VertebralEvent, type Actor } from "@vertebra/core";
import { AuditSink } from "@vertebra/audit";

export interface ChannelSend {
  channel: string;
  event: VertebralEvent;
  text: string;
  recipients: string[];
  ok: boolean;
  error?: string;
}

export interface Channel {
  name: string;
  /** render IDs → human text AT SEND TIME, with the viewer's permissions
   *  (the event itself carries IDs only — DESIGN.md §2.1) */
  render(event: VertebralEvent): Promise<{ text: string; recipients: string[] }>;
  /** must never throw — failures are recorded, not propagated */
  send(text: string, recipients: string[]): Promise<{ ok: boolean; error?: string }>;
}

export class ChannelHub {
  private channels: Channel[] = [];
  constructor(
    private bus: EventBus,
    private sink: AuditSink,
    private systemActor: Actor = { kind: "system" },
  ) {}

  /** subscribe a channel to event types (exact or `module.*` wildcard) */
  subscribe(channel: Channel, patterns: string[]): void {
    this.channels.push(channel);
    for (const pattern of patterns) {
      this.bus.on(pattern, (event) => this.deliver(channel, event));
      if (pattern.endsWith(".*")) {
        const prefix = pattern.slice(0, -1); // keep trailing dot
        this.bus.on(`${prefix}*`, (event) => this.deliver(channel, event));
      }
    }
  }

  /** never throws — channels alert, they never block the change (§7) */
  private async deliver(channel: Channel, event: VertebralEvent): Promise<void> {
    let send: ChannelSend;
    try {
      const { text, recipients } = await channel.render(event);
      const result = await channel.send(text, recipients);
      send = { channel: channel.name, event, text, recipients, ok: result.ok, error: result.error };
    } catch (e) {
      send = { channel: channel.name, event, text: "", recipients: [], ok: false, error: String(e).slice(0, 200) };
    }
    await this.sink.append({
      at: new Date().toISOString(),
      action: `notify.${channel.name}`,
      actor: this.systemActor,
      subject: `${event.type}:${event.subjectId}`,
      after: { ok: send.ok, error: send.error, recipients: send.recipients.length },
      why: "channel delivery",
    });
  }
}
