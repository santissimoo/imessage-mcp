// Queries ported from imsg (https://github.com/steipete/imsg), Sources/IMsgCore/MessageStore*.swift.
// Copyright (c) 2026 Peter Steinberger. MIT License.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use rusqlite::functions::FunctionFlags;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection, OpenFlags, Row};
use serde_json::{json, Value};

use crate::apple_time::{apple_nanos_to_iso, iso_to_apple_nanos};
use crate::typedstream::parse_attributed_body;

const BUSY_TIMEOUT_SECONDS: u64 = 5;
// Tapbacks are rows of their own; imsg hides them from history, search and watch.
const NOT_A_REACTION: &str =
    "(m.associated_message_type IS NULL OR NOT (m.associated_message_type BETWEEN 2000 AND 2006 OR m.associated_message_type BETWEEN 3000 AND 3006))";
// ROWID cursors follow physical messages, even when a row belongs to several chats.
const CANONICAL_CHAT_ID: &str = "(SELECT MIN(chat_id) FROM chat_message_join WHERE message_id = m.ROWID)";
const GROUP_CHAT_GUID_MARKER: &str = ";+;";

pub struct MessageStore {
    connection: Connection,
    schema: Schema,
}

struct Schema {
    has_attributed_body: bool,
    has_reaction_columns: bool,
    has_destination_caller_id: bool,
    has_thread_originator_guid: bool,
    has_date_edited: bool,
    has_date_retracted: bool,
    has_join_message_date: bool,
}

pub struct HistoryFilter<'a> {
    pub start: Option<&'a str>,
    pub end: Option<&'a str>,
}

pub struct SendTarget {
    pub guid: String,
    pub service: String,
}

pub fn default_database_path() -> PathBuf {
    if let Some(overridden) = std::env::var_os("IMESSAGE_MCP_DB") {
        return PathBuf::from(overridden);
    }
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join("Library/Messages/chat.db")
}

impl MessageStore {
    pub fn open(path: &Path) -> Result<Self, String> {
        Self::open_unchecked(path).map_err(|error| explain_open_failure(path, &error.to_string()))
    }

    fn open_unchecked(path: &Path) -> rusqlite::Result<Self> {
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        connection.busy_timeout(std::time::Duration::from_secs(BUSY_TIMEOUT_SECONDS))?;
        connection.create_scalar_function("imsg_search_text", 3, FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC, |context| {
            let candidate: String = context.get(0)?;
            let query: String = context.get(1)?;
            let exact: i64 = context.get(2)?;
            Ok(search_matches(&candidate, &query, exact != 0))
        })?;
        let message_columns = table_columns(&connection, "message")?;
        let join_columns = table_columns(&connection, "chat_message_join")?;
        let has = |column: &str| message_columns.contains(column);
        let schema = Schema {
            has_attributed_body: has("attributedbody"),
            has_reaction_columns: has("guid") && has("associated_message_guid") && has("associated_message_type"),
            has_destination_caller_id: has("destination_caller_id"),
            has_thread_originator_guid: has("thread_originator_guid"),
            has_date_edited: has("date_edited"),
            has_date_retracted: has("date_retracted"),
            has_join_message_date: join_columns.contains("message_date"),
        };
        if message_columns.is_empty() {
            return Err(rusqlite::Error::InvalidQuery);
        }
        Ok(Self { connection, schema })
    }

    pub fn list_chats(&self, limit: i64) -> Result<Vec<Value>, String> {
        let (last_date, message_join) =
            if self.schema.has_join_message_date { ("MAX(cmj.message_date)", "") } else { ("MAX(m.date)", "JOIN message m ON m.ROWID = cmj.message_id") };
        let sql = format!(
            "SELECT c.ROWID, IFNULL(NULLIF(c.display_name, ''), c.chat_identifier), IFNULL(c.chat_identifier, ''),
                    IFNULL(c.guid, ''), IFNULL(c.service_name, ''), {last_date} AS last_date
             FROM chat c
             JOIN chat_message_join cmj ON c.ROWID = cmj.chat_id
             {message_join}
             GROUP BY c.ROWID
             ORDER BY last_date DESC, c.ROWID DESC
             LIMIT ?"
        );
        let mut statement = self.connection.prepare(&sql).map_err(describe)?;
        let chats = statement
            .query_map([limit], |row| Ok((row.get::<_, i64>(0)?, chat_json(row)?, row.get::<_, Option<i64>>(5)?)))
            .map_err(describe)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(describe)?;
        chats
            .into_iter()
            .map(|(chat_id, mut chat, last_date)| {
                chat["last_message_at"] = last_date.map(apple_nanos_to_iso).into();
                chat["participants"] = self.participants(chat_id)?.into();
                Ok(chat)
            })
            .collect()
    }

    pub fn chat(&self, chat_id: i64) -> Result<Option<Value>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT c.ROWID, IFNULL(NULLIF(c.display_name, ''), c.chat_identifier), IFNULL(c.chat_identifier, ''),
                        IFNULL(c.guid, ''), IFNULL(c.service_name, '')
                 FROM chat c WHERE c.ROWID = ? LIMIT 1",
            )
            .map_err(describe)?;
        let mut rows = statement.query_map([chat_id], chat_json).map_err(describe)?;
        let Some(chat) = rows.next() else { return Ok(None) };
        let mut chat = chat.map_err(describe)?;
        chat["participants"] = self.participants(chat_id)?.into();
        Ok(Some(chat))
    }

    pub fn send_target(&self, chat_id: i64) -> Result<Option<SendTarget>, String> {
        Ok(self.chat(chat_id)?.map(|chat| SendTarget {
            guid: chat["guid"].as_str().unwrap_or_default().to_string(),
            service: chat["service"].as_str().unwrap_or_default().to_string(),
        }))
    }

    fn participants(&self, chat_id: i64) -> Result<Vec<String>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT DISTINCT h.id FROM chat_handle_join chj
                 JOIN handle h ON h.ROWID = chj.handle_id
                 WHERE chj.chat_id = ? AND IFNULL(h.id, '') != ''
                 ORDER BY h.id ASC",
            )
            .map_err(describe)?;
        let handles = statement.query_map([chat_id], |row| row.get(0)).map_err(describe)?;
        handles.collect::<rusqlite::Result<_>>().map_err(describe)
    }

    pub fn history(&self, chat_id: i64, limit: i64, filter: &HistoryFilter, with_attachments: bool) -> Result<Vec<Value>, String> {
        let mut sql = format!(
            "SELECT {} FROM message m
             JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
             LEFT JOIN handle h ON m.handle_id = h.ROWID
             WHERE cmj.chat_id = ?{}",
            self.select_list("cmj.chat_id"),
            self.reaction_filter()
        );
        let mut bindings = vec![SqlValue::Integer(chat_id)];
        if let Some(start) = filter.start {
            sql += " AND m.date >= ?";
            bindings.push(SqlValue::Integer(iso_to_apple_nanos(start)?));
        }
        if let Some(end) = filter.end {
            sql += " AND m.date < ?";
            bindings.push(SqlValue::Integer(iso_to_apple_nanos(end)?));
        }
        sql += " ORDER BY m.date DESC, m.ROWID DESC LIMIT ?";
        bindings.push(SqlValue::Integer(limit));
        self.messages(&sql, bindings, with_attachments)
    }

    pub fn search(&self, query: &str, exact: bool, limit: i64) -> Result<Vec<Value>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() || limit <= 0 {
            return Ok(vec![]);
        }
        // Rows whose text lives only in attributedBody cannot be matched in SQL, so they are
        // candidates decoded and matched here; the row limit doubles until enough of them match.
        let edited_candidate = if self.schema.has_date_edited { " OR m.date_edited > 0" } else { "" };
        let attributed_body_candidate = if self.schema.has_attributed_body {
            format!(" OR ((IFNULL(m.text, '') = ''{edited_candidate}) AND m.attributedBody IS NOT NULL)")
        } else {
            String::new()
        };
        let sql = format!(
            "SELECT {} FROM message m
             LEFT JOIN handle h ON m.handle_id = h.ROWID
             WHERE (imsg_search_text(IFNULL(m.text, ''), ?, ?){attributed_body_candidate}){}
             ORDER BY m.date DESC, m.ROWID DESC LIMIT ?",
            self.select_list(CANONICAL_CHAT_ID),
            self.reaction_filter()
        );
        let mut row_limit = limit;
        loop {
            let bindings = vec![SqlValue::Text(trimmed.to_string()), SqlValue::Integer(exact.into()), SqlValue::Integer(row_limit)];
            let candidates = self.messages(&sql, bindings, false)?;
            let candidate_count = candidates.len() as i64;
            let matches: Vec<Value> = candidates
                .into_iter()
                .filter(|message| search_matches(message["text"].as_str().unwrap_or_default(), trimmed, exact))
                .take(limit as usize)
                .collect();
            let Some(doubled) = row_limit.checked_mul(2) else { return Ok(matches) };
            if candidate_count < row_limit || matches.len() as i64 >= limit {
                return Ok(matches);
            }
            row_limit = doubled;
        }
    }

    pub fn max_rowid(&self) -> Result<i64, String> {
        self.connection.query_row("SELECT IFNULL(MAX(ROWID), 0) FROM message", [], |row| row.get(0)).map_err(describe)
    }

    /// Messages with a ROWID above the cursor, oldest first: the query behind `imsg watch`.
    pub fn messages_after(&self, after_rowid: i64, chat_id: Option<i64>, limit: i64) -> Result<Vec<Value>, String> {
        let (chat_column, chat_join) = match chat_id {
            Some(_) => ("cmj.chat_id", "JOIN chat_message_join cmj ON m.ROWID = cmj.message_id"),
            None => (CANONICAL_CHAT_ID, ""),
        };
        let mut sql = format!(
            "SELECT {} FROM message m {chat_join}
             LEFT JOIN handle h ON m.handle_id = h.ROWID
             WHERE m.ROWID > ?{}",
            self.select_list(chat_column),
            self.reaction_filter()
        );
        let mut bindings = vec![SqlValue::Integer(after_rowid)];
        if let Some(chat_id) = chat_id {
            sql += " AND cmj.chat_id = ?";
            bindings.push(SqlValue::Integer(chat_id));
        }
        sql += " ORDER BY m.ROWID ASC LIMIT ?";
        bindings.push(SqlValue::Integer(limit));
        self.messages(&sql, bindings, true)
    }

    fn reaction_filter(&self) -> String {
        if self.schema.has_reaction_columns {
            format!(" AND {NOT_A_REACTION}")
        } else {
            String::new()
        }
    }

    fn select_list(&self, chat_id_column: &str) -> String {
        let optional = |present: bool, column: &'static str| if present { column } else { "NULL" };
        format!(
            "m.ROWID, {chat_id_column}, h.id, IFNULL(m.text, ''), m.date, m.is_from_me, m.service, {}, {}, \
             (SELECT COUNT(*) FROM message_attachment_join maj WHERE maj.message_id = m.ROWID), {}, {}, {}, {}",
            optional(self.schema.has_destination_caller_id, "m.destination_caller_id"),
            optional(self.schema.has_reaction_columns, "m.guid"),
            optional(self.schema.has_attributed_body, "m.attributedBody"),
            optional(self.schema.has_thread_originator_guid, "m.thread_originator_guid"),
            optional(self.schema.has_date_edited, "m.date_edited"),
            optional(self.schema.has_date_retracted, "m.date_retracted"),
        )
    }

    fn messages(&self, sql: &str, bindings: Vec<SqlValue>, with_attachments: bool) -> Result<Vec<Value>, String> {
        let mut statement = self.connection.prepare(sql).map_err(describe)?;
        let decoded =
            statement.query_map(params_from_iter(bindings), decode_message).map_err(describe)?.collect::<rusqlite::Result<Vec<Value>>>().map_err(describe)?;
        if !with_attachments {
            return Ok(decoded);
        }
        decoded
            .into_iter()
            .map(|mut message| {
                if message["attachments_count"].as_i64().unwrap_or(0) > 0 {
                    message["attachments"] = self.attachments(message["id"].as_i64().unwrap_or(0))?.into();
                }
                Ok(message)
            })
            .collect()
    }

    fn attachments(&self, message_id: i64) -> Result<Vec<Value>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT IFNULL(a.filename, ''), IFNULL(a.transfer_name, ''), IFNULL(a.uti, ''), IFNULL(a.mime_type, ''),
                        IFNULL(a.total_bytes, 0), IFNULL(a.is_sticker, 0)
                 FROM message_attachment_join maj
                 JOIN attachment a ON a.ROWID = maj.attachment_id
                 WHERE maj.message_id = ?",
            )
            .map_err(describe)?;
        let attachments = statement
            .query_map([message_id], |row| {
                let filename: String = row.get(0)?;
                let path = expand_tilde(&filename);
                Ok(json!({
                    "filename": filename,
                    "transfer_name": row.get::<_, String>(1)?,
                    "uti": row.get::<_, String>(2)?,
                    "mime_type": row.get::<_, String>(3)?,
                    "total_bytes": row.get::<_, i64>(4)?,
                    "is_sticker": row.get::<_, i64>(5)? != 0,
                    "missing": path.as_os_str().is_empty() || !path.is_file(),
                    "path": path,
                }))
            })
            .map_err(describe)?;
        attachments.collect::<rusqlite::Result<_>>().map_err(describe)
    }
}

fn chat_json(row: &Row) -> rusqlite::Result<Value> {
    let guid: String = row.get(3)?;
    Ok(json!({
        "id": row.get::<_, i64>(0)?,
        "name": row.get::<_, Option<String>>(1)?.unwrap_or_default(),
        "identifier": row.get::<_, String>(2)?,
        "is_group": guid.contains(GROUP_CHAT_GUID_MARKER),
        "guid": guid,
        "service": row.get::<_, String>(4)?,
    }))
}

fn decode_message(row: &Row) -> rusqlite::Result<Value> {
    let handle: String = row.get::<_, Option<String>>(2)?.unwrap_or_default();
    let stored_text: String = row.get(3)?;
    let is_from_me = row.get::<_, Option<i64>>(5)?.unwrap_or(0) != 0;
    let destination_caller_id: String = row.get::<_, Option<String>>(7)?.unwrap_or_default();
    let attachments_count: i64 = row.get(9)?;
    let body: Vec<u8> = row.get::<_, Option<Vec<u8>>>(10)?.unwrap_or_default();
    let thread_originator_guid: String = row.get::<_, Option<String>>(11)?.unwrap_or_default();
    let edited_at = row.get::<_, Option<i64>>(12)?.filter(|nanos| *nanos > 0);
    let unsent_at = row.get::<_, Option<i64>>(13)?.filter(|nanos| *nanos > 0);

    // An edited body is authoritative, even when empty or no longer decodable.
    let text = if unsent_at.is_some() {
        String::new()
    } else if stored_text.is_empty() || (edited_at.is_some() && !body.is_empty()) {
        parse_attributed_body(&body)
    } else {
        stored_text
    };
    // Outgoing rows join the recipient's handle, so the local account in destination_caller_id is the real sender.
    let sender = if !destination_caller_id.is_empty() && (is_from_me || handle.is_empty()) { destination_caller_id } else { handle };

    Ok(json!({
        "id": row.get::<_, i64>(0)?,
        "chat_id": row.get::<_, Option<i64>>(1)?,
        "guid": row.get::<_, Option<String>>(8)?,
        "sender": sender,
        "is_from_me": is_from_me,
        "text": text,
        "created_at": apple_nanos_to_iso(row.get::<_, Option<i64>>(4)?.unwrap_or(0)),
        "service": row.get::<_, Option<String>>(6)?,
        "attachments_count": if unsent_at.is_some() { 0 } else { attachments_count },
        "reply_to_guid": if thread_originator_guid.is_empty() { None } else { Some(thread_originator_guid) },
        "edited_at": edited_at.map(apple_nanos_to_iso),
        "unsent_at": unsent_at.map(apple_nanos_to_iso),
    }))
}

fn search_matches(candidate: &str, query: &str, exact: bool) -> bool {
    let (candidate, query) = (candidate.to_lowercase(), query.to_lowercase());
    if exact {
        candidate == query
    } else {
        candidate.contains(&query)
    }
}

fn table_columns(connection: &Connection, table: &str) -> rusqlite::Result<HashSet<String>> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    let columns = statement.query_map([], |row| Ok(row.get::<_, String>(1)?.to_lowercase()))?;
    columns.collect()
}

fn expand_tilde(path: &str) -> PathBuf {
    match path.strip_prefix("~/") {
        Some(rest) => PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(rest),
        None => PathBuf::from(path),
    }
}

fn describe(error: rusqlite::Error) -> String {
    format!("Messages database query failed: {error}")
}

fn explain_open_failure(path: &Path, detail: &str) -> String {
    let lowered = detail.to_lowercase();
    let sqlite_refused = ["authorization denied", "unable to open database", "cannot open", "out of memory"].iter().any(|marker| lowered.contains(marker));
    let denied = match std::fs::metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return format!("No Messages database at {}.", path.display()),
        Err(error) => error.kind() == std::io::ErrorKind::PermissionDenied || sqlite_refused,
        Ok(_) => sqlite_refused,
    };
    if !denied {
        return format!("Cannot read the Messages database at {}: {detail}", path.display());
    }
    let launchers = crate::process_ancestry::launcher_chain();
    let grant_target = match (launchers.is_empty(), std::env::current_exe()) {
        (true, Ok(binary)) => format!("this binary: add {} there, then run `imessage-mcp install` again to restart it", binary.display()),
        _ => format!("the app that launched imessage-mcp ({}): enable it there, then restart it", launchers.join(" < ")),
    };
    format!(
        "macOS denied access to {} ({detail}). Reading Messages needs Full Disk Access \
         (System Settings > Privacy & Security > Full Disk Access) for {grant_target}.",
        path.display()
    )
}
