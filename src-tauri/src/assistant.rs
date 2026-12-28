//! The assistant's Claude: one headless `claude` process, kept as a pipe of
//! lines. Rust knows nothing of what the lines say: the frontend gives the
//! arguments, writes lines to its stdin, and gets its stdout lines back as
//! `assistant-line` events and its end as an `assistant-exit` event. The
//! protocol lives in `src/assistant/`, so a Claude Code change is fixed there.
//!
//! It runs in `<data>/assistant/`, outside any plan: Claude Code files its
//! session under that folder and keeps its "always allow" rules in the
//! folder's `.claude/settings.local.json`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

use crate::ensure_app;
use crate::env::{ShellEnv, which};
use crate::store::data_dir;

const EVENT_TARGET: &str = "app";
/// How much of the end of its stderr an exit reports.
const STDERR_TAIL: usize = 8 * 1024;

/// The running process, if any. Each start is a run with the frontend's id,
/// which its events carry, so a stopped run's last events can be told apart.
#[derive(Default)]
pub struct Assistant(Mutex<Option<Proc>>);

pub struct Proc {
    run: String,
    stdin: mpsc::UnboundedSender<String>,
    stop: Option<oneshot::Sender<()>>,
}

#[derive(Serialize, Clone)]
struct LineEvent<'a> {
    run: &'a str,
    line: String,
}

#[derive(Serialize, Clone)]
struct ExitEvent {
    run: String,
    code: Option<i32>,
    killed: bool,
    stderr: String,
}

/// The assistant's folder, made if missing.
fn folder() -> Result<PathBuf, String> {
    let dir = data_dir().join("assistant");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Its environment: the login shell's, with this app's data folder and its
/// `koda` first on the PATH, like a plan's Claude, but in no plan.
/// `KODA_ASSISTANT` tells `koda` who's running it, so a planner's message
/// says it's from the assistant.
fn assistant_env(
    vars: &HashMap<String, String>,
    data: &Path,
    bin: &Path,
) -> HashMap<String, String> {
    let mut env = vars.clone();
    env.remove("KODA_PLAN");
    env.insert("KODA_ASSISTANT".into(), "1".into());
    env.insert("KODA_DATA_DIR".into(), data.to_string_lossy().into_owned());
    let path = vars.get("PATH").cloned().unwrap_or_default();
    env.insert("PATH".into(), format!("{}:{path}", bin.to_string_lossy()));
    env
}

/// The end of `bytes`, at most `max` long, cut at a character boundary.
fn tail(bytes: &[u8], max: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    if text.len() <= max {
        return text.into_owned();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

/// Start `claude` with `args` as run `run`, stopping the one running.
#[tauri::command]
pub async fn assistant_start(
    app: AppHandle,
    webview: Webview,
    env: State<'_, ShellEnv>,
    assistant: State<'_, Assistant>,
    run: String,
    args: Vec<String>,
) -> Result<(), String> {
    ensure_app(&webview)?;
    stop(&assistant);
    let vars = env.get();
    let claude = which("claude", &vars).ok_or("claude was not found on the login shell's PATH")?;
    let bin = crate::terminals::koda_bin_dir()?;
    let mut cmd = Command::new(claude);
    cmd.args(&args)
        .env_clear()
        .envs(assistant_env(&vars, &data_dir(), &bin))
        .current_dir(folder()?);
    let line_app = app.clone();
    let proc = spawn_pipe(
        cmd,
        run,
        move |run, line| {
            let _ = line_app.emit_to(EVENT_TARGET, "assistant-line", LineEvent { run, line });
        },
        move |exit| {
            if let Some(assistant) = app.try_state::<Assistant>() {
                let mut proc = assistant.0.lock().unwrap();
                if proc.as_ref().is_some_and(|p| p.run == exit.run) {
                    *proc = None;
                }
            }
            let _ = app.emit_to(EVENT_TARGET, "assistant-exit", exit);
        },
    )
    .map_err(|e| format!("claude: {e}"))?;
    *assistant.0.lock().unwrap() = Some(proc);
    Ok(())
}

/// Spawn `cmd` as run `run`, piped: each stdout line goes to `on_line`, and its
/// end, after the last line, to `on_exit`. The returned `Proc` writes to its
/// stdin and stops it.
fn spawn_pipe(
    mut cmd: Command,
    run: String,
    on_line: impl Fn(&str, String) + Send + 'static,
    on_exit: impl FnOnce(ExitEvent) + Send + 'static,
) -> std::io::Result<Proc> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn()?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");

    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();
    let (stop_tx, stop_rx) = oneshot::channel();

    tauri::async_runtime::spawn(async move {
        while let Some(line) = line_rx.recv().await {
            let written = async {
                stdin.write_all(line.as_bytes()).await?;
                stdin.write_all(b"\n").await?;
                stdin.flush().await
            };
            if written.await.is_err() {
                break;
            }
        }
    });

    let proc_run = run.clone();
    tauri::async_runtime::spawn(async move {
        let reader_run = run.clone();
        let reader = tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                on_line(&reader_run, line);
            }
        });
        let err_reader = tauri::async_runtime::spawn(async move {
            let mut kept: Vec<u8> = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                kept.extend_from_slice(&buf[..n]);
                if kept.len() > 2 * STDERR_TAIL {
                    kept.drain(..kept.len() - STDERR_TAIL);
                }
            }
            tail(&kept, STDERR_TAIL)
        });

        let (code, killed) = tokio::select! {
            status = child.wait() => (status.ok().and_then(|s| s.code()), false),
            _ = stop_rx => {
                let _ = child.kill().await;
                (None, true)
            }
        };
        let _ = reader.await;
        let stderr = err_reader.await.unwrap_or_default();
        on_exit(ExitEvent {
            run,
            code,
            killed,
            stderr,
        });
    });
    Ok(Proc {
        run: proc_run,
        stdin: line_tx,
        stop: Some(stop_tx),
    })
}

/// Write a line to run `run`'s stdin.
#[tauri::command]
pub fn assistant_write(
    webview: Webview,
    assistant: State<'_, Assistant>,
    run: String,
    line: String,
) -> Result<(), String> {
    ensure_app(&webview)?;
    match assistant.0.lock().unwrap().as_ref() {
        Some(p) if p.run == run => p
            .stdin
            .send(line)
            .map_err(|_| "The assistant's Claude has stopped".to_string()),
        _ => Err("The assistant's Claude isn't running".into()),
    }
}

fn stop(assistant: &Assistant) -> bool {
    match assistant.0.lock().unwrap().take() {
        Some(mut p) => p.stop.take().is_some_and(|tx| tx.send(()).is_ok()),
        None => false,
    }
}

/// Stop the running process, if any. Its exit event still follows.
#[tauri::command]
pub fn assistant_stop(webview: Webview, assistant: State<'_, Assistant>) -> Result<bool, String> {
    ensure_app(&webview)?;
    Ok(stop(&assistant))
}

/// The transcript Claude Code keeps of a session, as text, if it has one: what
/// the conversation said before a restart, and whether it can be resumed.
#[tauri::command]
pub fn assistant_transcript(
    webview: Webview,
    env: State<'_, ShellEnv>,
    session: String,
) -> Result<Option<String>, String> {
    ensure_app(&webview)?;
    if !crate::terminals::valid_session(&session) {
        return Err(format!("not a session id: {session}"));
    }
    match crate::sessions::transcript(&env.get(), &session) {
        Some(file) => std::fs::read_to_string(file)
            .map(Some)
            .map_err(|e| e.to_string()),
        None => Ok(None),
    }
}

/// A file or folder the user attaches in the bar.
#[derive(Serialize, Debug, PartialEq)]
pub struct FileInfo {
    path: String,
    dir: bool,
    size: u64,
}

/// The largest image file the bar reads to send to Claude (the bar fits it
/// down before sending; Claude Code fits it again to the API).
const MAX_IMAGE_FILE: u64 = 50 * 1024 * 1024;

fn file_infos(paths: &[String]) -> Vec<FileInfo> {
    paths
        .iter()
        .filter(|p| Path::new(p).is_absolute())
        .filter_map(|p| {
            let meta = std::fs::metadata(p).ok()?;
            Some(FileInfo {
                path: p.clone(),
                dir: meta.is_dir(),
                size: meta.len(),
            })
        })
        .collect()
}

/// Files dropped or pasted into the bar: each that exists, whether it's a
/// folder, and its size. Missing ones are left out.
#[tauri::command]
pub fn assistant_files(webview: Webview, paths: Vec<String>) -> Result<Vec<FileInfo>, String> {
    ensure_app(&webview)?;
    Ok(file_infos(&paths))
}

/// An image file's bytes, to send it to Claude as an image.
#[tauri::command]
pub async fn assistant_file_bytes(
    webview: Webview,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    ensure_app(&webview)?;
    let file = Path::new(&path);
    if !file.is_absolute() {
        return Err(format!("not an absolute path: {path}"));
    }
    let meta = tokio::fs::metadata(file).await.map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > MAX_IMAGE_FILE {
        return Err(format!("not a file of at most 50 MB: {path}"));
    }
    let bytes = tokio::fs::read(file).await.map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_files_and_folders() {
        let dir = std::env::temp_dir().join(format!("koda-attach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.txt");
        std::fs::write(&file, "hello").unwrap();
        let paths = [
            file.to_string_lossy().into_owned(),
            dir.to_string_lossy().into_owned(),
            dir.join("missing").to_string_lossy().into_owned(),
            "relative.txt".to_string(),
        ];
        let infos = file_infos(&paths);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(
            infos,
            vec![
                FileInfo {
                    path: paths[0].clone(),
                    dir: false,
                    size: 5
                },
                FileInfo {
                    path: paths[1].clone(),
                    dir: true,
                    size: infos[1].size
                },
            ]
        );
    }

    #[test]
    fn runs_in_no_plan_with_this_apps_koda() {
        let vars = HashMap::from([
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("KODA_PLAN".to_string(), "someplan".to_string()),
            ("HOME".to_string(), "/Users/me".to_string()),
        ]);
        let env = assistant_env(&vars, Path::new("/data"), Path::new("/data/bin"));
        assert_eq!(env["PATH"], "/data/bin:/usr/bin:/bin");
        assert_eq!(env["KODA_DATA_DIR"], "/data");
        assert_eq!(env["HOME"], "/Users/me");
        assert_eq!(env["KODA_ASSISTANT"], "1");
        assert!(!env.contains_key("KODA_PLAN"));
    }

    /// `cat` echoes its stdin: lines written come back as lines, in order,
    /// and a stop ends it as killed, after its last line.
    #[test]
    fn pipes_lines_both_ways() {
        use std::sync::mpsc::channel;
        use std::time::Duration;
        let (tx, rx) = channel::<String>();
        let line_tx = tx.clone();
        let proc = tauri::async_runtime::block_on(async move {
            spawn_pipe(
                Command::new("cat"),
                "r1".into(),
                move |run, line| line_tx.send(format!("{run}: {line}")).unwrap(),
                move |exit| {
                    tx.send(format!("exit {} killed={}", exit.run, exit.killed))
                        .unwrap()
                },
            )
            .unwrap()
        });
        proc.stdin.send(r#"{"type":"user"}"#.into()).unwrap();
        proc.stdin.send("second".into()).unwrap();
        let next = || rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(next(), r#"r1: {"type":"user"}"#);
        assert_eq!(next(), "r1: second");
        let assistant = Assistant(Mutex::new(Some(proc)));
        assert!(stop(&assistant));
        assert_eq!(next(), "exit r1 killed=true");
        assert!(!stop(&assistant), "nothing left to stop");
    }

    #[test]
    fn reports_how_it_ended() {
        use std::sync::mpsc::channel;
        use std::time::Duration;
        let (tx, rx) = channel::<(Option<i32>, bool, String)>();
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo out; echo oops >&2; exit 3"]);
        let _proc = tauri::async_runtime::block_on(async move {
            spawn_pipe(
                cmd,
                "r2".into(),
                |_, _| {},
                move |exit| tx.send((exit.code, exit.killed, exit.stderr)).unwrap(),
            )
            .unwrap()
        });
        let (code, killed, stderr) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((code, killed, stderr.as_str()), (Some(3), false, "oops\n"));
    }

    #[test]
    fn keeps_the_end_of_stderr() {
        assert_eq!(tail(b"short", 10), "short");
        assert_eq!(tail(b"0123456789abc", 4), "9abc");
        // Never cut a character in two.
        assert_eq!(tail("aé".as_bytes(), 2), "é");
    }
}
