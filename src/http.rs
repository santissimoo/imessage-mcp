//! MCP over streamable HTTP, bound to loopback and gated by a bearer token.
//! Every POST is answered with one JSON body; there are no sessions or streams.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

pub const DEFAULT_PORT: u16 = 4321;
pub const ENDPOINT_PATH: &str = "/mcp";
const TOKEN_FILE_OVERRIDE: &str = "IMESSAGE_MCP_TOKEN_FILE";
const SOCKET_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HEADER_BYTES: u64 = 16 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const MIN_TOKEN_LENGTH: usize = 32;

pub fn token_path() -> PathBuf {
    if let Some(overridden) = std::env::var_os(TOKEN_FILE_OVERRIDE) {
        return PathBuf::from(overridden);
    }
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join("Library/Application Support/imessage-mcp/token")
}

pub fn serve(port: u16, executor: Option<crate::changes::Executor>) -> Result<(), String> {
    let token = Arc::new(read_token(&token_path())?);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|error| format!("Cannot listen on 127.0.0.1:{port}: {error}"))?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let _watcher = executor.map(crate::changes::Executor::start).transpose()?;
    eprintln!("imessage-mcp listening on http://{address}{ENDPOINT_PATH}");
    for stream in listener.incoming().flatten() {
        let token = Arc::clone(&token);
        std::thread::spawn(move || {
            let _ = answer(stream, &token);
        });
    }
    Ok(())
}

fn read_token(path: &Path) -> Result<String, String> {
    let metadata = std::fs::metadata(path).map_err(|error| format!("Cannot read the token file {}: {error}. Run `imessage-mcp install` to create it.", path.display()))?;
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(format!("The token file {} must be readable by its owner only (chmod 600).", path.display()));
    }
    let token = std::fs::read_to_string(path).map_err(|error| format!("Cannot read the token file {}: {error}", path.display()))?.trim().to_string();
    if token.len() < MIN_TOKEN_LENGTH {
        return Err(format!("The token file {} holds fewer than {MIN_TOKEN_LENGTH} characters.", path.display()));
    }
    Ok(token)
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(header, _)| header == name).map(|(_, value)| value.as_str())
    }
}

struct Response {
    status: &'static str,
    extra_header: &'static str,
    body: String,
}

impl Response {
    fn empty(status: &'static str) -> Self {
        Self { status, extra_header: "", body: String::new() }
    }

    fn json(status: &'static str, body: &Value) -> Self {
        Self { status, extra_header: "Content-Type: application/json\r\n", body: body.to_string() }
    }
}

fn answer(stream: TcpStream, token: &str) -> std::io::Result<()> {
    stream.set_read_timeout(Some(SOCKET_TIMEOUT))?;
    stream.set_write_timeout(Some(SOCKET_TIMEOUT))?;
    let mut reader = BufReader::new(&stream);
    let response = match read_request(&mut reader) {
        Some(request) => respond(&request, &mut reader, token),
        None => Response::empty("400 Bad Request"),
    };
    let mut stream = &stream;
    write!(
        stream,
        "HTTP/1.1 {}\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
        response.status,
        response.extra_header,
        response.body.len(),
        response.body
    )?;
    stream.flush()
}

fn read_request(reader: &mut impl BufRead) -> Option<Request> {
    let mut head = reader.take(MAX_HEADER_BYTES);
    let mut line = String::new();
    head.read_line(&mut line).ok()?;
    let mut request_line = line.split_whitespace();
    let method = request_line.next()?.to_string();
    let target = request_line.next()?;
    let path = target.split('?').next()?.to_string();
    let mut headers = Vec::new();
    loop {
        line.clear();
        if head.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let header = line.trim_end();
        if header.is_empty() {
            return Some(Request { method, path, headers });
        }
        let (name, value) = header.split_once(':')?;
        headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
    }
}

fn respond(request: &Request, body: &mut impl Read, token: &str) -> Response {
    // A browser page is never a client: refusing foreign Host values and every Origin stops DNS rebinding.
    if !request.header("host").is_some_and(is_loopback_host) || request.header("origin").is_some() {
        return Response::empty("403 Forbidden");
    }
    if !is_authorized(request.header("authorization"), token) {
        return Response { status: "401 Unauthorized", extra_header: "WWW-Authenticate: Bearer\r\n", body: String::new() };
    }
    if request.path != ENDPOINT_PATH {
        return Response::empty("404 Not Found");
    }
    if request.method != "POST" {
        return Response { status: "405 Method Not Allowed", extra_header: "Allow: POST\r\n", body: String::new() };
    }
    let Some(length) = request.header("content-length").and_then(|length| length.parse::<usize>().ok()) else {
        return Response::empty("411 Length Required");
    };
    if length > MAX_BODY_BYTES {
        return Response::empty("413 Content Too Large");
    }
    let mut bytes = vec![0; length];
    if body.read_exact(&mut bytes).is_err() {
        return Response::empty("400 Bad Request");
    }
    match serde_json::from_slice::<Value>(&bytes) {
        Err(error) => Response::json("400 Bad Request", &crate::failure(Value::Null, crate::PARSE_ERROR, &format!("Invalid JSON: {error}"))),
        Ok(message) => match crate::handle(&message) {
            Some(reply) => Response::json("200 OK", &reply),
            None => Response::empty("202 Accepted"),
        },
    }
}

fn is_loopback_host(host: &str) -> bool {
    let name = host.rsplit_once(':').map_or(host, |(name, _port)| name);
    name == "127.0.0.1" || name.eq_ignore_ascii_case("localhost")
}

fn is_authorized(authorization: Option<&str>, token: &str) -> bool {
    let Some((scheme, presented)) = authorization.and_then(|value| value.split_once(' ')) else { return false };
    scheme.eq_ignore_ascii_case("bearer") && constant_time_equals(presented.trim().as_bytes(), token.as_bytes())
}

fn constant_time_equals(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len() && left.iter().zip(right).fold(0, |difference, (a, b)| difference | (a ^ b)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    fn exchange(raw: &str) -> Response {
        let mut reader = BufReader::new(raw.as_bytes());
        let request = read_request(&mut reader).expect("request parses");
        respond(&request, &mut reader, TOKEN)
    }

    fn post(headers: &str, body: &str) -> Response {
        exchange(&format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:4321\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len()))
    }

    fn authorized() -> String {
        format!("Authorization: Bearer {TOKEN}\r\n")
    }

    #[test]
    fn answers_a_request_with_json_and_a_notification_with_202() {
        let pong = post(&authorized(), r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#);
        assert_eq!(pong.status, "200 OK");
        assert_eq!(pong.body, r#"{"id":7,"jsonrpc":"2.0","result":{}}"#);

        let notified = post(&authorized(), r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert_eq!(notified.status, "202 Accepted");
        assert!(notified.body.is_empty());
    }

    #[test]
    fn refuses_a_missing_or_wrong_token() {
        assert_eq!(post("", "{}").status, "401 Unauthorized");
        assert_eq!(post("Authorization: Bearer 0123456789abcdef0123456789abcdeX\r\n", "{}").status, "401 Unauthorized");
        assert_eq!(post(&format!("Authorization: Basic {TOKEN}\r\n"), "{}").status, "401 Unauthorized");
    }

    #[test]
    fn refuses_browser_and_rebound_requests_even_with_the_token() {
        assert_eq!(post(&format!("{}Origin: https://example.com\r\n", authorized()), "{}").status, "403 Forbidden");
        let rebound = exchange(&format!("POST /mcp HTTP/1.1\r\nHost: example.com\r\n{}Content-Length: 2\r\n\r\n{{}}", authorized()));
        assert_eq!(rebound.status, "403 Forbidden");
    }

    #[test]
    fn refuses_other_paths_methods_and_bad_bodies() {
        let elsewhere = exchange(&format!("POST /other HTTP/1.1\r\nHost: localhost\r\n{}Content-Length: 2\r\n\r\n{{}}", authorized()));
        assert_eq!(elsewhere.status, "404 Not Found");
        let stream_request = exchange(&format!("GET /mcp HTTP/1.1\r\nHost: localhost:4321\r\n{}\r\n", authorized()));
        assert_eq!(stream_request.status, "405 Method Not Allowed");
        let unsized_request = exchange(&format!("POST /mcp HTTP/1.1\r\nHost: localhost\r\n{}\r\n", authorized()));
        assert_eq!(unsized_request.status, "411 Length Required");
        let oversized = exchange(&format!("POST /mcp HTTP/1.1\r\nHost: localhost\r\n{}Content-Length: {}\r\n\r\n", authorized(), MAX_BODY_BYTES + 1));
        assert_eq!(oversized.status, "413 Content Too Large");
        let malformed = post(&authorized(), "not json");
        assert_eq!(malformed.status, "400 Bad Request");
        assert!(malformed.body.contains("-32700"));
    }

    #[test]
    fn token_file_must_be_private_and_long_enough() {
        let directory = std::env::temp_dir().join(format!("imessage-mcp-token-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("token");
        std::fs::write(&path, format!("{TOKEN}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_token(&path).unwrap_err().contains("owner only"));
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(read_token(&path).unwrap(), TOKEN);
        std::fs::write(&path, "short").unwrap();
        assert!(read_token(&path).unwrap_err().contains("fewer than"));
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
