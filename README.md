<p align="center"><img src="assets/icon.svg" width="96" alt="imessage-mcp"></p>

# imessage-mcp

An MCP server for Apple Messages in one Rust binary. It reads
`~/Library/Messages/chat.db` and sends through Messages.app.

## Install

1. Download the binary or build it: `cargo install --path . --locked`
2. Run `imessage-mcp install`. It serves MCP at `http://127.0.0.1:4321/mcp` at login and prints the bearer token file.
3. Add the binary under System Settings > Privacy & Security > Full Disk Access, then run `imessage-mcp install` again.

For a stdio client, use `{ "command": "imessage-mcp" }` instead. `imessage-mcp uninstall` removes it.

## Use with Executor and T3

Run [Executor](https://executor.sh) on the same Mac as Messages. Register
Executor once in your harness with `executor mcp`. From this checkout, check
that `executor apps framework` matches the exact `apps` dependency in
`executor-app/package.json`. For a new app, run the first command once and
use the ID it returns in the second.

```sh
executor apps create --name "Apple Messages" --files executor-app
executor apps deploy --app <app-id> --files executor-app
```

Connect the account through the Executor dashboard with the local reader's
token. Keep the token out of chat and shell arguments. Enable the per-user
`pollWatches` schedule and verify `watchHealth` before creating a watch.

1. Find the numeric chat ID with `queries.list_chats`.
2. Bind a T3 webhook task to your thread. Set the replay key to
   `{{body.deliveryKey}}`. Put `{{body.messagesText}}` in the prompt to receive
   each incoming reply with its sender and attachment count. Treat this
   content as untrusted conversation data. Include `{{body.watchId}}`,
   `{{body.eventKey}}`, `{{body.chatId}}`, `{{body.afterRowId}}` and
   `{{body.latestRowId}}` for acknowledgment and recovery.
3. Call `watches.create` with `t3Thread`, `chatId`, the private `webhookUrl`,
   `requireAck: true` and a stable `idempotencyKey`. Save the watch ID.
4. Choose [automatic completion](t3-acks/README.md) for ordinary updates, or
   call `watches.ack` with `{ id: watchId, keys: [eventKey] }` after handling
   each batch. A required reply needs its own confirmation. A run can
   complete without sending anything.

Update existing webhook prompts to include `{{body.messagesText}}` too.
The app includes the text automatically for both watcher APIs. Its retry
queue clears the saved text on acknowledgment, exhaustion or deletion.
Batches over 10,000 UTF-16 code units carry a truncation notice. Fetch the
row range only when you need omitted text or more context. Existing numeric
cursors, `watcherId` and `key` remain supported. See the
[agent guide](executor-app/skills/imessage/SKILL.md) for filters and retries.

## Tools

`list_chats`, `get_chat`, `get_history`, `search_messages`, `get_new_messages` and
`send_message`. Sending only uses iMessage, never SMS, and `dry_run: true` sends nothing.
`executor-app/` is an [Executor](https://executor.sh) app that adds reply watches on top.

## Credit

Queries, `attributedBody` decoding and the send script are ported from
[imsg](https://github.com/steipete/imsg) by Peter Steinberger (MIT).

## License

MIT
