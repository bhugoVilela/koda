//! What every Claude working on a repo should know, in any plan: how to build
//! and check it, its conventions, its gotchas. A folder per repo,
//! `<data dir>/repos/<owner>/<repo>/`, outside the repo itself, with a
//! `CLAUDE.md` (and any `.claude/rules/*.md`). The app adds it to every Claude
//! working on the repo (`--add-dir`, with Claude Code told to load the
//! CLAUDE.md of added folders), so it's in their context from the start.

use std::path::{Path, PathBuf};

use crate::graph::is_repo;
use crate::messages::{Target, sessions};
use crate::plan::Plan;

pub fn dir(data_dir: &Path, repo: &str) -> Option<PathBuf> {
    is_repo(repo).then(|| data_dir.join("repos").join(repo))
}

/// What a new repo's CLAUDE.md says, until someone writes it.
pub fn starter(repo: &str) -> String {
    format!(
        "# {repo}\n\nWhat every Claude working on {repo} should know, in any plan: how to build and \
         check it, its conventions, its gotchas. Nothing yet. Koda keeps this file outside the repo; \
         `koda repo show {repo}` prints it, `koda repo write {repo}` replaces it.\n"
    )
}

/// The repo's folder, made (with a starter CLAUDE.md) if it's new.
pub fn ensure(data_dir: &Path, repo: &str) -> Result<PathBuf, String> {
    let d = dir(data_dir, repo).ok_or_else(|| format!("\"{repo}\" should be \"owner/repo\""))?;
    std::fs::create_dir_all(&d).map_err(|e| format!("couldn't make {}: {e}", d.display()))?;
    let md = d.join("CLAUDE.md");
    if !md.exists() {
        std::fs::write(&md, starter(repo))
            .map_err(|e| format!("couldn't write {}: {e}", md.display()))?;
    }
    Ok(d)
}

/// Where the folders included for `name` are kept: a repo's knowledge folder,
/// or for an owner (`acme`), its folder, which covers all its repos.
fn config_dir(data_dir: &Path, name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        return dir(data_dir, name);
    }
    is_repo(&format!("{name}/x")).then(|| data_dir.join("repos").join(name))
}

/// Other folders Claudes load with a repo's or an owner's knowledge (their
/// CLAUDE.md and `.claude/rules/`), as given: `~/code/acme` for the review
/// lessons all of acme's repos share. Kept in the folder's `koda.json`.
pub fn includes(data_dir: &Path, name: &str) -> Vec<String> {
    config_dir(data_dir, name)
        .and_then(|d| std::fs::read_to_string(d.join("koda.json")).ok())
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v["include"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|f| f.as_str().map(String::from))
        .collect()
}

pub fn set_includes(data_dir: &Path, name: &str, list: &[String]) -> Result<(), String> {
    let d = config_dir(data_dir, name)
        .ok_or_else(|| format!("\"{name}\" should be owner/repo, or an owner"))?;
    std::fs::create_dir_all(&d).map_err(|e| format!("couldn't make {}: {e}", d.display()))?;
    let text =
        serde_json::to_string_pretty(&serde_json::json!({ "include": list })).unwrap() + "\n";
    std::fs::write(d.join("koda.json"), text)
        .map_err(|e| format!("couldn't write {name}'s koda.json: {e}"))
}

pub fn expand(folder: &str) -> PathBuf {
    match folder.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().unwrap_or_default().join(rest),
        None => PathBuf::from(folder),
    }
}

/// The folders that `repo` and its owner include, that exist, once each.
pub fn included(data_dir: &Path, repo: &str) -> Vec<PathBuf> {
    let owner = repo.split('/').next().unwrap_or_default();
    let mut out: Vec<PathBuf> = Vec::new();
    for f in includes(data_dir, repo)
        .iter()
        .chain(&includes(data_dir, owner))
    {
        let d = expand(f);
        if d.is_dir() && !out.contains(&d) {
            out.push(d);
        }
    }
    out
}

/// Every folder a Claude on `repo` loads: its knowledge folder (made if it's
/// new), then the folders it and its owner include that exist, once each.
pub fn folders(data_dir: &Path, repo: &str) -> Result<Vec<PathBuf>, String> {
    let own = ensure(data_dir, repo)?;
    let others = included(data_dir, repo).into_iter().filter(|d| d != &own);
    Ok(std::iter::once(own.clone()).chain(others).collect())
}

/// "owner/repo" from a GitHub remote: `git@github.com:o/r.git`,
/// `https://github.com/o/r`, `ssh://git@github.com/o/r.git`.
pub fn repo_from_remote(url: &str) -> Option<String> {
    let url = url.trim();
    let path = url
        .split_once("github.com:")
        .or_else(|| url.split_once("github.com/"))
        .map(|(_, p)| p)?;
    let repo = path.trim_end_matches('/').trim_end_matches(".git");
    is_repo(repo).then(|| repo.to_string())
}

/// The repos a conversation works on: a task Claude's subtask's PRs' and
/// steps' repos, then the plan's; the plan's Claude, the plan's.
pub fn repos_for(p: &Plan, session: &str) -> Vec<String> {
    let story = p.story().unwrap_or_default();
    let mut repos: Vec<String> = Vec::new();
    let all = sessions(p);
    let target = all
        .iter()
        .find(|s| s.id == session)
        .map(|s| match (&s.node, s.kind.as_str()) {
            (Some(n), "task") => Target::Subtask(n.clone()),
            _ => Target::Plan,
        });
    if let (Some(Target::Subtask(id)), Ok(g)) = (&target, p.graph())
        && let Some(n) = g.nodes.iter().find(|n| &n.id == id)
    {
        repos.extend(n.prs.iter().map(|pr| pr.repo.clone()));
        repos.extend(n.steps.iter().filter_map(|s| s.repo.clone()));
    }
    if let Some(list) = story.get("repos").and_then(|r| r.as_array()) {
        repos.extend(list.iter().filter_map(|r| r.as_str().map(String::from)));
    }
    let mut seen = std::collections::HashSet::new();
    repos.retain(|r| is_repo(r) && seen.insert(r.clone()));
    repos
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_repo_from_its_remote() {
        for url in [
            "git@github.com:acme/api.git",
            "https://github.com/acme/api",
            "https://github.com/acme/api.git\n",
            "ssh://git@github.com/acme/api.git",
        ] {
            assert_eq!(repo_from_remote(url).as_deref(), Some("acme/api"), "{url}");
        }
        assert_eq!(repo_from_remote("https://gitlab.com/a/b"), None);
        assert_eq!(repo_from_remote("git@github.com:a/b/c.git"), None);
    }

    #[test]
    fn finds_a_conversations_repos() {
        let dir = std::env::temp_dir().join(format!(
            "koda-knowledge-{}-{}",
            std::process::id(),
            crate::plan::now_ms_base36()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let p = Plan {
            id: "t".into(),
            dir: dir.clone(),
        };
        p.write("story.json", r#"{"repos":["acme/web","acme/api","bad"]}"#)
            .unwrap();
        p.write(
            "graph.json",
            r#"{"version":1,"nodes":[{"id":"a","title":"A","status":"todo",
              "prs":[{"repo":"acme/api","title":"x"},{"repo":"acme/infra","title":"y"}],
              "steps":[{"title":"s","status":"todo","repo":"acme/docs"}]}],"edges":[]}"#,
        )
        .unwrap();
        p.write(
            "sessions.json",
            r#"[{"id":"p1","kind":"first","lastOpenedAt":""},{"id":"t1","kind":"task","node":"a","lastOpenedAt":""}]"#,
        )
        .unwrap();
        assert_eq!(repos_for(&p, "p1"), ["acme/web", "acme/api"]);
        assert_eq!(
            repos_for(&p, "t1"),
            ["acme/api", "acme/infra", "acme/docs", "acme/web"]
        );
        assert_eq!(repos_for(&p, "unknown"), ["acme/web", "acme/api"]);

        let data = dir.join("data");
        let d = ensure(&data, "acme/web").unwrap();
        assert_eq!(d, data.join("repos/acme/web"));
        assert!(
            std::fs::read_to_string(d.join("CLAUDE.md"))
                .unwrap()
                .starts_with("# acme/web\n")
        );
        std::fs::write(d.join("CLAUDE.md"), "kept").unwrap();
        ensure(&data, "acme/web").unwrap();
        assert_eq!(
            std::fs::read_to_string(d.join("CLAUDE.md")).unwrap(),
            "kept"
        );
        assert!(ensure(&data, "../x").is_err());

        // Included folders: kept as given, loaded when they exist.
        let shared = dir.join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        let list = vec![
            shared.to_string_lossy().into_owned(),
            "/nowhere/at/all".to_string(),
        ];
        set_includes(&data, "acme/web", &list).unwrap();
        assert_eq!(includes(&data, "acme/web"), list);
        assert_eq!(
            folders(&data, "acme/web").unwrap(),
            [d.clone(), shared.clone()]
        );
        assert_eq!(
            folders(&data, "acme/api").unwrap(),
            [data.join("repos/acme/api")]
        );
        // An owner's covers all its repos, each folder once.
        let org = dir.join("org");
        std::fs::create_dir_all(&org).unwrap();
        set_includes(
            &data,
            "acme",
            &[org.to_string_lossy().into_owned(), list[0].clone()],
        )
        .unwrap();
        assert_eq!(
            folders(&data, "acme/api").unwrap(),
            [data.join("repos/acme/api"), org.clone(), shared.clone()]
        );
        assert_eq!(
            folders(&data, "acme/web").unwrap(),
            [d.clone(), shared, org]
        );
        assert!(set_includes(&data, "..", &[]).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
