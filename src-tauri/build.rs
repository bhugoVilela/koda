const COMMANDS: &[&str] = &[
    "env_reload",
    "github_token",
    "clipboard_text",
    "clipboard_write",
    "clipboard_files",
    "choose_folder",
    "proc_run",
    "proc_spawn",
    "proc_kill",
    "assistant_start",
    "assistant_write",
    "assistant_stop",
    "assistant_transcript",
    "assistant_files",
    "assistant_file_bytes",
    "store_dir",
    "claude_trusts_store",
    "store_read",
    "store_write",
    "store_append",
    "store_exists",
    "store_list",
    "store_migrate_plan",
    "store_change_graph",
    "store_swap",
    "store_record_github",
    "plans_watch",
    "plan_read",
    "find_clone",
    "make_code_folder",
    "path_exists",
    "code_folders",
    "collect_rules",
    "worktree_dirs",
    "worktree_delete",
    "panel_show",
    "panel_navigate",
    "panel_bounds",
    "panel_hide",
    "panel_close",
    "panel_reload",
    "panel_go",
    "panel_url",
    "panel_signed_in",
    "terminal_open_claude",
    "terminal_start_claude",
    "pty_story_claude",
    "pty_write",
    "pty_resize",
    "pty_kill",
    "pty_running",
    "pty_stop_idle",
    "pty_shell",
    "pty_shell_cwd",
    "pty_shell_label",
    "pty_shells",
    "menu_set",
    "koda_reply",
    "koda_install_status",
    "koda_install",
    "koda_uninstall",
    "koda_build_info",
    "koda_update_state",
    "koda_update_build",
    "koda_update_cancel",
    "koda_update_install",
    "claude_context",
    "storage_overview",
    "storage_measure",
    "storage_check",
    "storage_remove",
];

/// Which commit this is built from, for Settings › Updates: Koda updates by
/// building the clone's master again. Read with `option_env!` in updates.rs;
/// left unset when it isn't built in a git clone.
fn build_info() {
    use std::path::Path;
    use std::process::Command;
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let git = |args: &[&str]| {
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(args)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    let Some(commit) = git(&["rev-parse", "HEAD"]) else {
        return;
    };
    let set = |k: &str, v: &str| println!("cargo:rustc-env={k}={v}");
    set("KODA_COMMIT", &commit);
    if let Some(log) = git(&["log", "-1", "--format=%ct %s"]) {
        let (time, subject) = log.split_once(' ').unwrap_or((&log, ""));
        set("KODA_COMMIT_TIME", time);
        set("KODA_COMMIT_SUBJECT", subject);
    }
    // Unset on a detached HEAD, as in an update build's shallow clone.
    if let Some(branch) = git(&["symbolic-ref", "--short", "-q", "HEAD"]) {
        set("KODA_BRANCH", &branch);
    }
    let clean =
        git(&["status", "--porcelain", "--untracked-files=no"]).is_some_and(|s| s.is_empty());
    set("KODA_CLEAN", if clean { "1" } else { "0" });
    // The clone itself, also from a worktree of it. Koda's own update builds
    // run in a throwaway copy, and say which clone it came from.
    println!("cargo:rerun-if-env-changed=KODA_BUILD_CLONE");
    let given = std::env::var("KODA_BUILD_CLONE")
        .ok()
        .filter(|c| !c.is_empty());
    if let Some(clone) = &given {
        set("KODA_CLONE", clone);
    }
    if let Some(common) = git(&["rev-parse", "--path-format=absolute", "--git-common-dir"]) {
        let common = Path::new(&common);
        let clone = if common.ends_with(".git") {
            common.parent().unwrap_or(common)
        } else {
            common
        };
        if given.is_none() {
            set("KODA_CLONE", &clone.to_string_lossy());
        }
        println!(
            "cargo:rerun-if-changed={}",
            common.join("packed-refs").display()
        );
        println!(
            "cargo:rerun-if-changed={}",
            common.join("refs/heads").display()
        );
    }
    // A worktree of the clone, whose Koda Dev is its own (scripts/app-dev.mjs).
    if let (Some(dir), Some(common), Some(top)) = (
        git(&["rev-parse", "--path-format=absolute", "--git-dir"]),
        git(&["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        git(&["rev-parse", "--show-toplevel"]),
    ) && dir != common
    {
        set("KODA_WORKTREE", &top);
    }
    // A commit or checkout moves HEAD or the index; edits change the sources.
    if let Some(dir) = git(&["rev-parse", "--path-format=absolute", "--git-dir"]) {
        println!("cargo:rerun-if-changed={dir}/HEAD");
        println!("cargo:rerun-if-changed={dir}/index");
    }
    for dir in ["src", "koda-plans/src", "../src", "../plan-files"] {
        println!("cargo:rerun-if-changed={dir}");
    }
}

fn main() {
    build_info();
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
