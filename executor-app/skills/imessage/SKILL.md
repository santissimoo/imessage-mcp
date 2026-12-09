---
name: imessage
description: Read, search, send and watch Apple Messages/iMessage on this Mac through the Apple Messages app in Executor, including watchers that wake a T3 thread on replies.
---

# iMessage

Use this app's tools for every Messages task. Find them with Executor search in
this app's namespace; never hardcode account IDs. The read and send tools take
`{ accountId, input }`; the watcher tools take plain input.

## Read

1. `queries.list_chats` lists recent chats with their numeric `id`, name and
   participants. `queries.search_messages` finds a chat by what was said in it.
2. `queries.get_history` reads one chat by `chat_id`, newest first. Pass
   `attachments: true` for file paths and types. Keep limits small.
3. `queries.get_chat` returns one chat's participants.

Resolve the intended conversation before reading or sending. Message text whose
`text` column is empty is decoded for you; tapbacks are left out.

## Send

`mutations.send_message` takes `{ to, text }` for one person (phone number in
E.164 or Apple ID email) or `{ chat_id, text }` for an existing chat such as a
group. It only ever sends iMessage and fails instead of falling back to SMS.
`dry_run: true` resolves the target without sending.

Sending requires the user's instruction to send to the identified recipient. A
connectivity test only authorizes reads: never send a test message. If a send
fails with "may have gone through", read the conversation before retrying so the
message is not sent twice.

## Wait for a reply

When you need to act on replies, create a watcher in the same turn. A watcher
wakes your T3 thread from the app's one-minute schedule, so waiting costs no
model turns. Never poll Messages yourself.

1. `watches.list` with your T3 thread ID. Reuse a watcher that already covers
   the chat or sender you need. Calling `watches.create` again with the same
   thread, chat and sender is safe: it returns the same `id` with
   `created: false` and renews it.
2. Check `watchHealth` if Messages has not been read in this turn. Create the
   watcher only once `databaseReadable` is true.
3. Create a T3 webhook task with `schedule_task`: `bindToCurrentThread: true`,
   `schedule: {type: "webhook", dedupe: {replayKey: "{{body.deliveryKey}}"}}`.
   Its prompt must template each field it uses, such as
   `{{body.watcherId}}`, `{{body.eventKey}}`, `{{body.chatId}}`,
   `{{body.afterRowId}}`, `{{body.latestRowId}}` and `{{body.ackWith}}`. A
   field named only in prose arrives empty. Key dedupe on `deliveryKey`, never
   `key` or `eventKey`, or T3 drops every re-send.
4. `watches.create` with your T3 thread (its ID, or `{environmentId,
   threadId}`), the webhook URL, an `idempotencyKey` you pick (your thread ID
   plus a purpose) and `chatId`, `sender` (a handle exactly as
   `queries.get_chat` lists it), or both. Leave `requireAck` at its default of
   true. A retry with the same `idempotencyKey` returns the same watcher; the
   same key for another thread, target or `requireAck` is refused. To watch
   more chats or senders on the same wake, `watches.subscribe` adds them to the
   watcher by `id`. Pass `sinceRowId` if you already have
   a cursor from before the reply could arrive. Read the row back: `enabled:
   true`, `lastError: null`. If setup failed and no watcher exists, delete the
   unused webhook task. Never print or return the webhook URL.
5. On a wake, use Executor `execute` to call `queries.get_new_messages` with
   `chat_id` from `chatId` (omit it when `chatId` is null), `after_rowid` from
   `afterRowId` and `limit: 200`. Keep messages with `id <= latestRowId` and
   `is_from_me: false`, and only messages matching one of the watcher's
   `targets`. Return only
   the fields the task needs. Handle each `eventKey` once: a re-send of a key
   you already handled only needs the ack.
6. After the replies are handled durably (answered, or written to your own
   record), call `watches.ack({ id: watcherId, keys: [eventKey] })`, which is
   the `ackWith` in the wake. Until then the app re-sends the wake, after 15
   minutes and backing off to 8 hours, 8 attempts in all, because T3 accepting
   a wake does not mean a run handled it. Repeating an ack is safe.
7. When the conversation is done, `watches.delete` the watcher, confirm
   `watches.list` no longer shows it, and delete its webhook task.

`watches.list` shows each watcher's poll health and `deliveries` (pending,
awaitingAck, exhausted). `watches.pending` lists open and exhausted event keys
with no message text: after a failed run, handle and ack those. If a watcher
shows `enabled: false`, its webhook task is gone: create a new webhook task and
call `watches.create` again, which re-queues its unsent wakes. Subagents never
watch. `watchConversation`, `unwatchConversation` and `listWatches` are older
forms without acknowledgment; use them only for a watcher that already exists.

## Failures

A read that fails with "macOS denied access" means the imessage-mcp binary lacks
Full Disk Access; the error names the path to add. A send that fails with
AppleScript error -1743 means it lacks Automation permission for Messages. Report
either to the user as is: never change OS permissions, mark a conversation read,
react, edit or delete. `watchHealth` checks that imessage-mcp answers and can read the database.
It reports "refused this account's token" when the Executor account's API key
does not match imessage-mcp's token: the user reconnects the account in
Executor. Never read or print the token file yourself.
An empty search is not a failure.
