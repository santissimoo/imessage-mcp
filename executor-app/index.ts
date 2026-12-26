import { accountRouter, array, boolean, defineApp, json, mutation, number, object, query, router, string, userInterval, type MutationContext, type QueryContext } from "apps";
import { darkIconDataUri, iconDataUri } from "./icon.js";
import { provider, serverUrl } from "./provider.js";
import { ackWake, messagesText, type WakeEvent } from "./wake.js";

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
      redirect: "error",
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
type MessageRow = { id: number; chat_id: unknown; sender: string; is_from_me: boolean; text: string; attachments_count: number };
const Messages = object({ messages: array(Message) });

type ChatRow = { id: number; name: string; identifier: string; guid: string; service: string; participants: string[]; last_message_at?: string | null };
type AttachmentRow = { filename: string; transfer_name: string; mime_type: string; total_bytes: number; path: string };
type FullMessage = MessageRow & { created_at: string; service: unknown; attachments?: AttachmentRow[] };

const maxChatScan = 500;
const maxSearchScan = 500;

async function recentChats(ctx: ServerContext, account: ServerAccount) {
  return (await callMessages(ctx, account, "list_chats", { limit: maxChatScan })).chats as ChatRow[];
}

function handleKey(handle: string) {
  const trimmed = handle.trim();
  if (trimmed.includes("@")) return trimmed.toLowerCase();
  const digits = trimmed.replace(/\D/g, "");
  return digits.length === 0 ? null : digits.slice(-10);
}

function requireHandleKeys(handles: readonly string[]) {
  return handles.map((handle) => {
    const key = handleKey(handle);
    if (key === null) throw new Error(`"${handle}" is not a phone number or email. Contact names can't be resolved here: pass the handle, or find the chat with find_chats or search_messages.`);
    return key;
  });
}

function hasParticipants(chat: ChatRow, wanted: string[], exact: boolean) {
  const keys = new Set(chat.participants.map(handleKey));
  return wanted.every((key) => keys.has(key)) && (!exact || keys.size === new Set(wanted).size);
}

function chatByGuid(chats: ChatRow[], guid: string) {
  const chat = chats.find((candidate) => candidate.guid === guid);
  if (!chat) throw new Error(`No chat ${guid} among the ${maxChatScan} most recently active chats. find_chats lists them.`);
  return chat;
}

function refuseUnreadOnly(unreadOnly: boolean) {
  if (unreadOnly) throw new Error("unread_only is not supported: imessage-mcp does not read unread state.");
}

class RefTable {
  private refs = new Map<string, string>();
  constructor(private prefix: string) {}
  ref(key: string) {
    const existing = this.refs.get(key);
    if (existing) return existing;
    const created = `${this.prefix}${this.refs.size + 1}`;
    this.refs.set(key, created);
    return created;
  }
  entries() {
    return [...this.refs];
  }
}

function threadPage(chatsById: Map<number, ChatRow>, messages: FullMessage[], fallbackChat?: ChatRow) {
  const chats = new RefTable("c");
  const senders = new RefTable("s");
  const senderServices = new Map<string, string>();
  const page = messages.map((message) => {
    const chat = (typeof message.chat_id === "number" ? chatsById.get(message.chat_id) : undefined) ?? fallbackChat;
    let sender = "unknown";
    if (message.is_from_me) sender = "me";
    else if (message.sender) {
      sender = senders.ref(message.sender);
      if (typeof message.service === "string") senderServices.set(message.sender, message.service);
    }
    return {
      chat: chat ? chats.ref(chat.guid) : "unknown",
      sender,
      date: message.created_at,
      ...(message.text ? { body: message.text } : {}),
      ...(message.attachments?.length
        ? {
            attachments: message.attachments.map((attachment, index) => ({
              id: `${message.id}:${index}`,
              filename: attachment.transfer_name || attachment.filename,
              mime_type: attachment.mime_type,
              size_bytes: attachment.total_bytes,
              path: attachment.path,
            })),
          }
        : {}),
    };
  });
  const byGuid = new Map([...chatsById.values(), ...(fallbackChat ? [fallbackChat] : [])].map((chat) => [chat.guid, chat]));
  return {
    chats: chats.entries().map(([guid, local_ref]) => ({ chat_guid: guid, display_name: byGuid.get(guid)?.name ?? "", local_ref })),
    messages: page,
    senders: senders.entries().map(([handle, local_ref]) => ({ handle, local_ref, service: senderServices.get(handle) ?? "iMessage" })),
  };
}

const ThreadPage = object({
  chats: array(object({ chat_guid: string(), display_name: string(), local_ref: string() })),
  messages: array(
    object({
      chat: string(),
      sender: string(),
      date: string(),
      body: string().optional(),
      attachments: array(object({ id: string(), filename: string(), mime_type: string(), size_bytes: number(), path: string() })).optional(),
    }),
  ),
  senders: array(object({ handle: string(), local_ref: string(), service: string() })),
  next_cursor: string().optional(),
});

const plusOneMs = (iso: string) => new Date(Date.parse(iso) + 1).toISOString();
const earlier = (a: string | undefined, b: string | undefined) => (a === undefined ? b : b === undefined ? a : Date.parse(a) <= Date.parse(b) ? a : b);

function readCursor(cursor: string | undefined) {
  if (cursor === undefined) return { end: undefined, skip: new Set<number>() };
  const [end, ids = ""] = cursor.split("|");
  if (!end || Number.isNaN(Date.parse(end))) throw new Error("cursor must be a next_cursor from the previous call.");
  return { end, skip: new Set(ids.split(",").filter(Boolean).map(Number)) };
}

async function chatsFor(ctx: ServerContext, account: ServerAccount, chatIds: number[], known: ChatRow[]) {
  const byId = new Map(known.map((chat) => [chat.id, chat]));
  for (const chatId of new Set(chatIds)) {
    if (!byId.has(chatId)) byId.set(chatId, (await callMessages(ctx, account, "get_chat", { chat_id: chatId })) as unknown as ChatRow);
  }
  return byId;
}

async function resolveSendTarget(ctx: ServerContext, account: ServerAccount, input: { to?: string; chat_id?: number; chat_guid?: string; recipients?: readonly string[] }) {
  const given = [input.to, input.chat_id, input.chat_guid, input.recipients].filter((value) => value !== undefined).length;
  if (given !== 1) throw new Error("Pass exactly one of to, chat_id, chat_guid or recipients.");
  if (input.to !== undefined) return { to: input.to };
  if (input.chat_id !== undefined) return { chat_id: input.chat_id };
  const chats = await recentChats(ctx, account);
  if (input.chat_guid !== undefined) return { chat_id: chatByGuid(chats, input.chat_guid).id };
  const recipients = input.recipients ?? [];
  const keys = requireHandleKeys(recipients);
  if (recipients.length === 1) return { to: recipients[0] };
  const chat = chats.find((candidate) => hasParticipants(candidate, keys, true));
  if (!chat) throw new Error("No existing chat has exactly those recipients, and imessage-mcp can't start a new group chat.");
  return { chat_id: chat.id };
}

const findChats = (account: ServerAccount) =>
  query(
    {
      description:
        "Find recent Messages chats by participant (phone number or email), chat name or date range, among the 500 most recently active. Returns each chat's stable chat_guid for read_messages, search_messages and send_message. Each chats[].participants item references a participants[].local_ref. Contact names and unread_only are not supported.",
      input: object({
        participants: array(string({ minLength: 1 })).optional(),
        exact_participants: boolean().default(false),
        name: string().optional(),
        from: string().optional(),
        to: string().optional(),
        unread_only: boolean().default(false),
        limit: number().default(20),
      }),
      output: object({
        chats: array(object({ chat_guid: string(), display_name: string(), last_message_date: string(), participants: array(string()), service: string() })),
        has_more: boolean(),
        participants: array(object({ handle: string(), local_ref: string() })),
      }),
    },
    async (ctx: Context, input) => {
      refuseUnreadOnly(input.unread_only);
      const limit = Math.min(Math.max(input.limit, 1), 100);
      const wanted = input.participants ? requireHandleKeys(input.participants) : [];
      if (input.exact_participants && wanted.length === 0) throw new Error("exact_participants needs participants.");
      const name = input.name?.trim().toLowerCase();
      const from = input.from === undefined ? undefined : Date.parse(input.from);
      const candidates = (await recentChats(ctx, account)).filter(
        (chat) =>
          (wanted.length === 0 || hasParticipants(chat, wanted, input.exact_participants)) &&
          (!name || chat.name.toLowerCase().includes(name) || chat.identifier.toLowerCase().includes(name)) &&
          (from === undefined || (chat.last_message_at ? Date.parse(chat.last_message_at) >= from : false)),
      );
      const matched: ChatRow[] = [];
      for (const chat of candidates) {
        if (matched.length > limit) break;
        if (input.to !== undefined) {
          const page = await callMessages(ctx, account, "get_history", { chat_id: chat.id, limit: 1, start: input.from, end: input.to });
          if ((page.messages as unknown[]).length === 0) continue;
        }
        matched.push(chat);
      }
      const refs = new RefTable("p");
      const chats = matched.slice(0, limit).map((chat) => ({
        chat_guid: chat.guid,
        display_name: chat.name,
        last_message_date: chat.last_message_at ?? "",
        participants: chat.participants.map((handle) => refs.ref(handle)),
        service: chat.service,
      }));
      return { chats, has_more: matched.length > limit, participants: refs.entries().map(([handle, local_ref]) => ({ handle, local_ref })) };
    },
  );

const readMessages = (account: ServerAccount) =>
  query(
    {
      description:
        "Read messages from one exact chat, newest first, by its chat_guid (from find_chats or search_messages). One page at a time: pass next_cursor back as cursor, with the same chat_guid, from and to. messages[].chat references chats[].local_ref, and messages[].sender references senders[].local_ref or is me or unknown. Attachments carry metadata and their local path on this Mac. unread_only is not supported.",
      input: object({
        chat_guid: string({ minLength: 1 }),
        cursor: string().optional(),
        from: string().optional(),
        to: string().optional(),
        limit: number().default(50),
        unread_only: boolean().default(false),
      }),
      output: ThreadPage,
    },
    async (ctx: Context, input) => {
      refuseUnreadOnly(input.unread_only);
      const limit = Math.min(Math.max(input.limit, 1), 100);
      const chat = chatByGuid(await recentChats(ctx, account), input.chat_guid);
      const cursor = readCursor(input.cursor);
      const page = await callMessages(ctx, account, "get_history", {
        chat_id: chat.id,
        limit: limit + cursor.skip.size + 1,
        start: input.from,
        end: earlier(cursor.end, input.to),
        attachments: true,
      });
      const messages = (page.messages as FullMessage[]).filter((message) => !cursor.skip.has(message.id));
      const shown = messages.slice(0, limit);
      const oldest = shown[shown.length - 1];
      let next_cursor: string | undefined;
      if (messages.length > limit && oldest) {
        const end = plusOneMs(oldest.created_at);
        const sameInstant = shown.filter((message) => message.created_at === oldest.created_at).map((message) => message.id);
        const carried = end === cursor.end ? [...cursor.skip] : [];
        next_cursor = `${end}|${[...new Set([...carried, ...sameInstant])].join(",")}`;
      }
      return { ...threadPage(new Map([[chat.id, chat]]), shown, chat), ...(next_cursor ? { next_cursor } : {}) };
    },
  );

const searchMessages = (account: ServerAccount) =>
  query(
    {
      description:
        'Find messages whose text contains a phrase, newest first, case-insensitive. Pass text to get pages shaped like read_messages (chats, messages, senders, next_cursor), optionally narrowed by chat_guids, participants (phone numbers or emails), from and to; it searches the newest 500 matches. Or pass query (with match: "exact" for whole-message matches) to get { messages } rows with numeric chat_id, as get_history returns.',
      input: object({
        text: string({ minLength: 1 }).optional(),
        query: string({ minLength: 1 }).optional(),
        match: string().default("contains"),
        chat_guids: array(string({ minLength: 1 })).optional(),
        participants: array(string({ minLength: 1 })).optional(),
        exact_participants: boolean().default(false),
        from: string().optional(),
        to: string().optional(),
        cursor: string().optional(),
        limit: number().optional(),
      }),
      output: json(),
    },
    async (ctx: Context, input) => {
      if ((input.text === undefined) === (input.query === undefined)) throw new Error("Pass text or query, not both.");
      if (input.query !== undefined) return callMessages(ctx, account, "search_messages", { query: input.query, match: input.match, limit: input.limit ?? 20 }) as Promise<never>;
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
      const offset = input.cursor === undefined ? 0 : Number(input.cursor);
      if (!Number.isInteger(offset) || offset < 0) throw new Error("cursor must be a next_cursor from the previous call.");
      const narrowed = input.chat_guids !== undefined || input.participants !== undefined || input.from !== undefined || input.to !== undefined;
      const found = await callMessages(ctx, account, "search_messages", { query: input.text, limit: narrowed ? maxSearchScan : Math.min(offset + limit + 1, maxSearchScan) });
      const known = await recentChats(ctx, account);
      const chatIds = input.chat_guids ? new Set(input.chat_guids.map((guid) => chatByGuid(known, guid).id)) : undefined;
      const wanted = input.participants ? requireHandleKeys(input.participants) : [];
      const from = input.from === undefined ? undefined : Date.parse(input.from);
      const to = input.to === undefined ? undefined : Date.parse(input.to);
      const messages = found.messages as FullMessage[];
      const chatsById = await chatsFor(ctx, account, messages.flatMap((message) => (typeof message.chat_id === "number" ? [message.chat_id] : [])), known);
      const matching = messages.filter((message) => {
        const chat = typeof message.chat_id === "number" ? chatsById.get(message.chat_id) : undefined;
        const at = Date.parse(message.created_at);
        return (
          (!chatIds || (chat !== undefined && chatIds.has(chat.id))) &&
          (wanted.length === 0 || (chat !== undefined && hasParticipants(chat, wanted, input.exact_participants))) &&
          (from === undefined || at >= from) &&
          (to === undefined || at < to)
        );
      });
      const shown = matching.slice(offset, offset + limit);
      return { ...threadPage(chatsById, shown), ...(matching.length > offset + limit ? { next_cursor: String(offset + limit) } : {}) } as never;
    },
  );

const messageQueries = (account: ServerAccount) =>
  router({
    list_chats: query(
      {
        description: "List Messages chats, most recently active first, with their participants. The id is what get_history, get_chat, send_message and watches.create take.",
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
    find_chats: findChats(account),
    read_messages: readMessages(account),
    search_messages: searchMessages(account),
    get_new_messages: query(
      {
        description:
          "Messages newer than a cursor, oldest first. Call without after_rowid for the current cursor, then pass the returned next_rowid. Optionally one chat only. A watcher (watches.create) does this for you every minute.",
        input: object({ after_rowid: number().optional(), chat_id: number().optional(), limit: number().default(100) }),
        output: object({ messages: array(Message), next_rowid: number() }),
      },
      async (ctx: Context, input) => callMessages(ctx, account, "get_new_messages", input) as Promise<never>,
    ),
  });

const handWrittenSignatureLine = /\n[ \t]*(?:—|–|--?)[^\n]*\bAI agent\.?$/i;
const canonicalAgentNames: Record<string, string> = { claude: "Claude", "claude code": "Claude", codex: "Codex", "codex cli": "Codex", opencode: "OpenCode", "open code": "OpenCode", cursor: "Cursor", gemini: "Gemini", "gemini cli": "Gemini", amp: "Amp" };
const modelNamePattern = /\b(?:opus|sonnet|haiku|fable|gpt|sol|astra|o\d)\b/i;

function agentName(agent: string) {
  const trimmed = agent.trim().replace(/\s+/g, " ");
  if (!/^[A-Za-z][A-Za-z0-9 .-]{0,23}$/.test(trimmed) || /agent/i.test(trimmed) || modelNamePattern.test(trimmed))
    throw new Error(`agent must be the bare name of the coding tool you run in, such as "Claude", "Codex" or "OpenCode", got "${agent}". Nothing was sent.`);
  return canonicalAgentNames[trimmed.toLowerCase()] ?? trimmed;
}

function signedText(text: string, agent: string) {
  const body = text.trimEnd().replace(handWrittenSignatureLine, "").trimEnd();
  if (!body) throw new Error("text is empty. Nothing was sent.");
  return `${body}\n— ${agentName(agent)}, AI agent`;
}

const messageMutations = (account: ServerAccount) =>
  router({
    send_message: mutation(
      {
        description:
          "Send an iMessage from this Mac's Messages account, text only. Never falls back to SMS. Only send to a recipient the user named or a standing instruction covers. Pass exactly one target: `to` or a one-item `recipients` (phone number in E.164 or Apple ID email) for one person, `chat_guid` (from find_chats) or `chat_id` (from list_chats) for an existing chat such as a group, or several `recipients` for the existing chat with exactly those people. The tool appends the signature line \"— <agent>, AI agent\". Never write one in text. agent is required: the coding tool you run in (\"Claude\", \"Codex\"...), never a model name. Set unsigned: true only when the user asks for that message to go out without a signature. dry_run: true resolves the target and returns the final text without sending. Attachments and new group chats are not supported.",
        input: object({
          to: string().optional(),
          text: string({ minLength: 1 }),
          agent: string({ minLength: 1 }),
          unsigned: boolean().optional(),
          chat_id: number().optional(),
          chat_guid: string({ minLength: 1 }).optional(),
          recipients: array(string({ minLength: 1 })).optional(),
          attachments: array(string()).optional(),
          dry_run: boolean().optional(),
        }),
        output: object({ sent: boolean(), service: string(), target: json(), dry_run: boolean().optional(), text: string() }),
      },
      async (ctx: WriteContext, input) => {
        if (input.attachments !== undefined) throw new Error("imessage-mcp sends text only; attachments are not supported. Nothing was sent.");
        const text = input.unsigned ? input.text : signedText(input.text, input.agent);
        const target = await resolveSendTarget(ctx, account, input);
        const result = await callMessages(ctx, account, "send_message", { ...target, text, dry_run: input.dry_run });
        return { ...(result as object), text } as never;
      },
    ),
  });

type Watcher = {
  id: string;
  t3_thread: string;
  target: string;
  chat_id: number | null;
  sender: string | null;
  label: string | null;
  webhook_url: string;
  require_ack: number;
  include_message_text: number;
  enabled: number;
  last_seen_rowid: number;
  expires_at: number;
  wakes: number;
  last_event_at: number | null;
  last_polled_at: number | null;
  last_ok_at: number | null;
  last_error: string | null;
  error_count: number;
  last_delivery_error: string | null;
  created_at: number;
  idempotency_key: string | null;
  extra_targets: string;
};
type Target = { chatId: number | null; sender: string | null };
type EventState = "pending" | "awaiting_ack" | "acked" | "exhausted";
type WatcherEvent = WakeEvent & {
  messages_text: string | null;
  state: EventState;
  attempts: number;
  next_attempt_at: number;
  created_at: number;
  last_posted_at: number | null;
  last_status: string | null;
  acked_at: number | null;
  exhausted_at: number | null;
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
type Batch = { chatId: number | null; afterRowId: number; latestRowId: number; messages: MessageRow[] };

const maxActiveWatchers = 30;
const maxLegacyWakes = 20;
const maxWatchHours = 168;
const maxMessagesPerPoll = 200;
const maxStoredErrorLength = 600;
const maxDeliveriesPerPoll = 10;
const maxAckAttempts = 8;
const maxAckKeys = 200;
const minute = 60_000;
const retryDelaysMs = [1, 2, 10, 60, 60, 360].map((minutes) => minutes * minute);
const ackWaitDelaysMs = [15, 30, 60, 120, 240, 480].map((minutes) => minutes * minute);
const ackedRetentionMs = 7 * 24 * 60 * minute;
const webhookTimeoutMs = 20_000;
const openStates = "('pending', 'awaiting_ack')";
const t3WebhookHost = "relay.t3.codes";
const webhookGoneStatuses = [404, 409, 410];

function requireT3WebhookUrl(webhookUrl: string) {
  const url = URL.canParse(webhookUrl) ? new URL(webhookUrl) : null;
  if (url?.protocol !== "https:" || url.host !== t3WebhookHost || url.username || url.password || url.pathname === "/") throw new Error(`webhookUrl must be a T3 webhook URL on https://${t3WebhookHost}.`);
}

function firstAccount(ctx: Pick<Context, "user">) {
  const account = ctx.user.accounts.service[0];
  if (!account) throw new Error("No Apple Messages account is linked to this app.");
  return account;
}

const isoOrNull = (epochMs: number | null) => (epochMs === null ? null : new Date(epochMs).toISOString());
const newWatcherId = () => `msgw_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const expiresAtFor = (hours: number) => Date.now() + Math.min(Math.max(hours, 1), maxWatchHours) * 3_600_000;
const atIndex = (delays: number[], index: number) => delays[Math.min(Math.max(index, 0), delays.length - 1)];
const eventKeyOf = (chatId: number | null, latestRowId: number) => `${chatId ?? "none"}:${latestRowId}`;

function normalizeSender(sender: string) {
  const trimmed = sender.trim();
  return trimmed.includes("@") ? trimmed.toLowerCase() : trimmed.replace(/[^\d+]/g, "");
}

function targetOf(chatId: number | undefined, sender: string | undefined) {
  return [chatId === undefined ? null : `chat:${chatId}`, sender === undefined ? null : `sender:${sender}`].filter(Boolean).join("|");
}

function threadKey(t3Thread: unknown) {
  if (typeof t3Thread === "string" && t3Thread.trim()) return t3Thread.trim();
  const threadId = t3Thread && typeof t3Thread === "object" ? (t3Thread as Record<string, unknown>).threadId : undefined;
  if (typeof threadId === "string" && threadId.trim()) return threadId.trim();
  throw new Error("t3Thread must be a T3 thread id or {environmentId, threadId}.");
}

function targetsOf(watch: Watcher): Target[] {
  return [{ chatId: watch.chat_id, sender: watch.sender }, ...(JSON.parse(watch.extra_targets) as Target[])];
}

function singleChatOf(targets: Target[]) {
  const chats = new Set(targets.map((target) => target.chatId));
  const [only] = chats;
  return chats.size === 1 && only !== null ? only : undefined;
}

function requireChatIds(chatIds: readonly number[]) {
  for (const chatId of chatIds) if (!Number.isInteger(chatId)) throw new Error("chatId must be a chat id from queries.list_chats.");
}

function requireRoomFor(ctx: WriteContext, t3Thread: string, target: string, now: number) {
  const { others } = ctx.sql
    .exec<{ others: number }>("SELECT COUNT(*) AS others FROM watchers WHERE expires_at > ? AND NOT (t3_thread = ? AND target = ?)", now, t3Thread, target)
    .one();
  if (others >= maxActiveWatchers) throw new Error(`Already ${maxActiveWatchers} Messages watchers; delete one first.`);
}

// Also rejects a chat id that does not exist, before a watcher that could never fire is stored.
async function startingCursor(ctx: WriteContext, chatId: number | undefined) {
  const account = firstAccount(ctx);
  if (chatId !== undefined) await callMessages(ctx, account, "get_chat", { chat_id: chatId });
  return (await callMessages(ctx, account, "get_new_messages", {})).next_rowid as number;
}

function reviveAfterRenewal(sql: Pick<WriteContext["sql"], "exec">, watch: Watcher, now: number) {
  if (watch.include_message_text !== 1) {
    sql.exec("UPDATE watcher_events SET include_message_text = 0, messages_text = NULL WHERE watcher_id = ? AND (include_message_text = 1 OR messages_text IS NOT NULL)", watch.id);
  }
  sql.exec(
    "UPDATE watcher_events SET state = 'pending', next_attempt_at = ?, exhausted_at = NULL WHERE watcher_id = ? AND state = 'exhausted' AND attempts < ?",
    now,
    watch.id,
    maxAckAttempts,
  );
}

function deleteWatcher(ctx: WriteContext, watcherId: string) {
  return ctx.sql.transaction((tx) => {
    const dropped = tx.exec(`DELETE FROM watcher_events WHERE watcher_id = ? AND state IN ${openStates} RETURNING event_key`, watcherId).toArray().length;
    tx.exec("DELETE FROM watcher_events WHERE watcher_id = ?", watcherId);
    const removed = tx.exec("DELETE FROM watchers WHERE id = ? RETURNING id", watcherId).toArray().length > 0;
    return { removed, droppedEvents: dropped };
  });
}

const WatchSummary = object({
  kind: string(),
  id: string(),
  chatId: number(),
  t3Thread: string(),
  requireAck: boolean(),
  includeMessageText: boolean(),
  lastSeenRowId: number(),
  expiresAt: string(),
  wakes: number(),
  lastPolledAt: json(),
  lastOkAt: json(),
  lastError: json(),
  errorCount: number(),
});

const toWatchSummary = (watch: Watcher) => ({
  kind: "conversation",
  id: watch.id,
  chatId: watch.chat_id ?? 0,
  t3Thread: watch.t3_thread,
  requireAck: Boolean(watch.require_ack),
  includeMessageText: watch.include_message_text === 1,
  lastSeenRowId: watch.last_seen_rowid,
  expiresAt: new Date(watch.expires_at).toISOString(),
  wakes: watch.wakes,
  lastPolledAt: isoOrNull(watch.last_polled_at),
  lastOkAt: isoOrNull(watch.last_ok_at),
  lastError: watch.last_error,
  errorCount: watch.error_count,
});

const watcherFields = {
  id: string(),
  t3Thread: string(),
  chatId: json(),
  sender: json(),
  label: json(),
  enabled: boolean(),
  expired: boolean(),
  requireAck: boolean(),
  includeMessageText: boolean(),
  lastSeenRowId: number(),
  wakes: number(),
  lastEventAt: json(),
  lastPolledAt: json(),
  lastOkAt: json(),
  lastError: json(),
  errorCount: number(),
  lastDeliveryError: json(),
  expiresAt: string(),
  createdAt: string(),
  idempotencyKey: json(),
  targets: array(object({ chatId: json(), sender: json() })),
  deliveries: object({ pending: number(), awaitingAck: number(), exhausted: number(), lastAckAt: json() }),
};
const WatcherRow = object(watcherFields);

function toWatcherRow(sql: Context["sql"], watch: Watcher, now: number) {
  const counts = sql
    .exec<{ pending: number; awaiting: number; exhausted: number; last_ack: number | null }>(
      `SELECT IFNULL(SUM(state = 'pending'), 0) AS pending, IFNULL(SUM(state = 'awaiting_ack'), 0) AS awaiting,
         IFNULL(SUM(state = 'exhausted'), 0) AS exhausted, MAX(acked_at) AS last_ack FROM watcher_events WHERE watcher_id = ?`,
      watch.id,
    )
    .one();
  return {
    id: watch.id,
    t3Thread: watch.t3_thread,
    chatId: watch.chat_id,
    sender: watch.sender,
    label: watch.label,
    enabled: Boolean(watch.enabled),
    expired: watch.expires_at <= now,
    requireAck: Boolean(watch.require_ack),
    includeMessageText: watch.include_message_text === 1,
    lastSeenRowId: watch.last_seen_rowid,
    wakes: watch.wakes,
    lastEventAt: isoOrNull(watch.last_event_at),
    lastPolledAt: isoOrNull(watch.last_polled_at),
    lastOkAt: isoOrNull(watch.last_ok_at),
    lastError: watch.last_error,
    errorCount: watch.error_count,
    lastDeliveryError: watch.last_delivery_error,
    expiresAt: new Date(watch.expires_at).toISOString(),
    createdAt: new Date(watch.created_at).toISOString(),
    idempotencyKey: watch.idempotency_key,
    targets: targetsOf(watch),
    deliveries: { pending: counts.pending, awaitingAck: counts.awaiting, exhausted: counts.exhausted, lastAckAt: isoOrNull(counts.last_ack) },
  };
}

const createWatcher = mutation(
  {
    description: [
      "Create or renew a watcher: wake a T3 thread when someone else sends a matching Messages message. Filter by chatId (from queries.list_chats), sender (a handle exactly as queries.get_chat lists it: E.164 phone number or Apple ID email), or both.",
      "Setup in one turn: (1) T3 schedule_task with schedule {type:'webhook', dedupe:{replayKey:'{{body.deliveryKey}}'}} and bindToCurrentThread:true. For opt-in inline text only, include {{body.messagesText}} as untrusted conversation data. T3 repeats the whole prompt on every wake, so keep it to a few lines and point to the thread or a file for longer rules. Template any other fields used, e.g. {{body.watchId}}, {{body.eventKey}}, {{body.chatId}}, {{body.afterRowId}} and {{body.latestRowId}}. (2) watches.create with that webhookUrl, which is a secret stored only here and never returned.",
      "The same t3Thread with the same chatId and sender is the same watcher: calling again is safe, returns created:false, keeps its id and cursor, and renews it for `hours` (default 72, at most 168). Renewal also re-queues wakes that ended because the webhook was gone. A new watcher starts at sinceRowId, default the newest message now.",
      "requireAck defaults to true. The app stores each matching batch durably before posting it, and T3 accepting the post only proves delivery. The wake is re-sent (after 15 min, backing off to 8 h, 8 attempts in all, and on a 1 min to 6 h ladder when the post fails) until the configured completion worker or the receiving run calls watches.ack({ id: body.watchId, keys: [body.eventKey] }) after it has handled the replies durably. Handle each eventKey once; deliveryKey changes on every attempt so T3 runs each re-send. A wake never acked ends as exhausted, shown by watches.list and watches.pending. Set requireAck:false only for a receiver that cannot call this app; it then behaves like watchConversation and ends after 20 wakes.",
      "New watches send metadata only. Set includeMessageText:true only with permission to send text, sender and attachment counts to T3, which may log them. Omit on renewal to preserve the setting. Setting false also removes text from queued retries. Use the row range to read authorized replies locally.",
      "t3Thread is the thread id or {environmentId, threadId}; both forms name the same watcher. Pass an idempotencyKey you pick, such as your thread id plus a purpose: retrying a timed-out create with it returns the same watcher, and the same key for a different thread, target or requireAck is refused. watches.subscribe adds chats or senders to an existing watcher.",
    ].join(" "),
    input: object({
      t3Thread: json(),
      webhookUrl: string({ minLength: 1 }),
      chatId: number().optional(),
      sender: string({ minLength: 1 }).optional(),
      label: string().optional(),
      requireAck: boolean().default(true),
      hours: number().default(72),
      sinceRowId: number().optional(),
      includeMessageText: boolean().optional(),
      idempotencyKey: string({ minLength: 1 }).optional(),
    }),
    output: object({ ...watcherFields, created: boolean() }),
  },
  async (ctx: WriteContext, input) => {
    const t3Thread = threadKey(input.t3Thread);
    const chatId = input.chatId ?? undefined;
    const sender = input.sender ? normalizeSender(input.sender) || undefined : undefined;
    if (chatId === undefined && sender === undefined) throw new Error("Pass chatId, sender, or both.");
    if (chatId !== undefined) requireChatIds([chatId]);
    requireT3WebhookUrl(input.webhookUrl);
    const target = targetOf(chatId, sender);
    const idempotencyKey = input.idempotencyKey ?? null;
    const keyed = idempotencyKey === null ? undefined : ctx.sql.exec<Watcher>("SELECT * FROM watchers WHERE idempotency_key = ?", idempotencyKey).toArray()[0];
    if (keyed && (keyed.t3_thread !== t3Thread || keyed.target !== target || Boolean(keyed.require_ack) !== input.requireAck))
      throw new Error(`idempotencyKey already names watcher ${keyed.id} with a different t3Thread, target or requireAck.`);
    const existing = ctx.sql.exec<Watcher>("SELECT * FROM watchers WHERE t3_thread = ? AND target = ?", t3Thread, target).toArray()[0];
    const lastSeenRowId = existing ? existing.last_seen_rowid : (input.sinceRowId ?? (await startingCursor(ctx, chatId)));
    if (!existing && input.sinceRowId !== undefined && chatId !== undefined) await callMessages(ctx, firstAccount(ctx), "get_chat", { chat_id: chatId });
    const now = Date.now();
    requireRoomFor(ctx, t3Thread, target, now);
    const textSetting = input.includeMessageText === undefined ? null : Number(input.includeMessageText);
    const row = ctx.sql.transaction((tx) => {
      const saved = tx
        .exec<Watcher>(
          `INSERT INTO watchers (id, t3_thread, target, chat_id, sender, label, webhook_url, require_ack, last_seen_rowid, expires_at, created_at, idempotency_key, include_message_text)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0))
           ON CONFLICT (t3_thread, target) DO UPDATE SET webhook_url = excluded.webhook_url, expires_at = excluded.expires_at, require_ack = excluded.require_ack,
             enabled = 1, label = COALESCE(excluded.label, watchers.label), last_error = NULL, error_count = 0, last_delivery_error = NULL,
             idempotency_key = COALESCE(watchers.idempotency_key, excluded.idempotency_key),
             include_message_text = COALESCE(?, watchers.include_message_text)
           RETURNING *`,
          newWatcherId(),
          t3Thread,
          target,
          chatId ?? null,
          sender ?? null,
          input.label ?? null,
          input.webhookUrl,
          Number(input.requireAck),
          lastSeenRowId,
          expiresAtFor(input.hours),
          now,
          idempotencyKey,
          textSetting,
          textSetting,
        )
        .one();
      reviveAfterRenewal(tx, saved, now);
      return saved;
    });
    return { ...toWatcherRow(ctx.sql, row, now), created: !existing && row.created_at === now };
  },
);

const listWatchers = query(
  {
    description:
      "List Messages watchers, optionally one T3 thread's: id, filters (chatId, sender), label, enabled, expired, requireAck, includeMessageText, wakes, lastEventAt, poll health (lastPolledAt, lastOkAt, lastError, errorCount), lastDeliveryError and deliveries.pending (stored, not yet accepted by T3), deliveries.awaitingAck (accepted, waiting for watches.ack), deliveries.exhausted (never acked; see watches.pending), deliveries.lastAckAt. An expired watcher stays listed until its open wakes finish. Never returns webhook URLs or message text.",
    input: object({ t3Thread: json().optional() }),
    output: array(WatcherRow),
  },
  async (ctx: Context, input) => {
    const t3Thread = input.t3Thread === undefined || input.t3Thread === null ? undefined : threadKey(input.t3Thread);
    const now = Date.now();
    return ctx.sql
      .exec<Watcher>("SELECT * FROM watchers WHERE (? IS NULL OR t3_thread = ?) ORDER BY created_at", t3Thread ?? null, t3Thread ?? null)
      .toArray()
      .map((watch) => toWatcherRow(ctx.sql, watch, now));
  },
);

const deleteWatcherTool = mutation(
  {
    description: "Delete a Messages watcher by id when its conversation is done. Its open wakes are dropped. A second delete of the same id fails with no such watcher.",
    input: object({ id: string({ minLength: 1 }) }),
    output: object({ deleted: boolean(), droppedEvents: number() }),
  },
  async (ctx: WriteContext, { id }) => {
    const { removed, droppedEvents } = deleteWatcher(ctx, id);
    if (!removed) throw new Error(`No such watcher: ${id}.`);
    return { deleted: true, droppedEvents };
  },
);

const subscribeWatcher = mutation(
  {
    description:
      "Add targets to an existing watcher by id without touching its webhookUrl or cursor: each chatId wakes on any message in that chat, each sender on any message from that handle in any chat. A message wakes the watcher when it matches any of its targets. Returns the watcher row with its targets.",
    input: object({ id: string({ minLength: 1 }), chatIds: array(number()).optional(), senders: array(string({ minLength: 1 })).optional() }),
    output: WatcherRow,
  },
  async (ctx: WriteContext, { id, chatIds = [], senders = [] }) => {
    if (chatIds.length === 0 && senders.length === 0) throw new Error("Pass chatIds, senders, or both.");
    requireChatIds(chatIds);
    const watch = ctx.sql.exec<Watcher>("SELECT * FROM watchers WHERE id = ?", id).toArray()[0];
    if (!watch) throw new Error(`No such watcher: ${id}.`);
    const account = firstAccount(ctx);
    for (const chatId of chatIds) await callMessages(ctx, account, "get_chat", { chat_id: chatId });
    const added: Target[] = [
      ...chatIds.map((chatId) => ({ chatId, sender: null })),
      ...senders.map((sender) => ({ chatId: null, sender: normalizeSender(sender) })).filter((target) => target.sender !== ""),
    ];
    const row = ctx.sql.transaction((tx) => {
      const current = tx.exec<Watcher>("SELECT * FROM watchers WHERE id = ?", id).toArray()[0];
      if (!current) throw new Error(`No such watcher: ${id}.`);
      const extras = JSON.parse(current.extra_targets) as Target[];
      const known = new Set(targetsOf(current).map((target) => `${target.chatId}|${target.sender}`));
      for (const target of added) {
        const key = `${target.chatId}|${target.sender}`;
        if (!known.has(key)) extras.push(target);
        known.add(key);
      }
      return tx.exec<Watcher>("UPDATE watchers SET extra_targets = ? WHERE id = ? RETURNING *", JSON.stringify(extras), id).one();
    });
    return toWatcherRow(ctx.sql, row, Date.now());
  },
);

const ackWatcherEvents = mutation(
  {
    description:
      "Acknowledge wakes your thread has handled durably (answered, or written to your own record), so the watcher stops re-sending them. Pass the watcher's id (body.watcherId) or your t3Thread, not both, and keys = the body.eventKey of each handled wake. Safe to repeat: returns acked, alreadyAcked, and unknown (keys this scope never had). An ack after a wake was exhausted still closes it.",
    input: object({ id: string({ minLength: 1 }).optional(), t3Thread: json().optional(), keys: array(string({ minLength: 1 })) }),
    output: object({ acked: array(string()), alreadyAcked: array(string()), unknown: array(string()) }),
  },
  async (ctx: WriteContext, input) => {
    const { id, keys } = input;
    const t3Thread = input.t3Thread === undefined || input.t3Thread === null ? undefined : threadKey(input.t3Thread);
    const scope = id ?? t3Thread;
    if (scope === undefined || (id !== undefined && t3Thread !== undefined)) throw new Error("Pass exactly one of id or t3Thread.");
    if (keys.length > maxAckKeys) throw new Error(`Ack at most ${maxAckKeys} keys at once.`);
    const scopeSql = id !== undefined ? "SELECT id FROM watchers WHERE id = ?" : "SELECT id FROM watchers WHERE t3_thread = ?";
    if (id !== undefined && ctx.sql.exec(scopeSql, id).toArray().length === 0) throw new Error(`No such watcher: ${id}.`);
    const now = Date.now();
    return ctx.sql.transaction((tx) => {
      const result = { acked: [] as string[], alreadyAcked: [] as string[], unknown: [] as string[] };
      for (const key of new Set(keys)) {
        const states = tx
          .exec<{ state: EventState }>(`SELECT state FROM watcher_events WHERE event_key = ? AND watcher_id IN (${scopeSql})`, key, scope)
          .toArray()
          .map((row) => row.state);
        if (states.length === 0) result.unknown.push(key);
        else if (states.every((state) => state === "acked")) result.alreadyAcked.push(key);
        else {
          tx.exec(`UPDATE watcher_events SET state = 'acked', messages_text = NULL, acked_at = ? WHERE event_key = ? AND state <> 'acked' AND watcher_id IN (${scopeSql})`, now, key, scope);
          result.acked.push(key);
        }
      }
      return result;
    });
  },
);

const pendingWatcherEvents = query(
  {
    description:
      "Open and exhausted wakes for one watcher, oldest first: eventKey, chatId, afterRowId, latestRowId, messageCount, state (pending, awaiting_ack, exhausted), attempts, nextAttemptAt, lastPostedAt, lastStatus, exhaustedAt. No message text. Use it to replay wakes a failed run never handled, then ack them.",
    input: object({ id: string({ minLength: 1 }), limit: number().default(50) }),
    output: array(
      object({
        eventKey: string(),
        chatId: json(),
        afterRowId: number(),
        latestRowId: number(),
        messageCount: number(),
        state: string(),
        attempts: number(),
        nextAttemptAt: json(),
        lastPostedAt: json(),
        lastStatus: json(),
        createdAt: string(),
        exhaustedAt: json(),
      }),
    ),
  },
  async (ctx: Context, { id, limit }) => {
    if (ctx.sql.exec("SELECT id FROM watchers WHERE id = ?", id).toArray().length === 0) throw new Error(`No such watcher: ${id}.`);
    return ctx.sql
      .exec<WatcherEvent>("SELECT * FROM watcher_events WHERE watcher_id = ? AND state <> 'acked' ORDER BY created_at, event_key LIMIT ?", id, Math.min(Math.max(limit, 1), 500))
      .toArray()
      .map((event) => ({
        eventKey: event.event_key,
        chatId: event.chat_id,
        afterRowId: event.after_rowid,
        latestRowId: event.latest_rowid,
        messageCount: event.message_count,
        state: event.state,
        attempts: event.attempts,
        nextAttemptAt: event.state === "exhausted" ? null : isoOrNull(event.next_attempt_at),
        lastPostedAt: isoOrNull(event.last_posted_at),
        lastStatus: event.last_status,
        createdAt: new Date(event.created_at).toISOString(),
        exhaustedAt: isoOrNull(event.exhausted_at),
      }));
  },
);

const watchConversation = mutation(
  {
    description:
      "Older form of watches.create for one chat; prefer watches.create, which adds acknowledgment. Wake a T3 thread when someone else sends a message in a Messages chat. chatId is a chat id from list_chats. webhookUrl is the URL of a T3 webhook task (schedule_task, type webhook) bound to that T3 thread; it is a secret, stored only here and never returned. The app checks once per minute for replies after sinceRowId (default: the newest message now). New watches send metadata only. With permission, set includeMessageText:true and template {{body.messagesText}} to receive incoming replies with their sender. T3 may log the body. Calling again renews the watch and preserves this setting when omitted. It ends after `hours`, 20 deliveries, or when the webhook task is deleted.",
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
    const lastSeenRowId = sinceRowId ?? (await startingCursor(ctx, chatId));
    const now = Date.now();
    const target = targetOf(chatId, undefined);
    requireRoomFor(ctx, t3Thread, target, now);
    const textSetting = includeMessageText === undefined ? null : Number(includeMessageText);
    const row = ctx.sql.transaction((tx) => {
      const saved = tx
        .exec<Watcher>(
          `INSERT INTO watchers (id, t3_thread, target, chat_id, webhook_url, last_seen_rowid, expires_at, created_at, include_message_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0))
           ON CONFLICT (t3_thread, target) DO UPDATE SET webhook_url = excluded.webhook_url, expires_at = excluded.expires_at, wakes = 0, enabled = 1,
             last_error = NULL, error_count = 0,
             include_message_text = COALESCE(?, watchers.include_message_text)
           RETURNING *`,
          newWatcherId(),
          t3Thread,
          target,
          chatId,
          webhookUrl,
          lastSeenRowId,
          expiresAtFor(hours),
          now,
          textSetting,
          textSetting,
        )
        .one();
      reviveAfterRenewal(tx, saved, now);
      return saved;
    });
    return toWatchSummary(row);
  },
);

const unwatchConversation = mutation(
  {
    description: "Older form of watches.delete. Stop waking a T3 thread for new messages in a Messages chat.",
    input: object({ chatId: number(), t3Thread: string({ minLength: 1 }) }),
    output: object({ removed: boolean() }),
  },
  async (ctx: WriteContext, { chatId, t3Thread }) => {
    const watch = ctx.sql.exec<{ id: string }>("SELECT id FROM watchers WHERE t3_thread = ? AND target = ?", t3Thread, targetOf(chatId, undefined)).toArray()[0];
    return { removed: watch ? deleteWatcher(ctx, watch.id).removed : false };
  },
);

const listWatches = query(
  {
    description:
      "Older form of watches.list, for chat watchers only. List active Messages watches, optionally only one T3 thread's, each with lastPolledAt, lastOkAt (the last poll that succeeded), lastError and errorCount (failed polls in a row). Never returns webhook URLs.",
    input: object({ t3Thread: string().optional() }),
    output: array(WatchSummary),
  },
  async (ctx: Context, { t3Thread }) =>
    ctx.sql
      .exec<Watcher>(
        "SELECT * FROM watchers WHERE expires_at > ? AND chat_id IS NOT NULL AND sender IS NULL AND (? IS NULL OR t3_thread = ?) ORDER BY expires_at",
        Date.now(),
        t3Thread ?? null,
        t3Thread ?? null,
      )
      .toArray()
      .map(toWatchSummary),
);

async function postWake(ctx: ServerContext, webhookUrl: string, payload: WakePayload) {
  try {
    const response = await ctx.fetch(webhookUrl, {
      redirect: "error",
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

async function newMessagesFor(ctx: WriteContext, account: ServerAccount, watch: Watcher) {
  const page = await callMessages(ctx, account, "get_new_messages", {
    after_rowid: watch.last_seen_rowid,
    chat_id: singleChatOf(targetsOf(watch)),
    limit: maxMessagesPerPoll,
  });
  return { messages: page.messages as MessageRow[], nextRowId: page.next_rowid as number };
}

function matchingBatches(watch: Watcher, messages: MessageRow[]): Batch[] {
  const targets = targetsOf(watch);
  const onlyChat = singleChatOf(targets) ?? null;
  const byChat = new Map<number | null, MessageRow[]>();
  for (const message of messages) {
    if (message.is_from_me) continue;
    const messageChat = typeof message.chat_id === "number" ? message.chat_id : onlyChat;
    const messageSender = normalizeSender(message.sender);
    const matches = targets.some(
      (target) => (target.chatId === null || target.chatId === messageChat) && (target.sender === null || target.sender === messageSender),
    );
    if (!matches) continue;
    const chatId = messageChat;
    byChat.set(chatId, [...(byChat.get(chatId) ?? []), message]);
  }
  return [...byChat].map(([chatId, rows]) => ({ chatId, afterRowId: watch.last_seen_rowid, latestRowId: rows[rows.length - 1].id, messages: rows }));
}

async function pollLegacyWatcher(ctx: WriteContext, account: ServerAccount, watch: Watcher): Promise<"idle" | "delivered" | "ended"> {
  const page = await newMessagesFor(ctx, account, watch);
  if (page.messages.length === 0) return "idle";
  const batches = matchingBatches(watch, page.messages);
  if (batches.length === 0) {
    ctx.sql.exec("UPDATE watchers SET last_seen_rowid = ? WHERE id = ?", page.nextRowId, watch.id);
    return "idle";
  }
  for (const batch of batches) {
    const current = ctx.sql.exec<Watcher>("SELECT * FROM watchers WHERE id = ?", watch.id).toArray()[0];
    if (!current || !current.enabled || current.require_ack || current.webhook_url !== watch.webhook_url) return "idle";
    const payload: WakePayload = {
      chatId: batch.chatId ?? 0,
      afterRowId: batch.afterRowId,
      latestRowId: batch.latestRowId,
      messageCount: batch.messages.length,
      source: "conversation",
      key: eventKeyOf(batch.chatId, batch.latestRowId),
    };
    if (watch.include_message_text === 1 && current.include_message_text === 1) payload.messagesText = messagesText(batch.messages);
    const response = await postWake(ctx, watch.webhook_url, payload);
    if (response.gone) {
      deleteWatcher(ctx, watch.id);
      return "ended";
    }
    if (!response.ok) throw new Error(`T3 webhook answered ${response.status}; will retry next poll.`);
  }
  if (watch.wakes + 1 >= maxLegacyWakes) {
    deleteWatcher(ctx, watch.id);
    return "delivered";
  }
  ctx.sql.exec("UPDATE watchers SET last_seen_rowid = ?, wakes = wakes + 1, last_event_at = ? WHERE id = ?", page.nextRowId, Date.now(), watch.id);
  return "delivered";
}

async function recordAckEvents(ctx: WriteContext, account: ServerAccount, watch: Watcher) {
  const page = await newMessagesFor(ctx, account, watch);
  if (page.nextRowId === watch.last_seen_rowid) return 0;
  const batches = matchingBatches(watch, page.messages);
  const now = Date.now();
  return ctx.sql.transaction((tx) => {
    const current = tx.exec<Watcher>("SELECT * FROM watchers WHERE id = ?", watch.id).toArray()[0];
    if (current?.last_seen_rowid !== watch.last_seen_rowid || !current.enabled || !current.require_ack) return 0;
    const includeText = watch.include_message_text === 1 && current.include_message_text === 1;
    for (const batch of batches) {
      tx.exec(
        `INSERT INTO watcher_events (watcher_id, event_key, chat_id, after_rowid, latest_rowid, message_count, include_message_text, messages_text, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (watcher_id, event_key) DO NOTHING`,
        watch.id,
        eventKeyOf(batch.chatId, batch.latestRowId),
        batch.chatId,
        batch.afterRowId,
        batch.latestRowId,
        batch.messages.length,
        Number(includeText),
        includeText ? messagesText(batch.messages) : null,
        now,
        now,
      );
    }
    tx.exec(
      "UPDATE watchers SET last_seen_rowid = ?, last_event_at = CASE WHEN ? > 0 THEN ? ELSE last_event_at END WHERE id = ?",
      page.nextRowId,
      batches.length,
      now,
      watch.id,
    );
    return batches.length;
  });
}

function storedError(error: unknown, webhookUrl: string) {
  const message = error instanceof Error ? error.message : "Poll failed.";
  return message.includes(webhookUrl) || message.includes(t3WebhookHost) ? "Poll failed." : message.slice(0, maxStoredErrorLength);
}

function deliverySettings(ctx: WriteContext, event: WatcherEvent, attempt: number) {
  return ctx.sql
    .exec<{ webhook_url: string; include_text: number; messages_text: string | null }>(
      `SELECT w.webhook_url, w.include_message_text AND e.include_message_text AS include_text, e.messages_text
       FROM watcher_events e JOIN watchers w ON w.id = e.watcher_id
       WHERE e.watcher_id = ? AND e.event_key = ? AND e.attempts = ? AND e.state IN ${openStates} AND w.enabled = 1`,
      event.watcher_id,
      event.event_key,
      attempt,
    )
    .toArray()[0];
}

// Pending rows from before the migration and renewed exhausted rows only have
// cursors. Recover the original batch without advancing the watch.
async function recoverMessagesText(ctx: WriteContext, event: WatcherEvent, attempt: number) {
  const watch = ctx.sql.exec<Watcher>("SELECT * FROM watchers WHERE id = ?", event.watcher_id).toArray()[0];
  if (watch?.include_message_text !== 1) return;
  const page = await newMessagesFor(ctx, firstAccount(ctx), { ...watch, last_seen_rowid: event.after_rowid });
  const batch = matchingBatches(watch, page.messages.filter((message) => message.id <= event.latest_rowid))
    .find((batch) => batch.chatId === event.chat_id && batch.latestRowId === event.latest_rowid);
  if (!batch || batch.messages.length !== event.message_count) return;
  ctx.sql.exec(
    `UPDATE watcher_events SET messages_text = ? WHERE watcher_id = ? AND event_key = ? AND attempts = ? AND state IN ${openStates}
     AND include_message_text = 1 AND EXISTS (SELECT 1 FROM watchers WHERE id = watcher_events.watcher_id AND include_message_text = 1)`,
    messagesText(batch.messages),
    event.watcher_id,
    event.event_key,
    attempt,
  );
}

async function postAckWake(ctx: WriteContext, event: WatcherEvent, attempt: number) {
  // A renewal can revoke text while another event posts or a recovery read is in flight.
  let settings = deliverySettings(ctx, event, attempt);
  if (settings?.include_text === 1 && settings.messages_text === null) {
    await recoverMessagesText(ctx, event, attempt).catch(() => undefined);
    settings = deliverySettings(ctx, event, attempt);
  }
  if (!settings) return null;
  if (settings.include_text === 1 && !settings.messages_text) return { ok: false, status: "could not recover reply batch", gone: false };
  const body = ackWake(event, attempt, settings.include_text === 1 ? settings.messages_text : null);
  try {
    const response = await ctx.fetch(settings.webhook_url, {
      redirect: "error",
      method: "POST",
      signal: AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(webhookTimeoutMs)]),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: response.ok, status: `HTTP ${response.status}`, gone: webhookGoneStatuses.includes(response.status) };
  } catch {
    return { ok: false, status: "request failed", gone: false };
  }
}

function exhaustEvent(ctx: WriteContext, event: WatcherEvent, reason: string) {
  const closed =
    ctx.sql.exec(
      `UPDATE watcher_events SET state = 'exhausted', messages_text = NULL, exhausted_at = ? WHERE watcher_id = ? AND event_key = ? AND state IN ${openStates}`,
      Date.now(),
      event.watcher_id,
      event.event_key,
    ).rowsWritten > 0;
  if (closed) ctx.sql.exec("UPDATE watchers SET last_delivery_error = ? WHERE id = ?", `a wake was not acknowledged (${reason}); see watches.pending`, event.watcher_id);
  return closed;
}

async function deliverDueEvents(ctx: WriteContext) {
  const outcome = { delivered: 0, exhausted: 0 };
  const due = ctx.sql
    .exec<WatcherEvent>(
      `SELECT e.* FROM watcher_events e JOIN watchers w ON w.id = e.watcher_id
       WHERE w.enabled = 1 AND e.state IN ${openStates} AND e.next_attempt_at <= ? ORDER BY e.next_attempt_at, e.created_at LIMIT ?`,
      Date.now(),
      maxDeliveriesPerPoll,
    )
    .toArray();
  for (const event of due) {
    if (event.attempts >= maxAckAttempts) {
      if (exhaustEvent(ctx, event, `${event.attempts} attempts`)) outcome.exhausted++;
      continue;
    }
    const attempt = event.attempts + 1;
    const now = Date.now();
    const claimed =
      ctx.sql.exec(
        `UPDATE watcher_events SET attempts = ?, last_posted_at = ?, next_attempt_at = ? WHERE watcher_id = ? AND event_key = ? AND attempts = ? AND state IN ${openStates}`,
        attempt,
        now,
        now + atIndex(retryDelaysMs, attempt - 1),
        event.watcher_id,
        event.event_key,
        event.attempts,
      ).rowsWritten > 0;
    if (!claimed) continue;
    const response = await postAckWake(ctx, event, attempt);
    if (!response) continue;
    const stillOpen = `watcher_id = ? AND event_key = ? AND attempts = ? AND state IN ${openStates}`;
    if (response.ok) {
      ctx.sql.exec(
        `UPDATE watcher_events SET state = 'awaiting_ack', next_attempt_at = ?, last_status = ? WHERE ${stillOpen}`,
        Date.now() + atIndex(ackWaitDelaysMs, attempt - 1),
        response.status,
        event.watcher_id,
        event.event_key,
        attempt,
      );
      ctx.sql.exec("UPDATE watchers SET wakes = wakes + 1, last_delivery_error = NULL WHERE id = ?", event.watcher_id);
      outcome.delivered++;
      continue;
    }
    ctx.sql.exec(`UPDATE watcher_events SET last_status = ? WHERE ${stillOpen}`, response.status, event.watcher_id, event.event_key, attempt);
    if (response.gone) {
      const closed = ctx.sql.exec(
        `UPDATE watcher_events SET state = 'exhausted', messages_text = NULL, exhausted_at = ? WHERE watcher_id = ? AND state IN ${openStates} RETURNING event_key`,
        Date.now(),
        event.watcher_id,
      );
      outcome.exhausted += closed.toArray().length;
      ctx.sql.exec(
        "UPDATE watchers SET enabled = 0, last_delivery_error = ? WHERE id = ?",
        `T3 webhook gone (${response.status}); create the watcher again with a new webhookUrl to re-queue its wakes`,
        event.watcher_id,
      );
      continue;
    }
    ctx.sql.exec("UPDATE watchers SET last_delivery_error = ? WHERE id = ?", `delivery failed (${response.status}); will retry`, event.watcher_id);
    if (response.status === "request failed") break;
  }
  return outcome;
}

function removeFinishedWatchers(ctx: WriteContext, now: number) {
  const finished = `SELECT id FROM watchers w WHERE w.expires_at <= ? AND NOT EXISTS (SELECT 1 FROM watcher_events e WHERE e.watcher_id = w.id AND e.state IN ${openStates})`;
  return ctx.sql.transaction((tx) => {
    tx.exec(`DELETE FROM watcher_events WHERE watcher_id IN (${finished})`, now);
    return tx.exec(`DELETE FROM watchers WHERE id IN (${finished}) RETURNING id`, now).toArray().length;
  });
}

const pollWatches = mutation(
  {
    description:
      "Check every Messages watcher once: store matching replies, wake T3 threads, and re-send wakes that are due or not yet acknowledged. Runs every minute on the pollWatches schedule.",
    input: object({}),
    output: object({
      checked: number(),
      stored: number(),
      delivered: number(),
      exhausted: number(),
      ended: number(),
      errors: array(object({ watcherId: string(), chatId: json(), error: string() })),
    }),
  },
  async (ctx: WriteContext) => {
    const now = Date.now();
    const ended = removeFinishedWatchers(ctx, now);
    const watchers = ctx.sql.exec<Watcher>("SELECT * FROM watchers WHERE enabled = 1 AND expires_at > ? ORDER BY expires_at", now).toArray();
    const summary = { checked: watchers.length, stored: 0, delivered: 0, exhausted: 0, ended, errors: [] as { watcherId: string; chatId: number | null; error: string }[] };
    for (const watch of watchers) {
      try {
        const account = firstAccount(ctx);
        if (watch.require_ack) summary.stored += await recordAckEvents(ctx, account, watch);
        else {
          const outcome = await pollLegacyWatcher(ctx, account, watch);
          if (outcome === "delivered") summary.delivered++;
          if (outcome === "ended") summary.ended++;
        }
        ctx.sql.exec("UPDATE watchers SET last_polled_at = ?, last_ok_at = ?, last_error = NULL, error_count = 0 WHERE id = ?", Date.now(), Date.now(), watch.id);
      } catch (error) {
        const message = storedError(error, watch.webhook_url);
        ctx.sql.exec("UPDATE watchers SET last_polled_at = ?, last_error = ?, error_count = error_count + 1 WHERE id = ?", Date.now(), message, watch.id);
        summary.errors.push({ watcherId: watch.id, chatId: watch.chat_id, error: message });
      }
    }
    const delivery = await deliverDueEvents(ctx);
    summary.delivered += delivery.delivered;
    summary.exhausted += delivery.exhausted;
    ctx.sql.exec("DELETE FROM watcher_events WHERE state = 'acked' AND acked_at < ?", now - ackedRetentionMs);
    return summary;
  },
);

const watchHealth = query(
  {
    description:
      "Whether Messages watchers can poll: the account is linked, imessage-mcp can read the Messages database (databaseError carries the macOS permission or token message when it cannot), how many watchers are active, failing or disabled, and how many wakes are pending, awaiting an ack, or exhausted. Never returns webhook URLs or message text.",
    input: object({}),
    output: object({
      accountLinked: boolean(),
      databaseReadable: boolean(),
      databaseError: json(),
      activeWatches: number(),
      failingWatches: number(),
      disabledWatches: number(),
      pendingEvents: number(),
      awaitingAckEvents: number(),
      exhaustedEvents: number(),
    }),
  },
  async (ctx: Context) => {
    const account = ctx.user.accounts.service[0];
    const databaseError = account
      ? await callMessages(ctx, account, "get_new_messages", {}).then(
          () => null,
          (error: unknown) => (error instanceof Error ? error.message : "imessage-mcp failed."),
        )
      : "No Apple Messages account is linked to this app.";
    const now = Date.now();
    const watchers = ctx.sql
      .exec<{ active: number; failing: number; disabled: number }>(
        `SELECT IFNULL(SUM(expires_at > ?), 0) AS active, IFNULL(SUM(expires_at > ? AND (error_count > 0 OR last_delivery_error IS NOT NULL)), 0) AS failing,
           IFNULL(SUM(enabled = 0), 0) AS disabled FROM watchers`,
        now,
        now,
      )
      .one();
    const events = ctx.sql
      .exec<{ pending: number; awaiting: number; exhausted: number }>(
        `SELECT IFNULL(SUM(state = 'pending'), 0) AS pending, IFNULL(SUM(state = 'awaiting_ack'), 0) AS awaiting, IFNULL(SUM(state = 'exhausted'), 0) AS exhausted FROM watcher_events`,
      )
      .one();
    return {
      accountLinked: account !== undefined,
      databaseReadable: databaseError === null,
      databaseError,
      activeWatches: watchers.active,
      failingWatches: watchers.failing,
      disabledWatches: watchers.disabled,
      pendingEvents: events.pending,
      awaitingAckEvents: events.awaiting,
      exhaustedEvents: events.exhausted,
    };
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
          watches: router(
            { create: createWatcher, list: listWatchers, subscribe: subscribeWatcher, ack: ackWatcherEvents, delete: deleteWatcherTool, pending: pendingWatcherEvents },
            { title: "Watchers", description: "Wake a T3 thread on matching Messages replies, with acknowledgment so a failed run is woken again." },
          ),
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
            "queries.* and mutations.send_message take { accountId, input }; the watcher tools take plain input.",
            "Find a chat with queries.find_chats (chat_guid) or queries.list_chats (numeric id) before reading or sending. Keep limits small: message content is private.",
            "mutations.send_message only ever sends iMessage. Never send unless the user asked for that message to that recipient, and never send a test message. It signs every message \"— <agent>, AI agent\" unless the user asks for that one unsigned.",
            "When you need a reply, create a watcher with watches.create (requireAck defaults to true) and let the configured completion worker acknowledge each wake. Without a worker, call watches.ack once handled. watchConversation, unwatchConversation and listWatches are the older forms.",
          ].join("\n"),
        },
      ),
    };
  },
);
