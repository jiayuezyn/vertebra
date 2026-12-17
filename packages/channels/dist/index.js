// vertebra channels — DESIGN.md §7: event subscribers that alert; they never
// block the change. A channel outage is a red badge in the dashboard, not a
// failed state change. Every outbound message records an audit row.
export class ChannelHub {
    bus;
    sink;
    systemActor;
    channels = [];
    constructor(bus, sink, systemActor = { kind: "system" }) {
        this.bus = bus;
        this.sink = sink;
        this.systemActor = systemActor;
    }
    /** subscribe a channel to event types (exact or `module.*` wildcard) */
    subscribe(channel, patterns) {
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
    async deliver(channel, event) {
        let send;
        try {
            const { text, recipients } = await channel.render(event);
            const result = await channel.send(text, recipients);
            send = { channel: channel.name, event, text, recipients, ok: result.ok, error: result.error };
        }
        catch (e) {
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
