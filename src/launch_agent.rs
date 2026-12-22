//! `install` and `uninstall`: a per-user LaunchAgent that runs `imessage-mcp serve`.
//! launchd starts the binary itself, so macOS grants Full Disk Access and Automation to the binary and to nothing else.

use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::http::{token_path, ENDPOINT_PATH};

const LABEL: &str = "io.github.santissimoo.imessage-mcp";
const LAUNCHCTL: &str = "/bin/launchctl";
const TOKEN_BYTES: usize = 32;

pub fn install(port: u16, executor: Option<crate::changes::Executor>) -> Result<(), String> {
    let binary = std::env::current_exe().map_err(|error| format!("Cannot find this binary's own path: {error}"))?;
    let token = token_path();
    create_token_if_missing(&token)?;
    let log = home()?.join("Library/Logs/imessage-mcp.log");
    let plist = plist_path()?;
    write_file(&plist, &plist_contents(&binary, port, &log, executor.as_ref()))?;

    let domain = launchd_domain()?;
    // Fails when the agent is not loaded yet, which is the first install.
    let _ = Command::new(LAUNCHCTL).args(["bootout", &format!("{domain}/{LABEL}")]).output();
    let loaded = Command::new(LAUNCHCTL)
        .args(["bootstrap", &domain])
        .arg(&plist)
        .output()
        .map_err(|error| format!("Cannot run {LAUNCHCTL}: {error}"))?;
    if !loaded.status.success() {
        return Err(format!("launchctl could not load {}: {}", plist.display(), String::from_utf8_lossy(&loaded.stderr).trim()));
    }

    println!("imessage-mcp is running and starts at login.");
    println!("  Endpoint    http://127.0.0.1:{port}{ENDPOINT_PATH}");
    println!("  Token file  {} (send its contents as `Authorization: Bearer <token>`)", token.display());
    println!("  Log         {}", log.display());
    println!("To read messages, add this binary under System Settings > Privacy & Security > Full Disk Access:");
    println!("  {}", binary.display());
    println!("then run `imessage-mcp install` again.");
    Ok(())
}

pub fn uninstall() -> Result<(), String> {
    let _ = Command::new(LAUNCHCTL).args(["bootout", &format!("{}/{LABEL}", launchd_domain()?)]).output();
    let token = token_path();
    for path in [plist_path()?, token.clone()] {
        match std::fs::remove_file(&path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(format!("Cannot remove {}: {error}", path.display())),
            _ => {}
        }
    }
    if let Some(directory) = token.parent() {
        let _ = std::fs::remove_dir(directory);
    }
    println!("imessage-mcp is stopped and its LaunchAgent and token are removed.");
    Ok(())
}

fn plist_contents(binary: &Path, port: u16, log: &Path, executor: Option<&crate::changes::Executor>) -> String {
    let extra = executor.map(|e| format!(
        "<string>--executor</string><string>{}</string><string>{}</string>",
        xml_escaped(&e.binary), xml_escaped(&e.app)
    )).unwrap_or_default();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>{}</string><string>serve</string><string>--port</string><string>{port}</string>{extra}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>{}</string>
</dict>
</plist>
"#,
        xml_escaped(&binary.to_string_lossy()),
        xml_escaped(&log.to_string_lossy())
    )
}

fn xml_escaped(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn create_token_if_missing(path: &Path) -> Result<(), String> {
    if path.exists() {
        return Ok(());
    }
    let describe = |error: std::io::Error| format!("Cannot create the token file {}: {error}", path.display());
    if let Some(directory) = path.parent() {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(directory).map_err(describe)?;
    }
    let mut random = [0u8; TOKEN_BYTES];
    std::fs::File::open("/dev/urandom").and_then(|mut source| source.read_exact(&mut random)).map_err(describe)?;
    let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).map_err(describe)?;
    writeln!(file, "{token}").map_err(describe)
}

fn write_file(path: &Path, contents: &str) -> Result<(), String> {
    let describe = |error: std::io::Error| format!("Cannot write {}: {error}", path.display());
    if let Some(directory) = path.parent() {
        std::fs::create_dir_all(directory).map_err(describe)?;
    }
    std::fs::write(path, contents).map_err(describe)
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "HOME is not set.".to_string())
}

fn plist_path() -> Result<PathBuf, String> {
    Ok(home()?.join("Library/LaunchAgents").join(format!("{LABEL}.plist")))
}

fn launchd_domain() -> Result<String, String> {
    let home = home()?;
    let owner = std::fs::metadata(&home).map_err(|error| format!("Cannot read {}: {error}", home.display()))?.uid();
    Ok(format!("gui/{owner}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn plist_runs_the_binary_itself_in_serve_mode() {
        let plist = plist_contents(Path::new("/Users/sam/R&D/imessage-mcp"), 4321, Path::new("/Users/sam/Library/Logs/imessage-mcp.log"), None);
        assert!(plist.contains("<array><string>/Users/sam/R&amp;D/imessage-mcp</string><string>serve</string><string>--port</string><string>4321</string></array>"));
        assert!(plist.contains("<key>Label</key><string>io.github.santissimoo.imessage-mcp</string>"));
        assert!(plist.contains("<key>KeepAlive</key><true/>"));
    }

    #[test]
    fn token_is_random_private_and_kept_once_created() {
        let directory = std::env::temp_dir().join(format!("imessage-mcp-install-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        let path = directory.join("nested/token");
        create_token_if_missing(&path).unwrap();
        let token = std::fs::read_to_string(&path).unwrap();
        assert_eq!(token.trim().len(), TOKEN_BYTES * 2);
        assert!(token.trim().bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);

        create_token_if_missing(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), token, "an existing token survives a second install");
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
