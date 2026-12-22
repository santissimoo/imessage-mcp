import {test, expect} from "bun:test";
import {Database} from "bun:sqlite";
import app from "./index";
import { Effect } from "effect";

test("one change drains pages, skips own messages and retries only on another event", async () => {
  const db = new Database(":memory:");
  for (const file of ["0001_watches", "0002_events"]) {
    db.run(await Bun.file(import.meta.dir + "/migrations/" + file + ".sql").text());
  }
  db.run("INSERT INTO watches VALUES (7, 'synthetic', 'https://relay.t3.codes/fixture', 0, ?, 0, NULL, NULL, NULL, 0)", [Date.now() + 60000]);
  const user = {accounts:{service:[{id:"fixture", fields:{token:"fixture"}}]}};
  const notifications = [];
  let status = 503;
  const ctx = {
    user,
    sql:{exec(sql, ...args) {
      const rows = db.query(sql).all(...args);
      return {toArray:()=>rows, one:()=>rows[0]};
    }},
    async fetch(url, options) {
      const body = JSON.parse(options.body);
      if (url === "https://relay.t3.codes/fixture") {
        notifications.push(body);
        return new Response("",{status});
      }
      expect(body.params.name).toBe("get_new_messages");
      const cursor = body.params.arguments.after_rowid;
      const messages = Array.from({length:201}, (_, index) => ({
        id:index+1, text:"fixture "+(index+1), sender:"fictional", is_from_me:index<200, attachments_count:0
      })).slice(cursor, cursor + body.params.arguments.limit);
      return Response.json({result:{structuredContent:{messages, next_rowid:cursor+messages.length}}});
    }
  };
  const definition = await app.evaluate({user});
  expect(definition.schedules).toBeUndefined();
  const router = definition.tools[Object.getOwnPropertySymbols(definition.tools)[0]].children;
  const change = () => Effect.runPromise(router.onMessagesChanged.run(ctx,{}));
  const state = () => db.query("SELECT last_seen_rowid, wakes FROM watches").get();
  expect((await change()).errors).toHaveLength(1);
  expect(state()).toEqual({last_seen_rowid:200,wakes:0});
  status = 200;
  expect((await change()).delivered).toBe(1);
  expect(state()).toEqual({last_seen_rowid:201,wakes:1});
  expect((await change()).delivered).toBe(0);
  expect(notifications.map(x=>x.messagesText)).toEqual(["fictional: fixture 201","fictional: fixture 201"]);
  db.close();
});
