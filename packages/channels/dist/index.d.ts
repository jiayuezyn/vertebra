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
    render(event: VertebralEvent): Promise<{
        text: string;
        recipients: string[];
    }>;
    /** must never throw — failures are recorded, not propagated */
    send(text: string, recipients: string[]): Promise<{
        ok: boolean;
        error?: string;
    }>;
}
export declare class ChannelHub {
    private bus;
    private sink;
    private systemActor;
    private channels;
    constructor(bus: EventBus, sink: AuditSink, systemActor?: Actor);
    /** subscribe a channel to event types (exact or `module.*` wildcard) */
    subscribe(channel: Channel, patterns: string[]): void;
    /** never throws — channels alert, they never block the change (§7) */
    private deliver;
}
