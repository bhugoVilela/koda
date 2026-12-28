//! Finding local clones and the Claude rules a reviewer should read.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::Webview;

use crate::ensure_app;
use crate::env::{expand_tilde, home};
use crate::store::data_dir;

#[derive(Serialize)]
pub struct Clone {
    path: String,
    remote: String,
}

/// `owner/repo` for a GitHub remote URL (ssh or https), lowercased.
fn github_slug(url: &str) -> Option<String> {
    let idx = url.find("github.com")?;
    let rest = &url[idx + "github.com".len()..];
    let rest = rest.strip_prefix(':').or_else(|| rest.strip_prefix('/'))?;
    let rest = rest.trim_end_matches('/').trim_end_matches(".git");
    Some(rest.to_lowercase())
}

/// Remote names in a `.git/config` whose URL points at `slug`, `origin` first.
fn matching_remote(config: &str, slug: &str) -> Option<String> {
    let mut current: Option<String> = None;
    let mut found: Vec<String> = Vec::new();
    for raw in config.lines() {
        let line = raw.trim();
        if line.starts_with('[') {
            current = line
                .strip_prefix("[remote \"")
                .and_then(|r| r.strip_suffix("\"]"))
                .map(str::to_string);
        } else if let (Some(name), Some(url)) = (&current, line.strip_prefix("url")) {
            let url = url.trim_start().trim_start_matches('=').trim();
            if github_slug(url).as_deref() == Some(slug) {
                found.push(name.clone());
            }
        }
    }
    found
        .iter()
        .find(|r| r.as_str() == "origin")
        .or(found.first())
        .cloned()
}

fn check_dir(dir: &Path, slug: &str) -> Option<Clone> {
    let config = std::fs::read_to_string(dir.join(".git").join("config")).ok()?;
    matching_remote(&config, slug).map(|remote| Clone {
        path: dir.to_string_lossy().into_owned(),
        remote,
    })
}

fn search(dir: &Path, slug: &str, depth: u32) -> Option<Clone> {
    if let Some(found) = check_dir(dir, slug) {
        return Some(found);
    }
    if depth == 0 || dir.join(".git").exists() {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut children: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            !name.starts_with('.') && name != "node_modules"
        })
        .collect();
    // Prefer a folder named like the repo.
    let repo_name = slug.rsplit('/').next().unwrap_or("").to_string();
    children.sort_by_key(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.to_lowercase())
            != Some(repo_name.clone())
    });
    children.iter().find_map(|c| search(c, slug, depth - 1))
}

/// Look for a clone of `owner/repo` up to two levels under the Code folder.
#[tauri::command]
pub fn find_clone(webview: Webview, slug: String, folder: String) -> Result<Option<Clone>, String> {
    ensure_app(&webview)?;
    let folder = expand_tilde(&folder);
    // None chosen yet, or not a full path.
    if !folder.is_absolute() {
        return Ok(None);
    }
    Ok(search(&folder, &slug.to_lowercase(), 2))
}

fn make_code_folder_at(dir: &Path, data: &Path) -> Result<(), String> {
    let cannot = |why: &str| {
        Err(format!(
            "Koda can't use {} as the Code folder: {why}",
            dir.display()
        ))
    };
    if !dir.is_absolute() {
        return cannot("it isn't a full path, starting with / or ~/");
    }
    // Clones are the user's: Koda's data is what Koda may clean up.
    if dir.starts_with(data) {
        return cannot("it's inside Koda's own data");
    }
    std::fs::create_dir_all(dir).or_else(|e| cannot(&e.to_string()))
}

/// Make the Code folder, if it doesn't exist.
#[tauri::command(async)]
pub fn make_code_folder(webview: Webview, path: String) -> Result<(), String> {
    ensure_app(&webview)?;
    make_code_folder_at(&expand_tilde(&path), &data_dir())
}

/// Folder names people keep their clones in, lowercase. Not Documents,
/// Desktop or Downloads: macOS would ask before Koda could look.
const CODE_FOLDERS: [&str; 12] = [
    "code",
    "dev",
    "developer",
    "development",
    "git",
    "github",
    "projects",
    "repos",
    "source",
    "src",
    "work",
    "workspace",
];

#[derive(Serialize, Debug, PartialEq)]
pub struct CodeFolder {
    path: String,
    repos: usize,
}

/// Clones in `dir`, as deep as `find_clone` looks.
fn count_clones(dir: &Path, depth: u32) -> usize {
    if dir.join(".git").exists() {
        return usize::from(dir.join(".git").join("config").is_file());
    }
    if depth == 0 {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            !name.starts_with('.') && name != "node_modules"
        })
        .map(|e| count_clones(&e.path(), depth - 1))
        .sum()
}

fn code_folders_in(home: &Path) -> Vec<CodeFolder> {
    let Ok(entries) = std::fs::read_dir(home) else {
        return Vec::new();
    };
    let mut found: Vec<CodeFolder> = entries
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|name| CODE_FOLDERS.contains(&name.to_lowercase().as_str()))
        .map(|name| CodeFolder {
            repos: count_clones(&home.join(&name), 2),
            path: format!("~/{name}"),
        })
        .filter(|f| f.repos > 0)
        .collect();
    found.sort_by(|a, b| b.repos.cmp(&a.repos).then_with(|| a.path.cmp(&b.path)));
    found
}

/// Folders in the home folder that people keep clones in, with how many
/// repositories each has, most first: offered when setting Koda up.
#[tauri::command(async)]
pub fn code_folders(webview: Webview) -> Result<Vec<CodeFolder>, String> {
    ensure_app(&webview)?;
    Ok(code_folders_in(&home()))
}

#[tauri::command]
pub fn path_exists(webview: Webview, path: String) -> Result<bool, String> {
    ensure_app(&webview)?;
    Ok(expand_tilde(&path).exists())
}

/// Names of the folders directly in `root` that are git worktrees: they hold
/// a `.git` file (a clone has a `.git` folder instead).
#[tauri::command]
pub fn worktree_dirs(webview: Webview, root: String) -> Result<Vec<String>, String> {
    ensure_app(&webview)?;
    let Ok(entries) = std::fs::read_dir(expand_tilde(&root)) else {
        return Ok(Vec::new());
    };
    Ok(entries
        .filter_map(|e| e.ok())
        .filter(|e| e.path().join(".git").is_file())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect())
}

/// Delete a worktree folder that git can no longer remove (its clone is
/// gone). Only a folder directly in `root` that holds a worktree's `.git` file.
#[tauri::command]
pub fn worktree_delete(webview: Webview, root: String, name: String) -> Result<(), String> {
    ensure_app(&webview)?;
    if !safe_child_name(&name) {
        return Err(format!("{name} isn't a folder name"));
    }
    let dir = expand_tilde(&root).join(&name);
    if !dir.join(".git").is_file() {
        return Err(format!("{} isn't a git worktree", dir.display()));
    }
    std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())
}

/// A plain folder name: no separators, no `.`/`..`, not hidden.
fn safe_child_name(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains('/') && !name.contains('\\')
}

#[derive(Serialize)]
pub struct RuleFile {
    path: String,
    content: String,
}

const MAX_RULES_BYTES: usize = 200_000;

fn collect_md(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok()).map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        if p.is_dir() {
            collect_md(&p, out);
        } else if p.extension().and_then(|e| e.to_str()) == Some("md") {
            out.push(p);
        }
    }
}

/// Every CLAUDE.md and `.claude/rules` file from the home folder down to `dir`:
/// the rules the user's own Claude Code would load when working in that clone.
#[tauri::command]
pub fn collect_rules(
    webview: Webview,
    dir: String,
    repo: Option<String>,
) -> Result<Vec<RuleFile>, String> {
    ensure_app(&webview)?;
    let target = expand_tilde(&dir);
    let home = home();
    let mut chain: Vec<PathBuf> = target.ancestors().map(Path::to_path_buf).collect();
    chain.reverse();
    let chain: Vec<PathBuf> = if target.starts_with(&home) {
        chain.into_iter().filter(|p| p.starts_with(&home)).collect()
    } else {
        vec![target.clone()]
    };

    let mut files = Vec::new();
    for d in &chain {
        for name in ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"] {
            let p = d.join(name);
            if p.is_file() {
                files.push(p);
            }
        }
        collect_md(&d.join(".claude").join("rules"), &mut files);
    }
    // What Koda keeps about the repo, outside it, and the folders it includes
    // (koda_plans::knowledge), unless they're on the way down already.
    let known = repo
        .and_then(|r| koda_plans::knowledge::folders(&crate::store::data_dir(), &r).ok())
        .unwrap_or_default();
    for k in known.iter().filter(|k| !chain.contains(k)) {
        let p = k.join("CLAUDE.md");
        if p.is_file() {
            files.push(p);
        }
        collect_md(&k.join(".claude").join("rules"), &mut files);
    }

    let mut total = 0;
    let mut out = Vec::new();
    for p in files {
        let Ok(content) = std::fs::read_to_string(&p) else {
            continue;
        };
        if total + content.len() > MAX_RULES_BYTES {
            break;
        }
        total += content.len();
        out.push(RuleFile {
            path: p.to_string_lossy().into_owned(),
            content,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(
            github_slug("git@github.com:Acme/Api.git").as_deref(),
            Some("acme/api")
        );
        assert_eq!(
            github_slug("https://github.com/acme/api").as_deref(),
            Some("acme/api")
        );
        assert_eq!(github_slug("https://gitlab.com/acme/api"), None);
    }

    #[test]
    fn only_plain_folder_names_can_be_deleted() {
        assert!(safe_child_name("acme-api-12"));
        for bad in ["", ".", "..", "../x", "a/b", ".hidden", "a\\b"] {
            assert!(!safe_child_name(bad), "{bad}");
        }
    }

    #[test]
    fn counts_the_clones_in_code_folders() {
        let home = std::env::temp_dir().join(format!("koda-code-folders-{}", std::process::id()));
        let clone = |path: &str| {
            let git = home.join(path).join(".git");
            std::fs::create_dir_all(&git).unwrap();
            std::fs::write(git.join("config"), "").unwrap();
        };
        clone("dev/one");
        clone("Code/api");
        clone("Code/acme/web");
        // Too deep, inside a clone, hidden, and not a folder for code.
        clone("Code/acme/more/deep");
        clone("Code/api/vendored");
        clone("Code/.cache/x");
        clone("Documents/x");
        std::fs::create_dir_all(home.join("src/empty")).unwrap();
        let found = code_folders_in(&home);
        std::fs::remove_dir_all(&home).unwrap();
        let folder = |path: &str, repos| CodeFolder {
            path: path.into(),
            repos,
        };
        assert_eq!(found, [folder("~/Code", 2), folder("~/dev", 1)]);
    }

    #[test]
    fn makes_the_code_folder_and_finds_clones_two_deep() {
        let root = std::env::temp_dir().join(format!("koda-code-folder-{}", std::process::id()));
        let (code, data) = (root.join("a/code"), root.join("data"));
        make_code_folder_at(&code, &data).unwrap();
        make_code_folder_at(&code, &data).unwrap();
        for (path, slug) in [("acme/api", "acme/api"), ("acme/more/deep", "acme/deep")] {
            let git = code.join(path).join(".git");
            std::fs::create_dir_all(&git).unwrap();
            let config = format!("[remote \"origin\"]\n\turl = git@github.com:{slug}.git\n");
            std::fs::write(git.join("config"), config).unwrap();
        }
        let found = |slug| search(&code, slug, 2).map(|c| PathBuf::from(c.path));
        let (api, deep) = (found("acme/api"), found("acme/deep"));
        let inside = make_code_folder_at(&data.join("code"), &data);
        let relative = make_code_folder_at(Path::new("code"), &data);
        let made = data.exists();
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(api, Some(code.join("acme/api")));
        assert_eq!(deep, None);
        assert!(inside.is_err() && relative.is_err() && !made);
    }

    #[test]
    fn prefers_origin() {
        let cfg = "[remote \"fork\"]\n\turl = git@github.com:acme/api.git\n[remote \"origin\"]\n\turl = https://github.com/acme/api.git\n";
        assert_eq!(matching_remote(cfg, "acme/api").as_deref(), Some("origin"));
        assert_eq!(matching_remote(cfg, "acme/web"), None);
    }
}
