//! Drives the real binary over stdio against a synthetic Messages database.
//! Every name, number and message here is made up.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use rusqlite::{params, Connection};
use serde_json::{json, Value};

const ALEX: &str = "+15550100101";
const BLAKE: &str = "blake@example.com";
const ME: &str = "+15550100100";
const DIRECT_CHAT: i64 = 1;
const GROUP_CHAT: i64 = 2;
const SMS_CHAT: i64 = 3;
const TAPBACK_LOVE: i64 = 2000;
const NANOS_PER_SECOND: i64 = 1_000_000_000;
/// 2026-01-10T00:00:00Z in Apple-epoch seconds.
const DAY_ONE: i64 = 789_696_000;

struct Server {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: i64,
    _workspace: Workspace,
}

struct Workspace(PathBuf);

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Server {
    fn with_fixture(test_name: &str) -> Self {
        let directory = std::env::temp_dir().join(format!("imessage-mcp-{test_name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).unwrap();
        let database = directory.join("chat.db");
        write_fixture(&database);
        Self::start(&database, Workspace(directory))
    }

    fn start(database: &Path, workspace: Workspace) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_imessage-mcp"))
            .env("IMESSAGE_MCP_DB", database)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self { child, stdin, stdout, next_id: 0, _workspace: workspace }
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        writeln!(self.stdin, "{}", json!({ "jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params })).unwrap();
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap();
        let response: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(response["id"], self.next_id);
        response
    }

    fn call(&mut self, tool: &str, arguments: Value) -> Value {
        let response = self.request("tools/call", json!({ "name": tool, "arguments": arguments }));
        let result = &response["result"];
        assert_eq!(result["isError"], false, "{tool} failed: {}", result["content"][0]["text"]);
        result["structuredContent"].clone()
    }

    fn call_error(&mut self, tool: &str, arguments: Value) -> String {
        let response = self.request("tools/call", json!({ "name": tool, "arguments": arguments }));
        assert_eq!(response["result"]["isError"], true);
        response["result"]["content"][0]["text"].as_str().unwrap().to_string()
    }
}

fn write_fixture(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, service_name TEXT, display_name TEXT);
         CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
         CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
         CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER, service TEXT,
           date INTEGER, is_from_me INTEGER, destination_caller_id TEXT, associated_message_guid TEXT, associated_message_type INTEGER,
           thread_originator_guid TEXT, date_edited INTEGER, date_retracted INTEGER);
         CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
         CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename TEXT, transfer_name TEXT, uti TEXT, mime_type TEXT, total_bytes INTEGER, is_sticker INTEGER);
         CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);",
    )
    .unwrap();
    db.execute("INSERT INTO handle VALUES (1, ?), (2, ?)", params![ALEX, BLAKE]).unwrap();
    db.execute_batch(&format!(
        "INSERT INTO chat VALUES ({DIRECT_CHAT}, 'iMessage;-;{ALEX}', '{ALEX}', 'iMessage', '');
         INSERT INTO chat VALUES ({GROUP_CHAT}, 'iMessage;+;chat000000000000000001', 'chat000000000000000001', 'iMessage', 'Trail crew');
         INSERT INTO chat VALUES ({SMS_CHAT}, 'SMS;-;{ALEX}', '{ALEX}', 'SMS', '');
         INSERT INTO chat_handle_join VALUES ({DIRECT_CHAT}, 1), ({GROUP_CHAT}, 1), ({GROUP_CHAT}, 2), ({SMS_CHAT}, 1);"
    ))
    .unwrap();

    let insert = |rowid: i64, chat: i64, handle: i64, from_me: bool, text: Option<&str>, body: Option<Vec<u8>>, tapback: Option<i64>| {
        let date = (DAY_ONE + rowid * 60) * NANOS_PER_SECOND;
        db.execute(
            "INSERT INTO message VALUES (?, ?, ?, ?, ?, 'iMessage', ?, ?, ?, NULL, ?, NULL, 0, 0)",
            params![rowid, format!("GUID-{rowid}"), text, body, handle, date, from_me, from_me.then_some(ME), tapback],
        )
        .unwrap();
        db.execute("INSERT INTO chat_message_join VALUES (?, ?, ?)", params![chat, rowid, date]).unwrap();
    };
    insert(1, DIRECT_CHAT, 1, false, Some("Are we still on for the hike Saturday?"), None, None);
    insert(2, DIRECT_CHAT, 1, true, Some("Yes, trailhead at 8"), None, None);
    insert(3, DIRECT_CHAT, 1, false, None, Some(attributed_body("Bring the blue thermos")), None);
    insert(4, DIRECT_CHAT, 1, false, Some("Loved \u{201c}Yes, trailhead at 8\u{201d}"), None, Some(TAPBACK_LOVE));
    insert(5, GROUP_CHAT, 2, false, Some("Photo from the summit"), None, None);
    insert(6, GROUP_CHAT, 1, false, Some("THERMOS check: who has it?"), None, None);
    db.execute("INSERT INTO attachment VALUES (1, '~/Library/Messages/Attachments/synthetic/summit.heic', 'summit.heic', 'public.heic', 'image/heic', 2048, 0)", []).unwrap();
    db.execute("INSERT INTO message_attachment_join VALUES (5, 1)", []).unwrap();
}

/// A minimal NSAttributedString typedstream archive holding `text`, the shape Messages writes when `text` is NULL.
fn attributed_body(text: &str) -> Vec<u8> {
    let mut archive = vec![4, 11];
    archive.extend_from_slice(b"streamtyped");
    archive.extend_from_slice(&[0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84]);
    archive.extend_from_slice(b"NSString");
    archive.extend_from_slice(&[0x01, 0x94, 0x84, 0x01, 0x2b, text.len() as u8]);
    archive.extend_from_slice(text.as_bytes());
    archive.extend_from_slice(&[0x86, 0x84, 0x02, 0x69, 0x49, 0x01]);
    archive
}

fn texts(messages: &Value) -> Vec<&str> {
    messages.as_array().unwrap().iter().map(|message| message["text"].as_str().unwrap()).collect()
}

#[test]
fn initialize_and_list_tools() {
    let mut server = Server::with_fixture("tools");
    let initialized = server.request("initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "test", "version": "0" } }));
    assert_eq!(initialized["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(initialized["result"]["serverInfo"]["name"], "imessage-mcp");

    let listed = server.request("tools/list", json!({}));
    let names: Vec<&str> = listed["result"]["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["send_message", "list_chats", "get_chat", "get_history", "search_messages", "get_new_messages"]);
}

#[test]
fn lists_chats_newest_first_with_participants() {
    let mut server = Server::with_fixture("chats");
    let chats = server.call("list_chats", json!({}))["chats"].clone();
    assert_eq!(chats[0]["id"], GROUP_CHAT);
    assert_eq!(chats[0]["name"], "Trail crew");
    assert_eq!(chats[0]["is_group"], true);
    assert_eq!(chats[0]["participants"], json!([ALEX, BLAKE]));
    assert_eq!(chats[0]["last_message_at"], "2026-01-10T00:06:00.000Z");
    assert_eq!(chats[1]["id"], DIRECT_CHAT);
    assert_eq!(chats[1]["name"], ALEX);
    assert_eq!(chats[1]["is_group"], false);
    assert_eq!(chats.as_array().unwrap().len(), 2, "a chat without messages is not listed");

    let group = server.call("get_chat", json!({ "chat_id": GROUP_CHAT }));
    assert_eq!(group["participants"], json!([ALEX, BLAKE]));
    assert!(server.call_error("get_chat", json!({ "chat_id": 99 })).contains("No chat with id 99"));
}

#[test]
fn history_decodes_attributed_body_and_hides_tapbacks() {
    let mut server = Server::with_fixture("history");
    let messages = server.call("get_history", json!({ "chat_id": DIRECT_CHAT }))["messages"].clone();
    assert_eq!(texts(&messages), ["Bring the blue thermos", "Yes, trailhead at 8", "Are we still on for the hike Saturday?"]);
    assert_eq!(messages[1]["is_from_me"], true);
    assert_eq!(messages[1]["sender"], ME);
    assert_eq!(messages[2]["sender"], ALEX);
    assert_eq!(messages[2]["created_at"], "2026-01-10T00:01:00.000Z");

    let ranged = server.call("get_history", json!({ "chat_id": DIRECT_CHAT, "start": "2026-01-10T00:02:00Z", "end": "2026-01-10T00:03:00Z" }));
    assert_eq!(texts(&ranged["messages"]), ["Yes, trailhead at 8"]);

    let limited = server.call("get_history", json!({ "chat_id": DIRECT_CHAT, "limit": 1 }));
    assert_eq!(limited["messages"].as_array().unwrap().len(), 1);
}

#[test]
fn history_reports_attachment_metadata_on_request() {
    let mut server = Server::with_fixture("attachments");
    let without = server.call("get_history", json!({ "chat_id": GROUP_CHAT }))["messages"].clone();
    assert_eq!(without[1]["attachments_count"], 1);
    assert!(without[1].get("attachments").is_none());

    let with = server.call("get_history", json!({ "chat_id": GROUP_CHAT, "attachments": true }))["messages"].clone();
    let attachment = &with[1]["attachments"][0];
    assert_eq!(attachment["transfer_name"], "summit.heic");
    assert_eq!(attachment["mime_type"], "image/heic");
    assert_eq!(attachment["total_bytes"], 2048);
    assert_eq!(attachment["missing"], true);
    assert!(attachment["path"].as_str().unwrap().ends_with("/Library/Messages/Attachments/synthetic/summit.heic"));
    assert!(!attachment["path"].as_str().unwrap().starts_with('~'));
}

#[test]
fn search_is_case_insensitive_and_reads_attributed_body() {
    let mut server = Server::with_fixture("search");
    let found = server.call("search_messages", json!({ "query": "thermos" }))["messages"].clone();
    assert_eq!(texts(&found), ["THERMOS check: who has it?", "Bring the blue thermos"]);
    assert_eq!(found[0]["chat_id"], GROUP_CHAT);
    assert_eq!(found[1]["chat_id"], DIRECT_CHAT);

    let limited = server.call("search_messages", json!({ "query": "thermos", "limit": 1 }));
    assert_eq!(texts(&limited["messages"]), ["THERMOS check: who has it?"]);

    let exact = server.call("search_messages", json!({ "query": "yes, trailhead at 8", "match": "exact" }));
    assert_eq!(texts(&exact["messages"]), ["Yes, trailhead at 8"]);

    let tapback_only = server.call("search_messages", json!({ "query": "Loved" }));
    assert_eq!(tapback_only["messages"], json!([]));
}

#[test]
fn new_messages_follow_a_rowid_cursor() {
    let mut server = Server::with_fixture("watch");
    let cursor = server.call("get_new_messages", json!({}));
    assert_eq!(cursor, json!({ "messages": [], "next_rowid": 6 }));

    let all = server.call("get_new_messages", json!({ "after_rowid": 2 }));
    assert_eq!(texts(&all["messages"]), ["Bring the blue thermos", "Photo from the summit", "THERMOS check: who has it?"]);
    assert_eq!(all["next_rowid"], 6);
    assert_eq!(all["messages"][1]["attachments"][0]["transfer_name"], "summit.heic");

    let one_chat = server.call("get_new_messages", json!({ "after_rowid": 0, "chat_id": DIRECT_CHAT, "limit": 2 }));
    assert_eq!(texts(&one_chat["messages"]), ["Are we still on for the hike Saturday?", "Yes, trailhead at 8"]);
    assert_eq!(one_chat["next_rowid"], 2);

    let caught_up = server.call("get_new_messages", json!({ "after_rowid": 6 }));
    assert_eq!(caught_up, json!({ "messages": [], "next_rowid": 6 }));
}

#[test]
fn send_dry_run_resolves_targets_without_sending() {
    let mut server = Server::with_fixture("send");
    let direct = server.call("send_message", json!({ "to": "(555) 010-0101", "text": "hello", "dry_run": true }));
    assert_eq!(direct, json!({ "sent": false, "dry_run": true, "service": "imessage", "target": { "to": ALEX } }));

    let group = server.call("send_message", json!({ "chat_id": GROUP_CHAT, "text": "hello", "dry_run": true }));
    assert_eq!(group["target"], json!({ "chat_guid": "iMessage;+;chat000000000000000001" }));

    assert!(server.call_error("send_message", json!({ "chat_id": SMS_CHAT, "text": "hello", "dry_run": true })).contains("never sends SMS"));
    assert!(server.call_error("send_message", json!({ "text": "hello" })).contains("`to` or `chat_id`"));
    assert!(server.call_error("send_message", json!({ "to": ALEX, "text": "" })).contains("non-empty `text`"));
}

#[test]
fn missing_database_is_reported_as_a_tool_error() {
    let directory = std::env::temp_dir().join(format!("imessage-mcp-missing-{}", std::process::id()));
    std::fs::create_dir_all(&directory).unwrap();
    let mut server = Server::start(&directory.join("absent.db"), Workspace(directory.clone()));
    assert!(server.call_error("list_chats", json!({})).contains("No Messages database at"));
}

#[test]
fn unknown_methods_and_tools_are_rejected() {
    let mut server = Server::with_fixture("unknown");
    assert_eq!(server.request("unknown/method", json!({}))["error"]["code"], -32601);
    assert!(server.call_error("delete_everything", json!({})).contains("Unknown tool"));
}

#[test]
#[cfg(target_os = "macos")]
fn cursor_subscription_notifies_on_wal_commit_without_message_content() {
    let mut server = Server::with_fixture("subscription");
    let database = Connection::open(server._workspace.0.join("chat.db")).unwrap();
    database.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;").unwrap();
    let uri = "imessage://messages/cursor";
    let params = json!({"uri":uri});
    assert_eq!(server.request("initialize",json!({}))["result"]["capabilities"]["resources"]["subscribe"], true);
    assert_eq!(server.request("resources/list",json!({}))["result"]["resources"][0]["uri"], uri);
    assert_eq!(server.request("resources/read",params.clone())["result"]["contents"][0]["text"], "{\"next_rowid\":6}");
    assert_eq!(server.request("resources/subscribe",params.clone())["result"], json!({}));
    database.execute_batch("BEGIN; INSERT INTO message(ROWID,text) VALUES (7,'private fixture'); COMMIT;").unwrap();
    let (tx,rx) = std::sync::mpsc::channel();
    let line = std::thread::spawn(move || {
        let mut frame = String::new();
        server.stdout.read_line(&mut frame).unwrap();
        tx.send((server,frame)).unwrap();
    });
    let (mut server,frame) = rx.recv_timeout(std::time::Duration::from_secs(8)).expect("missing MCP update");
    line.join().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&frame).unwrap(),
               json!({"jsonrpc":"2.0","method":"notifications/resources/updated","params":params}));
    assert_eq!(server.request("resources/unsubscribe",params.clone())["result"],json!({}));
    assert_eq!(server.request("resources/read",params)["result"]["contents"][0]["text"], "{\"next_rowid\":7}");
}
