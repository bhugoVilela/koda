//! Asking the running Koda app to do something: `koda open`, and later
//! starting task Claudes. The app listens on a Unix socket in its data folder
//! (only you can connect: it's created 0600 in your home), or in your caches
//! folder when that path is too long for a socket. A request is one
//! line of JSON, `{ "cmd": "open", "plan": "<id>", "node": "<id>" }`; the answer is one line,
//! `{ "ok": true }` or `{ "ok": false, "error": "…" }`.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

/// A Unix socket's address holds 104 bytes on macOS, its closing NUL included.
const MAX_SOCKET_PATH: usize = 103;

/// The app's socket. A Koda Dev in a task's worktree has its data folder deep
/// enough that `koda.sock` wouldn't fit there.
pub fn socket_path(data_dir: &Path) -> PathBuf {
    // Both sides must agree on it, however the folder is spelled.
    let dir = data_dir
        .canonicalize()
        .unwrap_or_else(|_| data_dir.to_path_buf());
    let path = dir.join("koda.sock");
    if path.as_os_str().len() <= MAX_SOCKET_PATH {
        return path;
    }
    // FNV-1a: std's hasher may change between Rust versions.
    let hash = dir
        .as_os_str()
        .as_encoded_bytes()
        .iter()
        .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
            (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
        });
    // scripts/app-dev.mjs clears the ones left here by a Koda Dev that was killed.
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("koda-sockets")
        .join(format!("{hash:016x}.sock"))
}

#[derive(Debug, PartialEq)]
pub enum AppError {
    /// Nothing is listening: the app is closed (or it's the other build).
    NotRunning,
    /// The app answered with an error, or the exchange failed.
    Failed(String),
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AppError::NotRunning => write!(f, "Koda isn't running. Open it and try again."),
            AppError::Failed(e) => write!(f, "{e}"),
        }
    }
}

/// Send one request and wait for its answer, up to `timeout`.
pub fn request(data_dir: &Path, req: &Value, timeout: Duration) -> Result<Value, AppError> {
    let mut stream =
        UnixStream::connect(socket_path(data_dir)).map_err(|_| AppError::NotRunning)?;
    let failed = |e: std::io::Error| AppError::Failed(format!("couldn't talk to Koda: {e}"));
    stream.set_read_timeout(Some(timeout)).map_err(failed)?;
    let mut line = req.to_string();
    line.push('\n');
    stream.write_all(line.as_bytes()).map_err(failed)?;
    let mut answer = String::new();
    BufReader::new(&stream)
        .read_line(&mut answer)
        .map_err(failed)?;
    let v: Value = serde_json::from_str(&answer).map_err(|_| {
        AppError::Failed("Koda's answer didn't read; is koda the same version as the app?".into())
    })?;
    if v["ok"] == true {
        Ok(v)
    } else {
        Err(AppError::Failed(
            v["error"]
                .as_str()
                .unwrap_or("Koda refused, without saying why")
                .to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn asks_and_reads_the_answer() {
        let dir = std::env::temp_dir().join(format!("koda-app-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = std::fs::remove_file(socket_path(&dir));
        assert_eq!(
            request(
                &dir,
                &serde_json::json!({"cmd":"ping"}),
                Duration::from_secs(1)
            ),
            Err(AppError::NotRunning)
        );
        let listener = UnixListener::bind(socket_path(&dir)).unwrap();
        let server = std::thread::spawn(move || {
            for answer in [
                r#"{"ok":true,"app":"Koda"}"#,
                r#"{"ok":false,"error":"No such plan"}"#,
            ] {
                let (s, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(&s).read_line(&mut line).unwrap();
                assert!(line.ends_with('\n'));
                (&s).write_all(format!("{answer}\n").as_bytes()).unwrap();
            }
        });
        let ok = request(
            &dir,
            &serde_json::json!({"cmd":"ping"}),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(ok["app"], "Koda");
        let err = request(
            &dir,
            &serde_json::json!({"cmd":"open"}),
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert_eq!(err, AppError::Failed("No such plan".into()));
        server.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_long_folder_has_its_socket_elsewhere() {
        let short = Path::new("/nowhere/data");
        assert_eq!(socket_path(short), short.join("koda.sock"));
        let long = |c: &str| PathBuf::from(format!("/nowhere/{}", c.repeat(100)));
        let path = socket_path(&long("a"));
        assert!(path.as_os_str().len() <= MAX_SOCKET_PATH, "{path:?}");
        assert_eq!(path, socket_path(&long("a")));
        assert_ne!(path, socket_path(&long("b")));
    }
}
