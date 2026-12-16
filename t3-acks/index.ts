import { Database } from "bun:sqlite";
import { Effect, Schema } from "effect";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    provider: { type: "string" }, task: { type: "string" }, thread: { type: "string" },
    watch: { type: "string" }, app: { type: "string" }, account: { type: "string" },
    apply: { type: "boolean" },
  },
});
const { provider, task, thread, watch, app, account, apply } = values;
if (!Schema.is(Schema.Literals(["whatsapp", "imessage"]))(provider) || !task || !thread ||
    !watch || !(provider === "whatsapp" ? /^ww_[a-f0-9]{32}$/ : /^msgw_[a-f0-9]{16}$/).test(watch) ||
    !app || !/^[a-z0-9][a-z0-9-]*$/.test(app) || (provider === "whatsapp" && !account)) {
  throw new Error("Pass --provider imessage|whatsapp --task ID --thread ID --watch ID --app SLUG and --account ID for WhatsApp. Add --apply to acknowledge.");
}

// A webhook can be queued or steered into another run. Only the exact message's current owner counts.
const proof = `
WITH accepted AS MATERIALIZED (
  SELECT DISTINCT delivery_id, task_id, body
  FROM scheduled_task_webhook_deliveries
  WHERE task_id = $task AND outcome = 'accepted'
), events AS (
  SELECT delivery_id, task_id, body ->> 'eventKey' AS event_key, body ->> 'deliveryKey' AS delivery_key
  FROM accepted
  WHERE json_valid(body) AND body ->> 'provider' = $provider AND body ->> 'watchId' = $watch
    AND json_type(body, '$.requireAck') = 'true' AND body ->> 'key' = body ->> 'eventKey'
    AND length(body ->> 'deliveryKey') > 0
    AND delivery_id IN (SELECT delivery_id FROM accepted GROUP BY delivery_id HAVING count(*) = 1)
    AND NOT EXISTS (SELECT 1 FROM scheduled_task_webhook_deliveries d WHERE d.task_id = accepted.task_id
       AND d.delivery_id = accepted.delivery_id AND d.outcome = 'accepted' AND d.body_truncated <> 0)
), matched AS (
  SELECT e.event_key, e.delivery_key, r.status
  FROM events e
  LEFT JOIN orchestration_v2_projection_messages m
    ON m.message_id = 'scheduled-task-message:' || e.task_id || ':webhook:' || e.delivery_id
    AND m.thread_id = $thread AND m.role = 'user'
  LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
  GROUP BY e.delivery_key HAVING count(*) = 1
)
SELECT DISTINCT event_key FROM matched WHERE status = 'completed'`;

const completed = Effect.try(() => {
  const db = new Database(join(process.env.T3CODE_HOME ?? join(homedir(), ".t3"), "userdata/statev2.sqlite"), { readonly: true });
  try {
    return db.query<{ event_key: string }, Record<string, string>>(proof)
      .all({ $task: task, $provider: provider, $watch: watch, $thread: thread })
      .map((row) => row.event_key);
  } finally {
    db.close();
  }
});

// Pass event keys to Executor on stdin. Only the intersection of open events and completed runs can be acknowledged.
function acknowledge(keys: string[]) {
  const path = `tools[${JSON.stringify(app)}].watches`;
  const wrap = (input: string) => provider === "whatsapp" ? `{accountId:${JSON.stringify(account)},input:${input}}` : input;
  const code = `
    const id = ${JSON.stringify(watch)};
    const completed = new Set(${JSON.stringify(keys)});
    const pending = await ${path}.pending(${wrap("{id,limit:100}")});
    const data = pending.structuredContent ?? pending;
    const rows = Array.isArray(data) ? data : data.pending;
    const keys = rows.filter(row => row.state === "awaiting_ack" && completed.has(row.eventKey)).map(row => row.eventKey);
    if (!keys.length) return { confirmed: 0 };
    const reply = await ${path}.ack(${wrap("{id,keys}")});
    const result = reply.structuredContent ?? reply;
    const acked = new Set([...result.acked, ...(result.alreadyAcked ?? [])]);
    if (!keys.every(key => acked.has(key))) throw new Error("Unconfirmed acknowledgment");
    return { confirmed: keys.length };
  `;
  return Effect.tryPromise(async () => {
    const child = Bun.spawn(["executor", "execute", "--file", "-"], {
      stdin: new Blob([code]), stdout: "pipe", stderr: "ignore", timeout: 30000,
    });
    const [status, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (status !== 0) throw new Error("Executor unavailable");
    const response = JSON.parse(text);
    const result = response.execution?.value ?? response.value ?? response;
    if (!Number.isSafeInteger(result.confirmed)) throw new Error("Executor did not confirm the call");
    return result.confirmed as number;
  });
}

const run = Effect.gen(function* () {
  const keys = yield* completed;
  const confirmed = apply && keys.length ? yield* acknowledge(keys) : 0;
  console.log(JSON.stringify({ dryRun: !apply, completed: keys.length, confirmed }));
});
await Effect.runPromise(run.pipe(Effect.catch(() => Effect.sync(() => {
  console.error("Check the T3 schema and Executor connection. Inspect watches.pending before retrying.");
  process.exitCode = 1;
}))));
