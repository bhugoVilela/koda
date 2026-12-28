//! Requests from the `koda` CLI, over a Unix socket in the data folder.
//!
//! Each connection carries one line of JSON and gets one back (the protocol is
//! in `koda_plans::app`). Requests go on to the frontend, which owns the
//! plans' state, as a `koda-request` event; it answers with `koda_reply`.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use crate::{APP_WEBVIEW, ensure_app, store};

/// Requests waiting for the frontend's answer, by id.
#[derive(Default)]
pub struct Pending {
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
}

/// Start listening, unless another Koda already is on this data folder.
pub fn listen(app: AppHandle) {
    let path = koda_plans::app::socket_path(&store::data_dir());
    if UnixStream::connect(&path).is_ok() {
        eprintln!("koda: another app is listening on {}", path.display());
        return;
    }
    // Left over from a run that didn't exit cleanly.
    let _ = std::fs::remove_file(&path);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("koda: can't listen on {}: {e}", path.display());
            return;
        }
    };
    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            std::thread::spawn(move || serve(&app, stream));
        }
    });
}

/// The socket goes with the app, so `koda` can tell it's closed.
pub fn stop() {
    let _ = std::fs::remove_file(koda_plans::app::socket_path(&store::data_dir()));
}

fn serve(app: &AppHandle, stream: UnixStream) {
    let mut line = String::new();
    // One request per connection; a megabyte is plenty.
    if BufReader::new((&stream).take(1 << 20))
        .read_line(&mut line)
        .is_err()
    {
        return;
    }
    let answer = match serde_json::from_str::<Value>(&line) {
        Ok(req) => handle(app, req),
        Err(_) => json!({ "ok": false, "error": "Koda couldn't read that request" }),
    };
    let _ = (&stream).write_all(format!("{answer}\n").as_bytes());
}

fn handle(app: &AppHandle, req: Value) -> Value {
    match req["cmd"].as_str() {
        Some("ping") => json!({ "ok": true, "app": app.package_info().name }),
        Some("open") => {
            if let Some(window) = app.get_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            ask_frontend(app, req, Duration::from_secs(15))
        }
        // Start (or resume) a plan's Claude with a message: `koda send` to one that isn't running.
        Some("send") => ask_frontend(app, req, Duration::from_secs(50)),
        // `koda send assistant`: the frontend hands it to the assistant.
        Some("assistant") => ask_frontend(app, req, Duration::from_secs(25)),
        // `koda approval`: the frontend holds what the user allowed.
        Some("approval") => ask_frontend(app, req, Duration::from_secs(15)),
        // `koda pr reply` / `koda pr refresh`: the frontend talks to GitHub.
        Some("pr-reply" | "pr-refresh") => ask_frontend(app, req, Duration::from_secs(50)),
        // `koda app`: the frontend has the list of actions. Opening a plan and its Claude can take a while.
        Some("app") => ask_frontend(app, req, Duration::from_secs(25)),
        // `koda review`: the frontend owns the review rounds.
        Some("review") => ask_frontend(app, req, Duration::from_secs(15)),
        _ => {
            json!({ "ok": false, "error": "Koda doesn't know that request: update the app, or koda" })
        }
    }
}

/// Hand a request to the frontend and wait for its answer.
fn ask_frontend(app: &AppHandle, req: Value, timeout: Duration) -> Value {
    let pending = app.state::<Pending>();
    let id = pending.next.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel();
    pending.waiting.lock().unwrap().insert(id, tx);
    let sent = app.emit_to(
        APP_WEBVIEW,
        "koda-request",
        json!({ "id": id, "request": req }),
    );
    let answer = match sent {
        Ok(()) => rx
            .recv_timeout(timeout)
            .unwrap_or_else(|_| json!({ "ok": false, "error": "Koda didn't answer in time" })),
        Err(e) => json!({ "ok": false, "error": format!("Koda couldn't pass that on: {e}") }),
    };
    pending.waiting.lock().unwrap().remove(&id);
    answer
}

/// The frontend's answer to a request.
#[tauri::command]
pub fn koda_reply(
    webview: Webview,
    pending: State<'_, Pending>,
    id: u64,
    answer: Value,
) -> Result<(), String> {
    ensure_app(&webview)?;
    if let Some(tx) = pending.waiting.lock().unwrap().remove(&id) {
        let _ = tx.send(answer);
    }
    Ok(())
}
