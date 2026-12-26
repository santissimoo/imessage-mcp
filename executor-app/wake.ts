type Incoming = { sender: string; text: string; attachments_count: number };

export type WakeEvent = {
  watcher_id: string;
  event_key: string;
  chat_id: number | null;
  after_rowid: number;
  latest_rowid: number;
  message_count: number;
};

// T3 truncates logged webhook bodies at 64 KiB. Reserve space for the envelope
// and account for JSON escaping (up to six bytes per UTF-16 code unit).
const textLimit = 10_000;
const truncated = "… [truncated: use the row range for the rest]";

export function messagesText(messages: Incoming[]) {
  let text = "";
  for (const message of messages) {
    const count = message.attachments_count;
    const attachments = count ? `[${count} attachment${count === 1 ? "" : "s"}]` : "";
    const body = [message.text, attachments].filter(Boolean).join(" ") || "[no text]";
    text += `${text ? "\n" : ""}${message.sender || "unknown"}: ${body}`;
    if (text.length > textLimit) {
      return text.slice(0, textLimit - truncated.length).replace(/[\uD800-\uDBFF]$/, "") + truncated;
    }
  }
  return text;
}

export function ackWake(event: WakeEvent, attempt: number, text: string | null) {
  return {
    source: "conversation",
    provider: "imessage",
    watchId: event.watcher_id,
    watcherId: event.watcher_id,
    eventKey: event.event_key,
    key: event.event_key,
    deliveryKey: `${event.event_key}#${attempt}`,
    attempt,
    requireAck: true,
    chatId: event.chat_id,
    afterRowId: event.after_rowid,
    latestRowId: event.latest_rowid,
    messageCount: event.message_count,
    ...(text === null ? {} : { messagesText: text }),
    ackWith: `tools["apple-messages-v2"].watches.ack({ id: "${event.watcher_id}", keys: ["${event.event_key}"] })`,
  };
}
