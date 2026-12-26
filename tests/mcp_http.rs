//! Drives the real binary's HTTP mode on an ephemeral loopback port. The token and recipient are made up.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

const TOKEN: &str = "synthetic-token-0123456789abcdef0123456789";
// Fails a stuck exchange instead of hanging the suite.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(10);

struct Server {
    child: Child,
    address: String,
    directory: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

impl Server {
    fn start(test_name: &str) -> Self {
        let directory = std::env::temp_dir().join(format!("imessage-mcp-http-{test_name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).unwrap();
        let token_file = directory.join("token");
        std::fs::write(&token_file, TOKEN).unwrap();
        std::fs::set_permissions(&token_file, std::fs::Permissions::from_mode(0o600)).unwrap();

        let mut child = Command::new(env!("CARGO_BIN_EXE_imessage-mcp"))
            .args(["serve", "--port", "0"])
            .env("IMESSAGE_MCP_TOKEN_FILE", &token_file)
            .env("IMESSAGE_MCP_DB", directory.join("absent.db"))
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut announcement = String::new();
        BufReader::new(child.stderr.take().unwrap()).read_line(&mut announcement).unwrap();
        let address = announcement.trim().strip_prefix("imessage-mcp listening on http://").and_then(|rest| rest.strip_suffix("/mcp")).unwrap().to_string();
        assert!(address.starts_with("127.0.0.1:"), "binds loopback only, got {address}");
        Self { child, address, directory }
    }

    /// Returns the status line and the body.
    fn post(&self, token: Option<&str>, body: &Value) -> (String, String) {
        let body = body.to_string();
        let authorization = token.map(|token| format!("Authorization: Bearer {token}\r\n")).unwrap_or_default();
        let mut stream = TcpStream::connect(&self.address).unwrap();
        stream.set_read_timeout(Some(RESPONSE_TIMEOUT)).unwrap();
        write!(
            stream,
            "POST /mcp HTTP/1.1\r\nHost: {}\r\n{authorization}Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",
            self.address,
            body.len()
        )
        .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        (head.lines().next().unwrap().to_string(), body.to_string())
    }

    fn rpc(&self, method: &str, params: Value) -> Value {
        let (status, body) = self.post(Some(TOKEN), &json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }));
        assert_eq!(status, "HTTP/1.1 200 OK");
        serde_json::from_str(&body).unwrap()
    }
}

#[test]
fn serves_mcp_over_http_to_a_caller_with_the_token() {
    let server = Server::start("mcp");
    let initialized =
        server.rpc("initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "test", "version": "0" } }));
    assert_eq!(initialized["result"]["serverInfo"]["name"], "imessage-mcp");

    let (notified, _) = server.post(Some(TOKEN), &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    assert_eq!(notified, "HTTP/1.1 202 Accepted");

    let listed = server.rpc("tools/list", json!({}));
    assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 6);

    let dry_run = server.rpc("tools/call", json!({ "name": "send_message", "arguments": { "to": "+15550100101", "text": "hello", "dry_run": true } }));
    assert_eq!(dry_run["result"]["structuredContent"], json!({ "sent": false, "dry_run": true, "service": "imessage", "target": { "to": "+15550100101" } }));

    let unreadable = server.rpc("tools/call", json!({ "name": "list_chats", "arguments": {} }));
    assert_eq!(unreadable["result"]["isError"], true);
}

#[test]
fn refuses_callers_without_the_token() {
    let server = Server::start("auth");
    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    assert_eq!(server.post(None, &ping).0, "HTTP/1.1 401 Unauthorized");
    assert_eq!(server.post(Some("synthetic-token-0123456789abcdef0123456780"), &ping).0, "HTTP/1.1 401 Unauthorized");
    assert_eq!(server.post(Some(TOKEN), &ping).0, "HTTP/1.1 200 OK");
}

#[test]
fn refuses_to_start_when_the_token_file_is_readable_by_others() {
    let directory = std::env::temp_dir().join(format!("imessage-mcp-http-open-token-{}", std::process::id()));
    std::fs::create_dir_all(&directory).unwrap();
    let token_file = directory.join("token");
    std::fs::write(&token_file, TOKEN).unwrap();
    std::fs::set_permissions(&token_file, std::fs::Permissions::from_mode(0o644)).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_imessage-mcp"))
        .args(["serve", "--port", "0"])
        .env("IMESSAGE_MCP_TOKEN_FILE", &token_file)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("owner only"));
    std::fs::remove_dir_all(&directory).unwrap();
}
