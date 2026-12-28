//! `koda … | head -1`: head leaves while koda still has lines to print.

use std::os::unix::process::ExitStatusExt;
use std::process::{Command, Stdio};

/// Koda ends quietly, as other command-line tools do. A panic here aborts in
/// a release build, and macOS then says Koda quit unexpectedly.
#[test]
fn a_closed_pipe_ends_it_quietly() {
    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let out = Command::new(env!("CARGO_BIN_EXE_koda"))
        .arg("help")
        .stdout(writer)
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stderr), "");
    assert_eq!(out.status.signal(), Some(libc::SIGPIPE));
}
