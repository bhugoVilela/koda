//! Files under the app's data folder: `~/.koda` for the installed app (or
//! `~/.review-assistant-app`, for installs from before the name Koda),
//! `~/.koda-dev` for a dev build, or `.koda-dev` in its worktree
//! (scripts/app-dev.mjs).
//!
//! Paths from the frontend are relative to that folder and may not leave it.
//! Writes go to a temp file that is then renamed, so a crash never leaves a
//! half-written state file.

use std::io::Write;
use std::path::{Component, Path, PathBuf};

use tauri::Webview;

use crate::ensure_app;

pub use koda_plans::data_dir;

pub(crate) fn resolve(rel: &str) -> Result<PathBuf, String> {
    let rel_path = Path::new(rel);
    let safe = rel_path
        .components()
        .all(|c| matches!(c, Component::Normal(_)));
    if rel.is_empty() || !safe {
        return Err(format!("invalid store path: {rel}"));
    }
    Ok(data_dir().join(rel_path))
}

#[tauri::command]
pub fn store_dir(webview: Webview) -> Result<String, String> {
    ensure_app(&webview)?;
    Ok(data_dir().to_string_lossy().into_owned())
}

/// Whether Claude Code trusts the data folder (or a folder above it). Until it
/// does, every new conversation asks about each folder Koda adds that it
/// hasn't seen: the repos' knowledge, review worktrees, other plans.
#[tauri::command]
pub fn claude_trusts_store(webview: Webview) -> Result<bool, String> {
    ensure_app(&webview)?;
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(crate::env::home)
        .join(".claude.json");
    let text = std::fs::read_to_string(&config).unwrap_or_default();
    Ok(trusted(&text, &data_dir()))
}

/// Whether `~/.claude.json` (its text) marks `dir`, or a folder above it, as trusted.
fn trusted(claude_json: &str, dir: &Path) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(claude_json) else {
        return false;
    };
    dir.ancestors()
        .any(|a| v["projects"][a.to_string_lossy().as_ref()]["hasTrustDialogAccepted"] == true)
}

/// Bring a plan made by an older version to this one's layout (subtask
/// folders), as the CLI does when it opens one. Safe to call again: it then
/// changes nothing. Returns whether it changed anything.
#[tauri::command]
pub fn store_migrate_plan(webview: Webview, id: String) -> Result<bool, String> {
    ensure_app(&webview)?;
    let Some(plan) = plan(id)? else {
        return Ok(false);
    };
    koda_plans::subtasks::migrate(&plan)
}

/// A plan's folder by id, if it's there.
fn plan(id: String) -> Result<Option<koda_plans::plan::Plan>, String> {
    if !koda_plans::plan::valid_id(&id) {
        return Err(format!("\"{id}\" isn't a plan id"));
    }
    let plan = koda_plans::plan::Plan {
        dir: data_dir().join("stories").join(&id),
        id,
    };
    Ok(plan.dir.is_dir().then_some(plan))
}

fn existing_plan(id: String) -> Result<koda_plans::plan::Plan, String> {
    plan(id.clone())?.ok_or_else(|| format!("There's no plan \"{id}\""))
}

/// Replace a plan's graph.json with a change the user made in the app, and
/// record in the journal what changed, as the user's. False, changing nothing,
/// when graph.json no longer says `was`: the change was made from an old one.
#[tauri::command(async)]
pub fn store_change_graph(
    webview: Webview,
    id: String,
    was: Option<String>,
    text: String,
) -> Result<bool, String> {
    ensure_app(&webview)?;
    existing_plan(id)?.swap_graph_as(
        &koda_plans::journal::By::user_in_app(),
        was.as_deref(),
        &text,
    )
}

/// Replace one of a plan's files if it still says `was` (null: it isn't
/// there). False, changing nothing, when something else changed it meanwhile.
#[tauri::command(async)]
pub fn store_swap(
    webview: Webview,
    id: String,
    file: String,
    was: Option<String>,
    text: String,
) -> Result<bool, String> {
    ensure_app(&webview)?;
    resolve(&file)?;
    existing_plan(id)?.swap(&file, was.as_deref(), &text)
}

/// What GitHub polling found for a plan's PRs: the journal records what
/// changed since it last looked, once. Returns how many events it recorded.
#[tauri::command]
pub fn store_record_github(
    webview: Webview,
    id: String,
    prs: Vec<koda_plans::journal::PrSeen>,
) -> Result<usize, String> {
    ensure_app(&webview)?;
    match plan(id)? {
        Some(p) => koda_plans::journal::record_github(&p, &prs),
        None => Ok(0),
    }
}

#[tauri::command]
pub fn store_read(webview: Webview, path: String) -> Result<Option<String>, String> {
    ensure_app(&webview)?;
    match std::fs::read_to_string(resolve(&path)?) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn store_write(webview: Webview, path: String, contents: String) -> Result<(), String> {
    ensure_app(&webview)?;
    let target = resolve(&path)?;
    let dir = target.parent().ok_or("no parent folder")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = target.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &target).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn store_append(webview: Webview, path: String, line: String) -> Result<(), String> {
    ensure_app(&webview)?;
    append(&path, &line)
}

pub(crate) fn append(path: &str, line: &str) -> Result<(), String> {
    let target = resolve(path)?;
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(target)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{}", line.trim_end_matches('\n')).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn store_exists(webview: Webview, path: String) -> Result<bool, String> {
    ensure_app(&webview)?;
    Ok(resolve(&path)?.exists())
}

/// The folders directly in a folder of the store, by name; none when it doesn't exist.
#[tauri::command]
pub fn store_list(webview: Webview, path: String) -> Result<Vec<String>, String> {
    ensure_app(&webview)?;
    let entries = match std::fs::read_dir(resolve(&path)?) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    names.sort();
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_when_claude_code_trusts_a_folder() {
        let dir = Path::new("/Users/me/.review-assistant-app");
        let with = |path: &str, ok: bool| {
            format!(r#"{{"projects":{{"{path}":{{"hasTrustDialogAccepted":{ok}}}}}}}"#)
        };
        assert!(trusted(&with("/Users/me/.review-assistant-app", true), dir));
        assert!(trusted(&with("/Users/me", true), dir));
        assert!(!trusted(&with("/Users/me", false), dir));
        assert!(!trusted(
            &with("/Users/me/.review-assistant-app/stories/a", true),
            dir
        ));
        assert!(!trusted("not json", dir));
    }
}
