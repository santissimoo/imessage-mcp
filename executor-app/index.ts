import { accountRouter, array, boolean, defineApp, json, mutation, number, object, query, router, string, userInterval, type MutationContext, type QueryContext } from "apps";
import { darkIconDataUri, iconDataUri } from "./icon.js";
import { provider, serverUrl } from "./provider.js";

const requirements = { user: { accounts: { service: provider.many() } } };
type Context = QueryContext<typeof requirements>;
type WriteContext = MutationContext<typeof requirements>;
type ServerAccount = Context["user"]["accounts"]["service"][number];
type ServerContext = Pick<Context, "fetch" | "signal">;

const requestTimeoutMs = 90_000;
const boundedSignal = (signal: AbortSignal | undefined) => AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(requestTimeoutMs)]);

type ToolResult = { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] };

// Streamable HTTP answers a POST with either JSON or a one-event SSE stream.
function parseRpcResponse(contentType: string, body: string) {
  if (!contentType.includes("text/event-stream")) return JSON.parse(body) as { result?: ToolResult; error?: { message?: string } };
  const data = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("");
  return JSON.parse(data) as { result?: ToolResult; error?: { message?: string } };
}

async function callMessages(ctx: ServerContext, account: ServerAccount, tool: string, input: Record<string, unknown>) {
  const defined = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
  const response = await ctx
    .fetch(serverUrl, {
      method: "POST",
      signal: boundedSignal(ctx.signal),
      headers: {
        authorization: `Bearer ${account.fields.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: defined } }),
    })
    .catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`imessage-mcp is not reachable at ${serverUrl} (${reason}). Run \`imessage-mcp install\` on this Mac.`);
    });
  if (response.status === 401) throw new Error("imessage-mcp refused this account's token. Reconnect the account with the contents of ~/Library/Application Support/imessage-mcp/token.");
  if (!response.ok) throw new Error(`imessage-mcp answered ${response.status}.`);
  const rpc = parseRpcResponse(response.headers.get("content-type") ?? "", await response.text());
  if (rpc.error) throw new Error(rpc.error.message ?? "imessage-mcp failed.");
  const text = rpc.result?.content?.find((part) => part.type === "text")?.text ?? "";
  if (rpc.result?.isError) throw new Error(text || `${tool} failed.`);
  return (rpc.result?.structuredContent ?? JSON.parse(text)) as Record<string, unknown>;
}

const Chat = object({
  id: number(),
  name: string(),
  identifier: string(),
  guid: string(),
  service: string(),
  is_group: boolean(),
  participants: array(string()),
  last_message_at: json().optional(),
});
const Attachment = object({
  filename: string(),
  transfer_name: string(),
  uti: string(),
  mime_type: string(),
  total_bytes: number(),
  is_sticker: boolean(),
  missing: boolean(),
  path: string(),
});
const Message = object({
  id: number(),
  chat_id: json(),
  guid: json(),
  sender: string(),
  is_from_me: boolean(),
  text: string(),
  created_at: string(),
  service: json(),
  attachments_count: number(),
  attachments: array(Attachment).optional(),
  reply_to_guid: json(),
  edited_at: json(),
  unsent_at: json(),
});
type MessageRow = { id: number; sender: string; is_from_me: boolean; text: string; attachments_count: number };
const Messages = object({ messages: array(Message) });

const messageQueries = (account: ServerAccount) =>
  router({
    list_chats: query(
      {
        description: "List Messages chats, most recently active first, with their participants. The id is what get_history, get_chat, send_message and watchConversation take.",
        input: object({ limit: number().default(20) }),
        output: object({ chats: array(Chat) }),
      },
      async (ctx: Context, input) => callMessages(ctx, account, "list_chats", input) as Promise<never>,
    ),
    get_chat: query(
      {
        description: "One chat's name, identifier, guid, service and participants.",
        input: object({ chat_id: number() }),
        output: Chat,
      },
      async (ctx: Context, input) => callMessages(ctx, account, "get_chat", input) as Promise<never>,
    ),
    get_history: query(
      {
        description:
          "Messages in one chat, newest first. start and end are ISO 8601 times. attachments: true adds each attachment's file path, type and size. Tapbacks are left out.",
        input: object({
          chat_id: number(),
          limit: number().default(50),
          start: string().optional(),
          end: string().optional(),
          attachments: boolean().default(false),
        }),
        output: Messages,
      },
      async (ctx: Context, input) => callMessages(ctx, account, "get_history", input) as Promise<never>,
    ),
    search_messages: query(
      {
        description: 'Find messages across all chats whose text contains the query, newest first. Case-insensitive. match: "exact" matches the whole message.',
        input: object({ query: string({ minLength: 1 }), match: string().default("contains"), limit: number().default(20) }),
        output: Messages,
      },
      async (ctx: Context, input) => callMessages(ctx, account, "search_messages", input) as Promise<never>,
    ),
    get_new_messages: query(
      {
        description:
          "Messages newer than a cursor, oldest first. Call without after_rowid for the current cursor, then pass the returned next_rowid. Optionally one chat only. watchConversation does this for you every minute.",
        input: object({ after_rowid: number().optional(), chat_id: number().optional(), limit: number().default(100) }),
        output: object({ messages: array(Message), next_rowid: number() }),
      },
      async (ctx: Context, input) => callMessages(ctx, account, "get_new_messages", input) as Promise<never>,
    ),
  });

const messageMutations = (account: ServerAccount) =>
  router({
    send_message: mutation(
      {
        description:
          "Send an iMessage from this Mac's Messages account. Never falls back to SMS. Only send to a recipient the user named or a standing instruction covers. Pass `to` (phone number in E.164 or Apple ID email) for one person, or `chat_id` from list_chats for an existing chat such as a group. dry_run: true resolves the target without sending.",
        input: object({ to: string().optional(), text: string({ minLength: 1 }), chat_id: number().optional(), dry_run: boolean().optional() }),
        output: object({ sent: boolean(), service: string(), target: json(), dry_run: boolean().optional() }),
      },
      async (ctx: WriteContext, input) => callMessages(ctx, account, "send_message", input) as Promise<never>,
    ),
  });

type Watch = {
  chat_id: number;
  t3_thread: string;
  webhook_url: string;
  include_message_text: number;
  last_seen_rowid: number;
  expires_at: number;
  wakes: number;
  last_polled_at: number | null;
  last_ok_at: number | null;
  last_error: string | null;
  error_count: number;
};
type WakePayload = {
  chatId: number;
  latestRowId: number;
  afterRowId: number;
  messageCount: number;
  messagesText?: string;
  source: "conversation";
  key: string;
};

const maxActiveWatches = 30;
const maxWakesPerWatch = 20;
const maxWatchHours = 168;
const maxMessagesPerPoll = 200;
const maxStoredErrorLength = 600;
const t3WebhookHost = "relay.t3.codes";
const webhookGoneStatuses = [404, 409, 410];
const watchKey = "chat_id = ? AND t3_thread = ?";

function requireT3WebhookUrl(webhookUrl: string) {
  const url = URL.canParse(webhookUrl) ? new URL(webhookUrl) : null;
  if (url?.protocol !== "https:" || url.hostname !== t3WebhookHost) throw new Error(`webhookUrl must be a T3 webhook URL on https://${t3WebhookHost}.`);
}

function firstAccount(ctx: Pick<Context, "user">) {
  const account = ctx.user.accounts.service[0];
  if (!account) throw new Error("No Apple Messages account is linked to this app.");
  return account;
}

const isoOrNull = (epochMs: number | null) => (epochMs === null ? null : new Date(epochMs).toISOString());

const WatchSummary = object({
  kind: string(),
  chatId: number(),
  t3Thread: string(),
  lastSeenRowId: number(),
  includeMessageText: boolean(),
  expiresAt: string(),
  wakes: number(),
  lastPolledAt: json(),
  lastOkAt: json(),
  lastError: json(),
  errorCount: number(),
});

const toWatchSummary = (watch: Watch) => ({
  kind: "conversation",
  chatId: watch.chat_id,
  t3Thread: watch.t3_thread,
  lastSeenRowId: watch.last_seen_rowid,
  includeMessageText: Boolean(watch.include_message_text),
  expiresAt: new Date(watch.expires_at).toISOString(),
  wakes: watch.wakes,
  lastPolledAt: isoOrNull(watch.last_polled_at),
  lastOkAt: isoOrNull(watch.last_ok_at),
  lastError: watch.last_error,
  errorCount: watch.error_count,
});

// Also rejects a chat id that does not exist, before a watch that could never fire is stored.
async function currentCursorOfChat(ctx: WriteContext, chatId: number) {
  const account = firstAccount(ctx);
  await callMessages(ctx, account, "get_chat", { chat_id: chatId });
  return (await callMessages(ctx, account, "get_new_messages", {})).next_rowid as number;
}

const watchConversation = mutation(
  {
    description:
      "Wake a T3 thread when someone else sends a message in a Messages chat. chatId is a chat id from list_chats. webhookUrl is the URL of a T3 webhook task (schedule_task, type webhook) bound to that T3 thread; it is a secret, stored only here and never returned. The app checks once per minute for replies after sinceRowId (default: the newest message now). Set includeMessageText to false to wake with chatId, afterRowId, latestRowId and messageCount, then read replies with get_new_messages. The default includes message text for new watches. Calling again renews the watch and preserves its payload setting unless you supply includeMessageText. It ends after `hours`, 20 deliveries, or when the webhook task is deleted.",
    input: object({
      chatId: number(),
      t3Thread: string({ minLength: 1 }),
      webhookUrl: string({ minLength: 1 }),
      hours: number().default(72),
      sinceRowId: number().optional(),
      includeMessageText: boolean().optional(),
    }),
    output: WatchSummary,
  },
  async (ctx: WriteContext, { chatId, t3Thread, webhookUrl, hours, sinceRowId, includeMessageText }) => {
    requireT3WebhookUrl(webhookUrl);
    const lastSeenRowId = sinceRowId ?? (await currentCursorOfChat(ctx, chatId));
    const now = Date.now();
    const expiresAt = now + Math.min(Math.max(hours, 1), maxWatchHours) * 3_600_000;
    const messageTextSetting = includeMessageText === undefined ? null : Number(includeMessageText);
    const { others } = ctx.sql.exec<{ others: number }>(`SELECT COUNT(*) AS others FROM watches WHERE expires_at > ? AND NOT (${watchKey})`, now, chatId, t3Thread).one();
    if (others >= maxActiveWatches) throw new Error(`Already watching ${maxActiveWatches} Messages chats; unwatch one first.`);
    return toWatchSummary(
      ctx.sql
        .exec<Watch>(
          `INSERT INTO watches (chat_id, t3_thread, webhook_url, last_seen_rowid, expires_at, include_message_text) VALUES (?, ?, ?, ?, ?, COALESCE(?, 1))
           ON CONFLICT (chat_id, t3_thread) DO UPDATE SET webhook_url = excluded.webhook_url, expires_at = excluded.expires_at, wakes = 0,
             include_message_text = COALESCE(?, watches.include_message_text), last_error = NULL, error_count = 0
           RETURNING *`,
          chatId,
          t3Thread,
          webhookUrl,
          lastSeenRowId,
          expiresAt,
          messageTextSetting,
          messageTextSetting,
        )
        .one(),
    );
  },
);

const unwatchConversation = mutation(
  {
    description: "Stop waking a T3 thread for new messages in a Messages chat.",
    input: object({ chatId: number(), t3Thread: string({ minLength: 1 }) }),
    output: object({ removed: boolean() }),
  },
  async (ctx: WriteContext, { chatId, t3Thread }) => ({
    removed: ctx.sql.exec(`DELETE FROM watches WHERE ${watchKey} RETURNING chat_id`, chatId, t3Thread).toArray().length > 0,
  }),
);

const listWatches = query(
  {
    description:
      "List active Messages watches, optionally only one T3 thread's, each with lastPolledAt, lastOkAt (the last poll that succeeded), lastError and errorCount (failed polls in a row). Never returns webhook URLs.",
    input: object({ t3Thread: string().optional() }),
    output: array(WatchSummary),
  },
  async (ctx: Context, { t3Thread }) =>
    ctx.sql
      .exec<Watch>("SELECT * FROM watches WHERE expires_at > ? AND (? IS NULL OR t3_thread = ?) ORDER BY expires_at", Date.now(), t3Thread ?? null, t3Thread ?? null)
      .toArray()
      .map(toWatchSummary),
);

async function postWake(ctx: ServerContext, webhookUrl: string, payload: WakePayload) {
  try {
    const response = await ctx.fetch(webhookUrl, {
      method: "POST",
      signal: boundedSignal(ctx.signal),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, attempt: 1, deliveryKey: `${payload.key}#1` }),
    });
    return { ok: response.ok, status: response.status, gone: webhookGoneStatuses.includes(response.status) };
  } catch {
    throw new Error("T3 webhook request failed; will retry next poll.");
  }
}

const describeMessage = (message: MessageRow) => {
  const attachments = message.attachments_count > 0 ? ` [${message.attachments_count} attachment${message.attachments_count === 1 ? "" : "s"}]` : "";
  return `${message.sender || "unknown"}: ${message.text}${attachments}`;
};

async function pollWatch(ctx: WriteContext, account: ServerAccount, watch: Watch): Promise<"idle" | "delivered" | "ended"> {
  const key = [watch.chat_id, watch.t3_thread] as const;
  const page = await callMessages(ctx, account, "get_new_messages", { after_rowid: watch.last_seen_rowid, chat_id: watch.chat_id, limit: maxMessagesPerPoll });
  const newer = page.messages as MessageRow[];
  if (newer.length === 0) return "idle";
  const newestSeenRowId = page.next_rowid as number;
  const received = newer.filter((message) => !message.is_from_me);
  if (received.length === 0) {
    ctx.sql.exec(`UPDATE watches SET last_seen_rowid = ? WHERE ${watchKey}`, newestSeenRowId, ...key);
    return "idle";
  }
  const latestRowId = received[received.length - 1].id;
  const payload: WakePayload = {
    chatId: watch.chat_id,
    afterRowId: watch.last_seen_rowid,
    latestRowId,
    messageCount: received.length,
    source: "conversation",
    key: `${watch.chat_id}:${latestRowId}`,
  };
  if (watch.include_message_text) payload.messagesText = received.map(describeMessage).join("\n");
  const response = await postWake(ctx, watch.webhook_url, payload);
  if (response.gone || (response.ok && watch.wakes + 1 >= maxWakesPerWatch)) {
    ctx.sql.exec(`DELETE FROM watches WHERE ${watchKey}`, ...key);
    return response.ok ? "delivered" : "ended";
  }
  if (!response.ok) throw new Error(`T3 webhook answered ${response.status}; will retry next poll.`);
  ctx.sql.exec(`UPDATE watches SET last_seen_rowid = ?, wakes = wakes + 1 WHERE ${watchKey}`, newestSeenRowId, ...key);
  return "delivered";
}

function storedError(error: unknown, webhookUrl: string) {
  const message = error instanceof Error ? error.message : "Poll failed.";
  return message.includes(webhookUrl) || message.includes(t3WebhookHost) ? "Poll failed." : message.slice(0, maxStoredErrorLength);
}

const pollWatches = mutation(
  {
    description: "Check every Messages watch once and wake T3 threads whose chats have new messages. Runs every minute on the pollWatches schedule.",
    input: object({}),
    output: object({ checked: number(), delivered: number(), ended: number(), errors: array(object({ chatId: number(), error: string() })) }),
  },
  async (ctx: WriteContext) => {
    const now = Date.now();
    const expired = ctx.sql.exec("DELETE FROM watches WHERE expires_at <= ? RETURNING chat_id", now).toArray().length;
    const watches = ctx.sql.exec<Watch>("SELECT * FROM watches ORDER BY expires_at").toArray();
    const summary = { checked: watches.length, delivered: 0, ended: expired, errors: [] as { chatId: number; error: string }[] };
    for (const watch of watches) {
      const key = [watch.chat_id, watch.t3_thread] as const;
      try {
        const outcome = await pollWatch(ctx, firstAccount(ctx), watch);
        if (outcome === "delivered") summary.delivered++;
        if (outcome === "ended") summary.ended++;
        ctx.sql.exec(`UPDATE watches SET last_polled_at = ?, last_ok_at = ?, last_error = NULL, error_count = 0 WHERE ${watchKey}`, Date.now(), Date.now(), ...key);
      } catch (error) {
        const message = storedError(error, watch.webhook_url);
        ctx.sql.exec(`UPDATE watches SET last_polled_at = ?, last_error = ?, error_count = error_count + 1 WHERE ${watchKey}`, Date.now(), message, ...key);
        summary.errors.push({ chatId: watch.chat_id, error: message });
      }
    }
    return summary;
  },
);

const watchHealth = query(
  {
    description:
      "Whether Messages watches can poll: the account is linked, imessage-mcp can read the Messages database (databaseError carries the macOS permission message when it cannot), and how many watches are active or failing. Never returns webhook URLs.",
    input: object({}),
    output: object({ accountLinked: boolean(), databaseReadable: boolean(), databaseError: json(), activeWatches: number(), failingWatches: number() }),
  },
  async (ctx: Context) => {
    const account = ctx.user.accounts.service[0];
    const databaseError = account
      ? await callMessages(ctx, account, "get_new_messages", {}).then(
          () => null,
          (error: unknown) => (error instanceof Error ? error.message : "imessage-mcp failed."),
        )
      : "No Apple Messages account is linked to this app.";
    const { active, failing } = ctx.sql
      .exec<{ active: number; failing: number }>("SELECT COUNT(*) AS active, IFNULL(SUM(error_count > 0), 0) AS failing FROM watches WHERE expires_at > ?", Date.now())
      .one();
    return { accountLinked: account !== undefined, databaseReadable: databaseError === null, databaseError, activeWatches: active, failingWatches: failing };
  },
);

export default defineApp(
  {
    ...requirements,
    icons: [
      { src: iconDataUri, mimeType: "image/svg+xml", theme: "light" },
      { src: darkIconDataUri, mimeType: "image/svg+xml", theme: "dark" },
    ],
  },
  async (ctx) => {
    const accounts = ctx.user?.accounts.service ?? [];
    return {
      schedules: { pollWatches: userInterval({ minutes: 1 }, pollWatches, {}) },
      tools: router(
        {
          queries: await accountRouter(accounts, messageQueries, { signal: ctx.signal }),
          mutations: await accountRouter(accounts, messageMutations, { signal: ctx.signal }),
          watchConversation,
          unwatchConversation,
          listWatches,
          watchHealth,
          pollWatches,
        },
        {
          title: "Apple Messages",
          description: "Read, search, send and watch iMessage conversations on this Mac.",
          instructions: [
            "Reads and sends through this Mac's Messages app. Read the imessage skill before your first call.",
            "queries.* and mutations.send_message take { accountId, input }; the watch tools take plain input.",
            "Find a chat's numeric id with queries.list_chats or queries.search_messages before reading or sending. Keep limits small: message content is private.",
            "mutations.send_message only ever sends iMessage. Never send unless the user asked for that message to that recipient, and never send a test message.",
            "When you need a reply, follow the imessage skill to set up watchConversation and wake your T3 thread with a compact batch.",
          ].join("\n"),
        },
      ),
    };
  },
);
