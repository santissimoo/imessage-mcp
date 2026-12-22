<p align="center"><img src="assets/icon.svg" width="96" alt="imessage-mcp"></p>

# imessage-mcp

An MCP server for Apple Messages in one Rust binary. It reads
`~/Library/Messages/chat.db` and sends through Messages.app.

## Install

1. Download the binary or build it: `cargo install --git https://github.com/santissimoo/imessage-mcp`
2. Run `imessage-mcp install`. It serves MCP at `http://127.0.0.1:4321/mcp` at login and prints the bearer token file.
3. Add the binary under System Settings > Privacy & Security > Full Disk Access, then run `imessage-mcp install` again.

For a stdio client, use `{ "command": "imessage-mcp" }` instead. `imessage-mcp uninstall` removes it.

## Tools

`list_chats`, `get_chat`, `get_history`, `search_messages`, `get_new_messages` and
`send_message`. Sending only uses iMessage, never SMS, and `dry_run: true` sends nothing.
`executor-app/` is an [Executor](https://executor.sh) app that adds reply watches on top.

## Reply events on macOS

Stdio clients can subscribe to `imessage://messages/cursor` with
`resources/subscribe`. Read the cursor after subscribing. On
`notifications/resources/updated`, drain `get_new_messages` from the last
stored row ID. Notifications contain only the URI and may be coalesced or
duplicated. Use `resources/unsubscribe` to stop.

The stateless HTTP server can instead notify the local Executor app. Deploy
the updated app with its migrations, connect the account, and opt in with
`imessage-mcp install --executor "$(command -v executor)" APP_SLUG`.
Replace `APP_SLUG` with the app slug from Executor and ensure the CLI uses
the intended local instance. This runs `executor call tools.APP_SLUG.onMessagesChanged`
at startup and on database or WAL changes. No message contents are passed
on the command line. A watch still needs its own T3 webhook and permission
to deliver incoming messages. Keep the event listener enabled while watching.

The app has no timer or polling fallback. Failed deliveries retain their
cursor until the next change or listener restart. Reinstall without
`--executor` to disable the listener. Existing watches require the updated
listener after migration. Use `listWatches` for delivery errors.

Run synthetic tests with `cargo test --locked` and
`cd executor-app && bun install && bun test`.

## Credit

Queries, `attributedBody` decoding and the send script are ported from
[imsg](https://github.com/steipete/imsg) by Peter Steinberger (MIT).

## License

MIT
