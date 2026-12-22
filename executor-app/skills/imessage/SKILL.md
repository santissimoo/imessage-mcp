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

When your message expects an answer, watch for it in the same turn: create a T3
webhook task bound to your thread (`schedule_task`, type webhook, dedupe
replayKey `{{body.key}}`), then call `watchConversation` with the chat's id, your
T3 thread id and the webhook URL. The native event listener posts incoming messages to the webhook when the database changes. Enable it with the --executor option before creating a watch. `listWatches` shows
watches and their last check; `unwatchConversation` ends one. Unwatch and delete
the webhook task once the reply is handled. Never return or print the webhook
URL. Subagents never watch.

## Failures

A read that fails with "macOS denied access" means the imessage-mcp binary lacks
Full Disk Access; the error names the path to add. A send that fails with
AppleScript error -1743 means it lacks Automation permission for Messages. Report
either to the user as is: never change OS permissions, mark a conversation read,
react, edit or delete. `watchHealth` checks that imessage-mcp answers and can read the database.
An empty search is not a failure.
