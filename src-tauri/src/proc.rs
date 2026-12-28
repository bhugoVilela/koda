//! Running the three CLIs the app drives: `gh`, `git` and `claude`.
//!
//! `proc_run` waits for the process and returns its output. `proc_spawn`
//! streams stdout line by line as `proc-line` events and ends with a
//! `proc-exit` event; `proc_kill` cancels it.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State, Webview};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::ensure_app;
use crate::env::{ShellEnv, expand_tilde, which};

const ALLOWED: &[&str] = &["gh", "git", "claude"];
const EVENT_TARGET: &str = "app";

#[derive(Default)]
pub struct Running(pub Mutex<HashMap<String, oneshot::Sender<()>>>);

#[derive(Serialize)]
pub struct RunOutput {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

#[derive(Serialize, Clone)]
struct LineEvent<'a> {
    id: &'a str,
    stream: &'a str,
    line: String,
}

#[derive(Serialize, Clone)]
struct ExitEvent {
    id: String,
    code: Option<i32>,
    killed: bool,
    stderr: String,
}

fn command(
    env: &ShellEnv,
    program: &str,
    args: &[String],
    cwd: Option<&str>,
) -> Result<Command, String> {
    if !ALLOWED.contains(&program) {
        return Err(format!("{program} is not a program the app may run"));
    }
    let env = env.get();
    let resolved = which(program, &env)
        .ok_or_else(|| format!("{program} was not found on the login shell's PATH"))?;
    let mut cmd = Command::new(resolved);
    cmd.args(args).env_clear().envs(&env).kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(expand_tilde(dir));
    }
    Ok(cmd)
}

#[tauri::command]
pub async fn proc_run(
    webview: Webview,
    env: State<'_, ShellEnv>,
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    stdin: Option<String>,
) -> Result<RunOutput, String> {
    ensure_app(&webview)?;
    let mut cmd = command(&env, &program, &args, cwd.as_deref())?;
    cmd.stdin(if stdin.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("{program}: {e}"))?;
    if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
        pipe.write_all(input.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().await.map_err(|e| e.to_string())?;
    Ok(RunOutput {
        code: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

// Tauri injects the app, webview and state; the rest are the call's arguments.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn proc_spawn(
    app: AppHandle,
    webview: Webview,
    env: State<'_, ShellEnv>,
    running: State<'_, Running>,
    id: String,
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let mut cmd = command(&env, &program, &args, cwd.as_deref())?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("{program}: {e}"))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");

    let (cancel_tx, cancel_rx) = oneshot::channel();
    running.0.lock().unwrap().insert(id.clone(), cancel_tx);

    tauri::async_runtime::spawn(async move {
        let reader_app = app.clone();
        let reader_id = id.clone();
        let reader = tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = reader_app.emit_to(
                    EVENT_TARGET,
                    "proc-line",
                    LineEvent {
                        id: &reader_id,
                        stream: "stdout",
                        line,
                    },
                );
            }
        });
        let err_reader = tauri::async_runtime::spawn(async move {
            let mut buf = String::new();
            let _ = stderr.read_to_string(&mut buf).await;
            buf
        });

        let (code, killed) = tokio::select! {
            status = child.wait() => (status.ok().and_then(|s| s.code()), false),
            _ = cancel_rx => {
                let _ = child.kill().await;
                (None, true)
            }
        };
        let _ = reader.await;
        let stderr = err_reader.await.unwrap_or_default();
        if let Some(running) = app.try_state::<Running>() {
            running.0.lock().unwrap().remove(&id);
        }
        let _ = app.emit_to(
            EVENT_TARGET,
            "proc-exit",
            ExitEvent {
                id,
                code,
                killed,
                stderr,
            },
        );
    });
    Ok(())
}

#[tauri::command]
pub fn proc_kill(
    webview: Webview,
    running: State<'_, Running>,
    id: String,
) -> Result<bool, String> {
    ensure_app(&webview)?;
    Ok(match running.0.lock().unwrap().remove(&id) {
        Some(tx) => tx.send(()).is_ok(),
        None => false,
    })
}

use tauri::Manager;
