use serde_json::{json, Map, Value};

use crate::send::{self, SendFailure, SendTarget};
use crate::store::{default_database_path, HistoryFilter, MessageStore};

const MAX_LIMIT: i64 = 500;

pub fn definitions() -> Value {
    let read_only = json!({ "readOnlyHint": true, "openWorldHint": false });
    json!([
        {
            "name": "send_message",
            "description": "Send an iMessage from this Mac's Messages account. Never falls back to SMS. Only send to a recipient the user named or a standing instruction covers. Pass `to` for one person or `chat_id` (from list_chats) for an existing chat such as a group.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Recipient phone number (E.164) or Apple ID email." },
                    "text": { "type": "string", "description": "Message body." },
                    "chat_id": { "type": "integer", "description": "Chat id from list_chats, instead of `to`." },
                    "dry_run": { "type": "boolean", "description": "Resolve the target and return it without sending." }
                },
                "required": ["text"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": true }
        },
        {
            "name": "list_chats",
            "description": "List Messages chats, most recently active first, with their participants.",
            "inputSchema": {
                "type": "object",
                "properties": { "limit": { "type": "integer", "description": "Chats to return (default 20)." } },
                "additionalProperties": false
            },
            "annotations": read_only
        },
        {
            "name": "get_chat",
            "description": "One chat's name, identifier, guid, service and participants.",
            "inputSchema": {
                "type": "object",
                "properties": { "chat_id": { "type": "integer", "description": "Chat id from list_chats." } },
                "required": ["chat_id"],
                "additionalProperties": false
            },
            "annotations": read_only
        },
        {
            "name": "get_history",
            "description": "Messages in one chat, newest first. Tapbacks are left out.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "chat_id": { "type": "integer", "description": "Chat id from list_chats." },
                    "limit": { "type": "integer", "description": "Messages to return (default 50)." },
                    "start": { "type": "string", "description": "Only messages at or after this ISO 8601 time." },
                    "end": { "type": "string", "description": "Only messages before this ISO 8601 time." },
                    "attachments": { "type": "boolean", "description": "Include attachment metadata (file path, type, size). Default false." }
                },
                "required": ["chat_id"],
                "additionalProperties": false
            },
            "annotations": read_only
        },
        {
            "name": "search_messages",
            "description": "Find messages across all chats whose text contains the query, newest first. Case-insensitive.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Text to look for." },
                    "match": { "type": "string", "enum": ["contains", "exact"], "description": "contains (default) or exact whole-message match." },
                    "limit": { "type": "integer", "description": "Messages to return (default 20)." }
                },
                "required": ["query"],
                "additionalProperties": false
            },
            "annotations": read_only
        },
        {
            "name": "get_new_messages",
            "description": "Read one page of messages newer than a cursor, oldest first. Call without after_rowid to get the current cursor, then pass the returned next_rowid on each later call. Optionally limited to one chat.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "after_rowid": { "type": "integer", "description": "Cursor from a previous call's next_rowid." },
                    "chat_id": { "type": "integer", "description": "Only this chat." },
                    "limit": { "type": "integer", "description": "Messages to return (default 100)." }
                },
                "additionalProperties": false
            },
            "annotations": read_only
        }
    ])
}

pub fn call(name: &str, arguments: &Map<String, Value>) -> Result<Value, String> {
    match name {
        "send_message" => send_message(arguments),
        "list_chats" => Ok(json!({ "chats": open_store()?.list_chats(limit(arguments, 20)?)? })),
        "get_chat" => {
            let chat_id = required_integer(arguments, "chat_id")?;
            open_store()?.chat(chat_id)?.ok_or_else(|| unknown_chat(chat_id))
        }
        "get_history" => {
            let filter = HistoryFilter { start: optional_string(arguments, "start")?, end: optional_string(arguments, "end")? };
            let with_attachments = optional_boolean(arguments, "attachments")?.unwrap_or(false);
            let messages = open_store()?.history(required_integer(arguments, "chat_id")?, limit(arguments, 50)?, &filter, with_attachments)?;
            Ok(json!({ "messages": messages }))
        }
        "search_messages" => {
            let exact = match optional_string(arguments, "match")? {
                None | Some("contains") => false,
                Some("exact") => true,
                Some(other) => return Err(format!("`match` must be \"contains\" or \"exact\", got \"{other}\".")),
            };
            let query = optional_string(arguments, "query")?.ok_or("`query` is required.")?;
            Ok(json!({ "messages": open_store()?.search(query, exact, limit(arguments, 20)?)? }))
        }
        "get_new_messages" => get_new_messages(arguments),
        unknown => Err(format!("Unknown tool: {unknown}")),
    }
}

fn get_new_messages(arguments: &Map<String, Value>) -> Result<Value, String> {
    let store = open_store()?;
    let Some(after_rowid) = optional_integer(arguments, "after_rowid")? else {
        return Ok(json!({ "messages": [], "next_rowid": store.max_rowid()? }));
    };
    let messages = store.messages_after(after_rowid, optional_integer(arguments, "chat_id")?, limit(arguments, 100)?)?;
    let next_rowid = messages.last().and_then(|message| message["id"].as_i64()).unwrap_or(after_rowid);
    Ok(json!({ "messages": messages, "next_rowid": next_rowid }))
}

fn send_message(arguments: &Map<String, Value>) -> Result<Value, String> {
    let text = optional_string(arguments, "text")?.filter(|text| !text.is_empty()).ok_or("send_message needs a non-empty `text`.")?;
    let to = optional_string(arguments, "to")?.filter(|to| !to.trim().is_empty());
    let target = match (to, optional_integer(arguments, "chat_id")?) {
        (Some(_), Some(_)) => return Err("Pass either `to` or `chat_id`, not both.".to_string()),
        (None, None) => return Err("send_message needs `to` or `chat_id`.".to_string()),
        (Some(to), None) => SendTarget::recipient(to)?,
        (None, Some(chat_id)) => {
            let chat = open_store()?.send_target(chat_id)?.ok_or_else(|| unknown_chat(chat_id))?;
            SendTarget::chat(&chat.guid, &chat.service)?
        }
    };
    let described_target = match &target {
        SendTarget::Recipient(recipient) => json!({ "to": recipient }),
        SendTarget::Chat { guid } => json!({ "chat_guid": guid }),
    };
    if optional_boolean(arguments, "dry_run")?.unwrap_or(false) {
        return Ok(json!({ "sent": false, "dry_run": true, "service": "imessage", "target": described_target }));
    }
    match send::send(&target, text) {
        Ok(()) => Ok(json!({ "sent": true, "service": "imessage", "target": described_target })),
        Err(SendFailure::NotStarted(detail)) => Err(format!("Not sent: {detail}")),
        Err(SendFailure::MayHaveCompleted(detail)) => Err(format!("Send may have gone through; check the conversation before retrying. {detail}")),
    }
}

fn open_store() -> Result<MessageStore, String> {
    MessageStore::open(&default_database_path())
}

fn unknown_chat(chat_id: i64) -> String {
    format!("No chat with id {chat_id}; list_chats shows the ids.")
}

fn limit(arguments: &Map<String, Value>, default: i64) -> Result<i64, String> {
    Ok(optional_integer(arguments, "limit")?.unwrap_or(default).clamp(1, MAX_LIMIT))
}

fn required_integer(arguments: &Map<String, Value>, name: &str) -> Result<i64, String> {
    optional_integer(arguments, name)?.ok_or_else(|| format!("`{name}` is required."))
}

fn optional_integer(arguments: &Map<String, Value>, name: &str) -> Result<Option<i64>, String> {
    match arguments.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_i64().map(Some).ok_or_else(|| format!("`{name}` must be an integer.")),
    }
}

fn optional_string<'a>(arguments: &'a Map<String, Value>, name: &str) -> Result<Option<&'a str>, String> {
    match arguments.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_str().map(Some).ok_or_else(|| format!("`{name}` must be a string.")),
    }
}

fn optional_boolean(arguments: &Map<String, Value>, name: &str) -> Result<Option<bool>, String> {
    match arguments.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_bool().map(Some).ok_or_else(|| format!("`{name}` must be true or false.")),
    }
}
