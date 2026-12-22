//! Stdio subscriptions are scoped to a single MCP connection. HTTP is stateless.
use backend::{observe, Subscription};
use serde_json::{json, Value};

use crate::store::{default_database_path, MessageStore};

const URI: &str = "imessage://messages/cursor";

#[derive(Default)]
pub struct Session {
    watcher: Option<Subscription>,
}

impl Session {
    pub fn handle(&mut self, request: &Value) -> Option<Value> {
        let id = request.get("id")?.clone();
        let method = request["method"].as_str().unwrap_or_default();
        if method == "initialize" {
            let mut answer = crate::handle(request)?;
            answer["result"]["capabilities"]["resources"] = json!({"subscribe": true});
            return Some(answer);
        }
        let result = match method {
            "resources/list" => json!({"resources":[{"uri":URI,"name":"Messages cursor","mimeType":"application/json"}]}),
            "resources/templates/list" => json!({"resourceTemplates":[]}),
            "resources/read" | "resources/subscribe" | "resources/unsubscribe" if request["params"]["uri"] != URI => {
                return Some(crate::failure(id, -32002, "Unknown resource"));
            }
            "resources/read" => {
                let cursor = MessageStore::open(&default_database_path()).and_then(|s| s.max_rowid());
                match cursor {
                    Ok(row) => json!({"contents":[{"uri":URI,"mimeType":"application/json","text":json!({"next_rowid":row}).to_string()}]}),
                    Err(error) => return Some(crate::failure(id, -32603, &error)),
                }
            }
            "resources/subscribe" => {
                if self.watcher.is_none() {
                    match observe(&default_database_path(), || {
                        let _ =
                            crate::write_frame(&json!({"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":URI}}));
                    }) {
                        Ok(watcher) => self.watcher = Some(watcher),
                        Err(error) => return Some(crate::failure(id, -32603, &error)),
                    }
                }
                json!({})
            }
            "resources/unsubscribe" => {
                self.watcher = None;
                json!({})
            }
            _ => return crate::handle(request),
        };
        Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
    }
}

#[cfg(target_os = "macos")]
mod backend {
    use kqueue::{
        EventFilter::{EVFILT_READ, EVFILT_VNODE},
        FilterFlag as F, Ident, Watcher,
    };
    use std::io::{self, ErrorKind};
    use std::os::unix::{fs::MetadataExt, io::AsRawFd, net::UnixStream};
    use std::path::Path;

    pub struct Subscription {
        cancel: UnixStream,
        worker: Option<std::thread::JoinHandle<()>>,
    }
    impl Drop for Subscription {
        fn drop(&mut self) {
            let _ = self.cancel.shutdown(std::net::Shutdown::Both);
            if let Some(handle) = self.worker.take() {
                let _ = handle.join();
            }
        }
    }

    // The writer may keep the WAL open indefinitely. Attach vnode listeners to
    // the two files themselves and keep a directory listener for inode changes.
    pub fn observe(path: &Path, changed: impl Fn() + Send + 'static) -> Result<Subscription, String> {
        start(path, changed).map_err(|e| e.to_string())
    }
    fn start(path: &Path, changed: impl Fn() + Send + 'static) -> io::Result<Subscription> {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."))
            .canonicalize()?;
        let db = parent.join(path.file_name().ok_or(ErrorKind::InvalidInput)?);
        let mut wal = db.clone().into_os_string();
        wal.push("-wal");
        let paths = [db, wal.into()];
        let flags = F::NOTE_WRITE | F::NOTE_DELETE | F::NOTE_RENAME | F::NOTE_EXTEND;
        let (cancel, reader) = UnixStream::pair()?;
        let mut queue = Watcher::new()?;
        queue.add_fd(reader.as_raw_fd(), EVFILT_READ, F::empty())?;
        queue.add_filename(&parent, EVFILT_VNODE, flags)?;
        queue.watch()?;
        let mut inodes = [None, None];
        let mut refresh = move |queue: &mut Watcher| -> io::Result<bool> {
            let mut updated = false;
            for (file, previous) in paths.iter().zip(&mut inodes) {
                let current = match file.metadata() {
                    Ok(info) => Some(info.ino()),
                    Err(e) if e.kind() == ErrorKind::NotFound => None,
                    Err(e) => return Err(e),
                };
                if current != *previous {
                    if previous.is_some() {
                        let _ = queue.remove_filename(file, EVFILT_VNODE);
                    }
                    *previous = None;
                    if current.is_some() {
                        match queue.add_filename(file, EVFILT_VNODE, flags) {
                            Err(e) if e.kind() == ErrorKind::NotFound => {}
                            Err(e) => return Err(e),
                            Ok(()) => *previous = current,
                        }
                    }
                    updated = true;
                }
            }
            if updated {
                queue.watch()?;
            }
            Ok(updated)
        };
        refresh(&mut queue)?;
        let worker = std::thread::spawn(move || {
            // Sleep indefinitely while idle. Coalesce a burst of WAL frame writes
            // into one invalidation, without starving a continuously active chat.
            use std::time::{Duration, Instant};
            let mut deadline: Option<Instant> = None;
            loop {
                let timeout = deadline.map(|end| end.saturating_duration_since(Instant::now()));
                let Some(event) = queue.poll_forever(timeout) else {
                    if deadline.take().is_some() {
                        changed();
                        continue;
                    }
                    break;
                };
                match event.ident {
                    Ident::Fd(fd) if fd == reader.as_raw_fd() => return,
                    Ident::Filename(_, name) => match refresh(&mut queue) {
                        Ok(rotated) if rotated || Path::new(&name) != parent => {
                            deadline.get_or_insert_with(|| Instant::now() + Duration::from_millis(100));
                        }
                        Ok(_) => (),
                        Err(_) => break,
                    },
                    _ => (),
                }
                if deadline.is_some_and(|end| Instant::now() >= end) {
                    changed();
                    deadline = None;
                }
            }
            eprintln!("Messages subscription interrupted; restart the server to reconnect.");
            std::process::exit(1);
        });
        Ok(Subscription {
            cancel,
            worker: Some(worker),
        })
    }
}
#[cfg(not(target_os = "macos"))]
mod backend {
    pub struct Subscription;
    pub fn observe(_: &std::path::Path, _: impl Fn() + Send + 'static) -> Result<Subscription, String> {
        Err("Messages subscriptions require macOS.".to_owned())
    }
}

/// Opt-in bridge for the stateless HTTP transport. The CLI gets only a tool
/// path; neither message text nor webhook credentials leave the app this way.
pub struct Executor {
    pub binary: String,
    pub app: String,
}

impl Executor {
    pub fn start(self) -> Result<Subscription, String> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        // Subscribe before recovery. Events during a drain leave one pending
        // wakeup; the app drains all pages from each durable chat cursor.
        let watcher = observe(&default_database_path(), {
            let tx = tx.clone();
            move || {
                let _ = tx.try_send(());
            }
        })?;
        let _ = tx.try_send(());
        std::thread::spawn(move || {
            let tool = format!("tools.{}.onMessagesChanged", self.app);
            for () in rx {
                let result = std::process::Command::new(&self.binary)
                    .arg("call")
                    .arg(&tool)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn();
                use wait_timeout::ChildExt;
                let ok = result.is_ok_and(|mut child| match child.wait_timeout(std::time::Duration::from_secs(180)) {
                    Ok(Some(status)) => status.success(),
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        false
                    }
                });
                if !ok {
                    eprintln!("Executor watch delivery failed; check the local app and CLI configuration.");
                }
            }
        });
        Ok(watcher)
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::time::Duration;
    #[test]
    fn parent_observation_survives_wal_and_database_rotation() {
        let dir = std::env::temp_dir().join(format!("imessage-events-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("chat.db");
        let wal = dir.join("chat.db-wal");
        std::fs::write(&db, "original").unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let watcher = observe(&db, move || {
            let _ = tx.send(());
        })
        .unwrap();
        let expect_change = || rx.recv_timeout(Duration::from_secs(8)).expect("missing filesystem event");
        std::fs::write(dir.join("chat.db-shm"), "lock").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(600)).is_err());
        std::fs::write(&wal, "wal").unwrap();
        expect_change();
        std::fs::remove_file(&wal).unwrap();
        expect_change();
        std::fs::write(&wal, "replacement").unwrap();
        expect_change();
        let replacement = dir.join("new.db");
        std::fs::write(&replacement, "new").unwrap();
        std::fs::rename(replacement, &db).unwrap();
        expect_change();
        std::fs::write(&db, "changed").unwrap();
        expect_change();
        drop(watcher);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
