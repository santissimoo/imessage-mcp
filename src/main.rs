mod apple_time;
mod changes;
mod http;
mod launch_agent;
mod process_ancestry;
mod send;
mod store;
mod tools;
mod typedstream;

use std::io::{BufRead, Write};

use serde_json::{json, Map, Value};

const SERVER_NAME: &str = "imessage-mcp";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
const SUPPORTED_PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
pub const PARSE_ERROR: i64 = -32700;
const ICON_SVG: &str = include_str!("../assets/icon.svg");
const DARK_ICON_SVG: &str = include_str!("../assets/icon-dark.svg");
const INSTRUCTIONS: &str = "Read and send Apple Messages on this Mac. Find a chat with list_chats or search_messages, read it with get_history, \
and send with send_message (iMessage only, never SMS). get_new_messages reads a cursor page. Stdio clients may subscribe to imessage://messages/cursor. \
Reading needs Full Disk Access and sending needs Automation permission for Messages: for this binary when `imessage-mcp install` runs it, \
otherwise for the app that launched it.";
const USAGE: &str = "Usage:
  imessage-mcp                      Speak MCP over stdio
  imessage-mcp install [--port N] [--executor /absolute/path APP_SLUG]   Run the HTTP server at login (a per-user LaunchAgent) and start it now
  imessage-mcp uninstall            Stop the HTTP server and remove its LaunchAgent and token
  imessage-mcp serve [--port N] [--executor /absolute/path APP_SLUG]     Speak MCP over HTTP on 127.0.0.1 (what the LaunchAgent runs)";

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let outcome = match arguments.first().map(String::as_str) {
        None => {
            serve_stdio();
            Ok(())
        }
        Some("--version" | "-V") => {
            println!("{SERVER_NAME} {SERVER_VERSION}");
            Ok(())
        }
        Some("--help" | "-h") => {
            println!("{SERVER_NAME} {SERVER_VERSION}\nMCP server for Apple Messages.\n\n{USAGE}\n\n{INSTRUCTIONS}");
            Ok(())
        }
        Some("serve") => server_options(&arguments[1..]).and_then(|(port, executor)| http::serve(port, executor)),
        Some("install") => server_options(&arguments[1..]).and_then(|(port, executor)| launch_agent::install(port, executor)),
        Some("uninstall") if arguments.len() == 1 => launch_agent::uninstall(),
        Some(unknown) => Err(format!("Unknown argument {unknown}.\n\n{USAGE}")),
    };
    if let Err(message) = outcome {
        eprintln!("{message}");
        std::process::exit(2);
    }
}

fn server_options(options: &[String]) -> Result<(u16, Option<changes::Executor>), String> {
    if let [rest @ .., flag, binary, app] = options {
        if flag == "--executor" {
            if !std::path::Path::new(binary).is_absolute() || !std::path::Path::new(binary).is_file()
                || app.is_empty() || !app.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
                return Err("--executor requires an absolute path to the Executor CLI and an app slug".into());
            }
            return Ok((port_option(rest)?, Some(changes::Executor { binary: binary.clone(), app: app.clone() })));
        }
    }
    Ok((port_option(options)?, None))
}

fn port_option(options: &[String]) -> Result<u16, String> {
    match options {
        [] => Ok(http::DEFAULT_PORT),
        [flag, port] if flag == "--port" => port.parse().map_err(|_| format!("--port needs a number from 0 to 65535, got {port}.")),
        _ => Err(format!("Unexpected arguments.\n\n{USAGE}")),
    }
}

fn write_frame(frame: &Value) -> std::io::Result<()> {
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{frame}")?;
    stdout.flush()
}

fn serve_stdio() {
    let mut session = changes::Session::default();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(request) => session.handle(&request),
            Err(error) => Some(failure(Value::Null, PARSE_ERROR, &format!("Invalid JSON: {error}"))),
        };
        if let Some(response) = response {
            if write_frame(&response).is_err() {
                break;
            }
        }
    }
}

/// Returns None for notifications, which get no reply.
pub fn handle(request: &Value) -> Option<Value> {
    let id = request.get("id")?.clone();
    let method = request["method"].as_str().unwrap_or_default();
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": negotiated_protocol_version(&request["params"]["protocolVersion"]),
            "capabilities": { "tools": {} },
            "serverInfo": {
                "name": SERVER_NAME,
                "title": "Apple Messages",
                "version": SERVER_VERSION,
                "icons": [
                    { "src": svg_data_uri(ICON_SVG), "mimeType": "image/svg+xml", "sizes": ["any"], "theme": "light" },
                    { "src": svg_data_uri(DARK_ICON_SVG), "mimeType": "image/svg+xml", "sizes": ["any"], "theme": "dark" },
                ],
            },
            "instructions": INSTRUCTIONS,
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools::definitions() })),
        "tools/call" => call_tool(&request["params"]),
        _ => Err((METHOD_NOT_FOUND, format!("Method not found: {method}"))),
    };
    Some(match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => failure(id, code, &message),
    })
}

fn svg_data_uri(svg: &str) -> String {
    format!("data:image/svg+xml;base64,{}", base64(svg.as_bytes()))
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let group = chunk.iter().enumerate().fold(0u32, |group, (index, byte)| group | (*byte as u32) << (16 - 8 * index));
        for position in 0..4 {
            let is_padding = position > chunk.len();
            encoded.push(if is_padding { '=' } else { ALPHABET[(group >> (18 - 6 * position) & 63) as usize] as char });
        }
    }
    encoded
}

fn negotiated_protocol_version(requested: &Value) -> &'static str {
    SUPPORTED_PROTOCOL_VERSIONS.into_iter().find(|version| requested.as_str() == Some(version)).unwrap_or(SUPPORTED_PROTOCOL_VERSIONS[0])
}

fn call_tool(params: &Value) -> Result<Value, (i64, String)> {
    let name = params["name"].as_str().ok_or((INVALID_PARAMS, "tools/call needs a tool name.".to_string()))?;
    let no_arguments = Map::new();
    let arguments = params["arguments"].as_object().unwrap_or(&no_arguments);
    Ok(match tools::call(name, arguments) {
        Ok(structured) => json!({ "content": [{ "type": "text", "text": structured.to_string() }], "structuredContent": structured, "isError": false }),
        Err(message) => json!({ "content": [{ "type": "text", "text": message }], "isError": true }),
    })
}

pub fn failure(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_option_defaults_and_parses() {
        let options = |values: &[&str]| values.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        assert_eq!(port_option(&[]), Ok(http::DEFAULT_PORT));
        assert_eq!(port_option(&options(&["--port", "0"])), Ok(0));
        assert!(port_option(&options(&["--port", "70000"])).is_err());
        assert!(port_option(&options(&["--verbose"])).is_err());
    }

    #[test]
    fn base64_pads_like_rfc_4648() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }
}
