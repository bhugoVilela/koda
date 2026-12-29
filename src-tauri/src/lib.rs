mod assistant;
mod cli;
mod env;
mod idle;
mod install;
mod menu;
mod panel;
#[cfg(target_os = "macos")]
mod panel_drags;
mod panel_history;
mod plan_watch;
mod proc;
mod pty;
mod repos;
mod sessions;
mod storage;
mod store;
mod terminals;
mod updates;

use std::sync::RwLock;

use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::{LogicalPosition, LogicalSize, Manager, State, Webview, WebviewBuilder, WebviewUrl};

use env::ShellEnv;

/// Label of the webview that runs our own UI. Only it may call app commands.
pub(crate) const APP_WEBVIEW: &str = "app";

pub(crate) fn ensure_app(webview: &Webview) -> Result<(), String> {
    if webview.label() == APP_WEBVIEW {
        Ok(())
    } else {
        Err("not allowed from this webview".into())
    }
}

#[tauri::command]
async fn env_reload(webview: Webview, env: State<'_, ShellEnv>) -> Result<(), String> {
    ensure_app(&webview)?;
    let fresh = env::capture().await;
    *env.0.write().unwrap() = fresh;
    Ok(())
}

/// The clipboard's text, read natively. A page reading it itself makes
/// WebKit ask first, with a "Paste" button.
#[tauri::command]
async fn clipboard_text(webview: Webview) -> Result<String, String> {
    ensure_app(&webview)?;
    let out = tokio::process::Command::new("/usr/bin/pbpaste")
        .output()
        .await
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The files on the clipboard (copied in Finder), as paths; none when it
/// holds something else. A page sees only their names or contents.
#[tauri::command]
async fn clipboard_files(webview: Webview) -> Result<Vec<String>, String> {
    ensure_app(&webview)?;
    let script = r#"ObjC.import("AppKit");
const urls = $.NSPasteboard.generalPasteboard.readObjectsForClassesOptions(
  $([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
const out = [];
if (urls) for (let i = 0; i < urls.count; i++) out.push(urls.objectAtIndex(i).path.js);
out.join("\n")"#;
    let out = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", script])
        .output()
        .await
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect())
}

/// Put text on the clipboard, natively, for copying out of the terminal.
#[tauri::command]
async fn clipboard_write(webview: Webview, text: String) -> Result<(), String> {
    ensure_app(&webview)?;
    use tokio::io::AsyncWriteExt;
    let mut child = tokio::process::Command::new("/usr/bin/pbcopy")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
    }
    child.wait().await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Let the user pick a folder (Finder's own dialog). None when cancelled.
#[tauri::command]
async fn choose_folder(webview: Webview, prompt: String) -> Result<Option<String>, String> {
    ensure_app(&webview)?;
    let script = format!(
        "POSIX path of (choose folder with prompt {})",
        serde_json::to_string(&prompt).map_err(|e| e.to_string())?
    );
    let out = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .await
        .map_err(|e| e.to_string())?;
    let path = String::from_utf8_lossy(&out.stdout)
        .trim()
        .trim_end_matches('/')
        .to_string();
    Ok((out.status.success() && !path.is_empty()).then_some(path))
}

/// The GitHub token `gh` would use: GH_TOKEN / GITHUB_TOKEN from the login
/// shell, otherwise whatever `gh auth token` prints.
#[tauri::command]
async fn github_token(webview: Webview, env: State<'_, ShellEnv>) -> Result<String, String> {
    ensure_app(&webview)?;
    let vars = env.get();
    for key in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Some(token) = vars.get(key).filter(|t| !t.is_empty()) {
            return Ok(token.clone());
        }
    }
    let gh = env::which("gh", &vars).ok_or("gh was not found on the login shell's PATH")?;
    let out = tokio::process::Command::new(gh)
        .args(["auth", "token"])
        .env_clear()
        .envs(&vars)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if token.is_empty() {
        Err("No GitHub token. Run `gh auth login` in a terminal.".into())
    } else {
        Ok(token)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shell_env = tauri::async_runtime::block_on(env::capture());

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .manage(ShellEnv(RwLock::new(shell_env)))
        .manage(proc::Running::default())
        .manage(assistant::Assistant::default())
        .manage(panel::Panels::default())
        .manage(pty::Ptys::default())
        .manage(pty::FirstRuns::default())
        .manage(cli::Pending::default())
        .manage(updates::Updates::default())
        .manage(storage::Storage::default())
        .manage(plan_watch::Plans::default())
        .menu(menu::build)
        .on_menu_event(|app, event| menu::handle(app, event.id().as_ref()))
        .setup(|app| {
            let builder = tauri::window::WindowBuilder::new(app, "main")
                .title(app.package_info().name.clone())
                .inner_size(1440.0, 900.0)
                .min_inner_size(960.0, 600.0);
            // The app draws its own title bar: the header sits beside the
            // window buttons and is the drag area (data-tauri-drag-region).
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true);
            let window = builder.build()?;
            let size = window
                .inner_size()?
                .to_logical::<f64>(window.scale_factor()?);
            window.add_child(
                WebviewBuilder::new(APP_WEBVIEW, WebviewUrl::App("index.html".into()))
                    .auto_resize()
                    // Keep polling GitHub and notifying while the window is
                    // hidden or in the background; WebKit pauses timers otherwise.
                    .background_throttling(BackgroundThrottlingPolicy::Disabled),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(size.width, size.height),
            )?;
            cli::listen(app.handle().clone());
            storage::resume_freeing(app.handle());
            if let Ok(places) = install::Places::for_this_app(&app.state::<ShellEnv>()) {
                install::refresh_skill(&places);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            env_reload,
            github_token,
            clipboard_text,
            clipboard_write,
            clipboard_files,
            choose_folder,
            proc::proc_run,
            proc::proc_spawn,
            proc::proc_kill,
            assistant::assistant_start,
            assistant::assistant_write,
            assistant::assistant_stop,
            assistant::assistant_transcript,
            assistant::assistant_files,
            assistant::assistant_file_bytes,
            store::store_dir,
            store::claude_trusts_store,
            store::store_read,
            store::store_write,
            store::store_append,
            store::store_exists,
            store::store_list,
            store::store_migrate_plan,
            store::store_change_graph,
            store::store_swap,
            store::store_record_github,
            plan_watch::plans_watch,
            plan_watch::plan_read,
            repos::find_clone,
            repos::make_code_folder,
            repos::path_exists,
            repos::code_folders,
            repos::collect_rules,
            repos::worktree_dirs,
            repos::worktree_delete,
            panel::panel_show,
            panel::panel_navigate,
            panel::panel_bounds,
            panel::panel_hide,
            panel::panel_close,
            panel::panel_reload,
            panel::panel_go,
            panel::panel_url,
            panel::panel_signed_in,
            terminals::terminal_open_claude,
            terminals::terminal_start_claude,
            pty::pty_story_claude,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_running,
            idle::pty_stop_idle,
            pty::pty_shell,
            pty::pty_shell_cwd,
            pty::pty_shell_label,
            pty::pty_shells,
            sessions::claude_context,
            storage::storage_overview,
            storage::storage_measure,
            storage::storage_check,
            storage::storage_remove,
            menu::menu_set,
            cli::koda_reply,
            install::koda_install_status,
            install::koda_install,
            install::koda_uninstall,
            updates::koda_build_info,
            updates::koda_update_state,
            updates::koda_update_build,
            updates::koda_update_cancel,
            updates::koda_update_install,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Claude Code and the shell in the app's terminals end with the app; Claude's sessions can be resumed.
            if let tauri::RunEvent::Exit = event {
                app.state::<pty::Ptys>().kill_all();
                cli::stop();
            }
        });
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    /// The commands in `generate_handler!`, without their module paths.
    fn handled() -> BTreeSet<String> {
        let src = include_str!("lib.rs");
        // Split so this test's own source doesn't match.
        let start = src.find(concat!("generate_handler", "![")).unwrap();
        let rest = &src[start..];
        let list = &rest[rest.find('[').unwrap() + 1..rest.find(']').unwrap()];
        list.split(',')
            .map(|c| c.trim().rsplit("::").next().unwrap().to_string())
            .filter(|c| !c.is_empty())
            .collect()
    }

    /// A command missing from build.rs's COMMANDS or from the app's
    /// capability is refused at runtime ("not allowed by ACL"), and nothing
    /// else catches it: keep all three lists the same.
    #[test]
    fn every_command_is_allowed() {
        let handled = handled();
        assert!(handled.contains("store_read"), "couldn't parse the handler");

        let build = include_str!("../build.rs");
        let list = &build[build.find("COMMANDS").unwrap()..];
        let list = &list[list.find('=').unwrap()..];
        let list = &list[list.find('[').unwrap() + 1..list.find("];").unwrap()];
        let commands: BTreeSet<String> = list
            .split(',')
            .map(|c| c.trim().trim_matches('"').to_string())
            .filter(|c| !c.is_empty())
            .collect();
        assert_eq!(
            handled, commands,
            "build.rs's COMMANDS != generate_handler!"
        );

        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let allowed: BTreeSet<String> = capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.as_str()?.strip_prefix("allow-"))
            .map(|c| c.replace('-', "_"))
            .collect();
        assert_eq!(
            handled, allowed,
            "capabilities/default.json != generate_handler!"
        );
    }
}
