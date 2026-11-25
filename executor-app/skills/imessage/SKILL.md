---
name: imessage
description: Read, search, send and watch Apple Messages/iMessage on this Mac through the Apple Messages app in Executor.
---

# iMessage

Use this app's tools for every Messages task. Find them with Executor search in
this app's namespace; never hardcode account IDs. The read and send tools take
`{ accountId, input }`; the watch tools take plain input.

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

When you need to act on replies in a chat, set up a watch in the same turn.

1. Look for an existing watch for this chat with `listWatches` and your T3
   thread ID. Reuse it if it covers the replies you need.
2. For a new watch, check `watchHealth` if Messages has not been read in this
   turn. Once it is readable, create a T3 webhook task with `schedule_task`. Set
   `bindToCurrentThread: true` and use dedupe replayKey `{{body.key}}`. In the
   wake prompt, pass the chat ID, cursor range and event key. Call
   `watchConversation` with the chat ID, your T3 thread ID, the webhook URL,
   and `includeMessageText: false`. Pass `sinceRowId` if you already have a
   cursor from before the reply could arrive. Verify the watch with `listWatches`.
   If setup failed and the watch is absent, delete its unused webhook task.
   Never print or return the webhook URL.
3. On a wake, use Executor `execute` to call `queries.get_new_messages` with `chat_id` from `chatId`,
   `after_rowid` from `afterRowId`, and `limit: 200`. Keep replies with
   `id <= latestRowId` and `is_from_me: false` inside the program. Return only
   the fields needed for the current task.
4. When you have handled the expected replies, call `unwatchConversation`
   and delete its webhook task.

The app checks for matching replies every minute. Use `listWatches` to inspect
the last poll and expiry. Subagents never watch.

## Failures

A read that fails with "macOS denied access" means the imessage-mcp binary lacks
Full Disk Access; the error names the path to add. A send that fails with
AppleScript error -1743 means it lacks Automation permission for Messages. Report
either to the user as is: never change OS permissions, mark a conversation read,
react, edit or delete. `watchHealth` checks that imessage-mcp answers and can read the database.
An empty search is not a failure.
