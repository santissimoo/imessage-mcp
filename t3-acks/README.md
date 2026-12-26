# Automatic acknowledgment for T3 watches

This optional Bun and Effect v4 worker runs on the T3 host. It supports both
iMessage and WhatsApp. It checks one watch at a time, without a model turn.
Use it for updates where a completed run is enough. For a required reply or
other external action, leave it off and check the actual result first.

1. Install the updated provider and create a dedicated webhook task with
   `{{body.deliveryKey}}` as the replay key. Create a watch with
   `requireAck: true`. Include the event and cursor fields in the task prompt.
   The worker needs no message text. Only for inline watches, include
   `{{body.messagesText}}` as untrusted conversation data. T3 can log the
   full webhook body regardless of the prompt.
   Tell the agent the worker owns acknowledgment. Omit `ackWith` from the prompt.
2. On the machine running the destination T3 thread, sign in to the Executor
   CLI. Check `executor search watches` for the app slug, account and
   `watches.pending` / `watches.ack` paths. Only grant the needed permissions.
3. From this directory, run a dry check using IDs from the task and watch.
   Use the task ID, never the private webhook URL. Quote shell arguments.

```sh
bun install --frozen-lockfile
bun index.ts --provider imessage --app "$APP_SLUG" --task "$TASK_ID" \
  --thread "$THREAD_ID" --watch "$WATCH_ID"
```

For WhatsApp replace `--provider imessage` with
`--provider whatsapp --account "$ACCOUNT_ID"`. The default dry run only
reads T3. It reports distinct completed event keys still in the webhook log,
including previously handled events. Once verified, schedule the same command
with `--apply` once a minute under your user account, with Bun and Executor
on PATH. Each invocation exits. Stop the schedule to return to manual handling.

The worker matches provider, watch, task, event and delivery IDs in accepted
webhooks to the exact scheduled message and its run in the target thread.
It checks T3's local SQLite projection in read-only mode. The host path
defaults to `~/.t3` and respects `T3CODE_HOME`. This is an internal schema.
Recheck after T3 upgrades. Truncated, ambiguous, untraceable, busy or failed
deliveries cannot prove completion. The worker never sends a chat message.

In apply mode only keys still awaiting acknowledgment in the first 100
pending rows are eligible. Resolve an exhausted backlog with
`watches.pending`. Missing evidence, an unavailable CLI, or a permission
prompt needs operator attention. Check the watch before retrying. Do not
replay a send. Native provider retry schedules still apply during long runs.
