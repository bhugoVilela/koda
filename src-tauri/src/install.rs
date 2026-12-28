//! Installing the `koda` CLI and its Claude skill, from Settings.
//!
//! The CLI is this app's own binary: `~/.local/bin/koda` links to it, and
//! started under that name it runs the CLI instead of the app (see
//! `koda_plans::cli`). So it's always the installed app's version, and moves
//! with updates. A dev build installs `koda-dev` instead, so it never takes
//! over the real one. The skill goes to `~/.claude/skills/koda/`, with the
//! version it came with, and is refreshed when the app starts with a newer one.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{State, Webview};

use crate::ensure_app;
use crate::env::{ShellEnv, home};

const MARKER: &str = ".koda-version";

/// Where things go.
pub struct Places {
    /// The CLI's name: `koda`, or `koda-dev` from a dev build.
    pub name: &'static str,
    pub bin_dir: PathBuf,
    pub skill_dir: PathBuf,
    /// This app's binary, which the link points to.
    pub exe: PathBuf,
    /// A worktree's Koda Dev: `koda-dev` is the clone's, and the worktree
    /// goes away, so it installs nothing.
    pub worktree: bool,
}

impl Places {
    pub fn link(&self) -> PathBuf {
        self.bin_dir.join(self.name)
    }

    pub fn for_this_app(env: &ShellEnv) -> Result<Places, String> {
        let config = env
            .get()
            .get("CLAUDE_CONFIG_DIR")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home().join(".claude"));
        Ok(Places {
            name: if cfg!(debug_assertions) {
                "koda-dev"
            } else {
                "koda"
            },
            bin_dir: home().join(".local/bin"),
            skill_dir: config.join("skills/koda"),
            exe: std::env::current_exe()
                .map_err(|e| format!("can't find Koda's own binary: {e}"))?,
            worktree: cfg!(debug_assertions) && crate::updates::WORKTREE.is_some(),
        })
    }
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstallStatus {
    pub name: String,
    /// Where the CLI's link goes.
    pub link: String,
    /// The link is there and points to this app.
    pub linked: bool,
    /// Something else is where the link goes: what it points to, or that it's a file.
    pub link_other: Option<String>,
    /// The link goes to another copy of Koda: that app.
    pub other_koda: Option<String>,
    /// The app this Koda runs from.
    pub running: String,
    /// The link's folder is on the login shell's PATH.
    pub on_path: bool,
    pub skill: String,
    /// The version of the installed skill, if any.
    pub skill_version: Option<String>,
    pub version: String,
    /// Why it can't be installed from where the app is running, if so.
    pub blocked: Option<String>,
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

pub fn status(p: &Places, path_var: &str) -> InstallStatus {
    let link = p.link();
    let (linked, link_other) = match std::fs::read_link(&link) {
        Ok(target) => {
            let target = if target.is_absolute() {
                target
            } else {
                p.bin_dir.join(target)
            };
            if same_file(&target, &p.exe) {
                (true, None)
            } else {
                (false, Some(target.to_string_lossy().into_owned()))
            }
        }
        Err(_) if link.exists() => (false, Some("a file that isn't Koda's".into())),
        Err(_) => (false, None),
    };
    // A link to another Koda's binary: Koda is running from somewhere else (a build folder, say).
    let other_koda = link_other.as_deref().and_then(|t| {
        let t = Path::new(t);
        (t.file_name() == p.exe.file_name())
            .then(|| crate::updates::bundle_of(t))
            .flatten()
            .map(|b| b.to_string_lossy().into_owned())
    });
    let running = crate::updates::bundle_of(&p.exe)
        .unwrap_or_else(|| p.exe.clone())
        .to_string_lossy()
        .into_owned();
    let on_path = path_var
        .split(':')
        .any(|d| Path::new(d.trim_end_matches('/')) == p.bin_dir);
    let skill_version = std::fs::read_to_string(p.skill_dir.join(MARKER))
        .ok()
        .map(|v| v.trim().to_string());
    let exe = p.exe.to_string_lossy();
    let blocked = (exe.contains("/AppTranslocation/") || exe.starts_with("/Volumes/")).then(|| {
        "Move Koda to your Applications folder first, then open it from there.".to_string()
    });
    let blocked = blocked.or_else(|| {
        p.worktree.then(|| {
            format!(
                "This Koda Dev runs in a worktree. Install {} from the clone's own Koda Dev.",
                p.name
            )
        })
    });
    InstallStatus {
        name: p.name.into(),
        link: link.to_string_lossy().into_owned(),
        linked,
        link_other,
        other_koda,
        running,
        on_path,
        skill: p.skill_dir.join("SKILL.md").to_string_lossy().into_owned(),
        skill_version,
        version: koda_plans::files::version().into(),
        blocked,
    }
}

fn write_skill(p: &Places) -> Result<(), String> {
    std::fs::create_dir_all(&p.skill_dir)
        .map_err(|e| format!("couldn't make {}: {e}", p.skill_dir.display()))?;
    std::fs::write(p.skill_dir.join("SKILL.md"), koda_plans::files::SKILL_MD)
        .and_then(|_| std::fs::write(p.skill_dir.join(MARKER), koda_plans::files::version()))
        .map_err(|e| format!("couldn't write the skill: {e}"))
}

pub fn install(p: &Places, path_var: &str) -> Result<(), String> {
    let s = status(p, path_var);
    if let Some(why) = s.blocked {
        return Err(why);
    }
    if let Some(other) = s.link_other {
        // A link to a Koda that's gone (moved or deleted) is ours to replace.
        let ours = std::fs::symlink_metadata(p.link()).is_ok_and(|m| m.is_symlink())
            && !Path::new(&other).exists();
        if !ours {
            return Err(format!(
                "{} is already there, pointing to {other}. Move it away first.",
                s.link
            ));
        }
        std::fs::remove_file(p.link()).map_err(|e| e.to_string())?;
    }
    if !s.linked {
        std::fs::create_dir_all(&p.bin_dir)
            .map_err(|e| format!("couldn't make {}: {e}", p.bin_dir.display()))?;
        std::os::unix::fs::symlink(&p.exe, p.link())
            .map_err(|e| format!("couldn't link {}: {e}", s.link))?;
    }
    write_skill(p)
}

pub fn uninstall(p: &Places, path_var: &str) -> Result<(), String> {
    if status(p, path_var).linked {
        std::fs::remove_file(p.link()).map_err(|e| e.to_string())?;
    }
    if p.skill_dir.join(MARKER).exists() {
        std::fs::remove_dir_all(&p.skill_dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// When the app starts: an installed skill older than this app's gets the new one.
pub fn refresh_skill(p: &Places) {
    if p.worktree {
        return;
    }
    let installed = std::fs::read_to_string(p.skill_dir.join(MARKER))
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok());
    let ours = koda_plans::files::version().parse::<u32>().ok();
    if let (Some(installed), Some(ours)) = (installed, ours)
        && installed < ours
    {
        let _ = write_skill(p);
    }
}

fn path_var(env: &ShellEnv) -> String {
    env.get().get("PATH").cloned().unwrap_or_default()
}

#[tauri::command]
pub fn koda_install_status(
    webview: Webview,
    env: State<'_, ShellEnv>,
) -> Result<InstallStatus, String> {
    ensure_app(&webview)?;
    Ok(status(&Places::for_this_app(&env)?, &path_var(&env)))
}

#[tauri::command]
pub fn koda_install(webview: Webview, env: State<'_, ShellEnv>) -> Result<InstallStatus, String> {
    ensure_app(&webview)?;
    let p = Places::for_this_app(&env)?;
    install(&p, &path_var(&env))?;
    Ok(status(&p, &path_var(&env)))
}

#[tauri::command]
pub fn koda_uninstall(webview: Webview, env: State<'_, ShellEnv>) -> Result<InstallStatus, String> {
    ensure_app(&webview)?;
    let p = Places::for_this_app(&env)?;
    uninstall(&p, &path_var(&env))?;
    Ok(status(&p, &path_var(&env)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn places(name: &str) -> (PathBuf, Places) {
        let root = std::env::temp_dir().join(format!("koda-install-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("app")).unwrap();
        let exe = root.join("app/review-assistant");
        std::fs::write(&exe, "").unwrap();
        let p = Places {
            name: "koda",
            bin_dir: root.join("bin"),
            skill_dir: root.join("claude/skills/koda"),
            exe,
            worktree: false,
        };
        (root, p)
    }

    #[test]
    fn installs_and_removes() {
        let (root, p) = places("cycle");
        let path = format!("/usr/bin:{}/", p.bin_dir.display());
        let before = status(&p, &path);
        assert!(!before.linked && before.link_other.is_none() && before.on_path);
        assert_eq!(before.skill_version, None);

        install(&p, &path).unwrap();
        let after = status(&p, &path);
        assert!(after.linked);
        assert_eq!(
            after.skill_version.as_deref(),
            Some(koda_plans::files::version())
        );
        assert!(
            std::fs::read_to_string(p.skill_dir.join("SKILL.md"))
                .unwrap()
                .contains("name: koda")
        );
        // Again is fine.
        install(&p, &path).unwrap();

        uninstall(&p, &path).unwrap();
        let gone = status(&p, &path);
        assert!(!gone.linked && gone.skill_version.is_none());
        assert!(!p.skill_dir.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn leaves_someone_elses_koda_alone() {
        let (root, p) = places("other");
        std::fs::create_dir_all(&p.bin_dir).unwrap();
        std::fs::write(p.link(), "#!/bin/sh\n").unwrap();
        let s = status(&p, "/usr/bin");
        assert!(!s.on_path);
        assert_eq!(s.link_other.as_deref(), Some("a file that isn't Koda's"));
        assert!(install(&p, "").unwrap_err().contains("Move it away first"));
        uninstall(&p, "").unwrap();
        assert!(p.link().exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn says_when_the_link_is_another_koda() {
        let (root, p) = places("twin");
        let other = root.join("Applications/Koda.app/Contents/MacOS");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("review-assistant"), "").unwrap();
        std::fs::create_dir_all(&p.bin_dir).unwrap();
        std::os::unix::fs::symlink(other.join("review-assistant"), p.link()).unwrap();
        let s = status(&p, "");
        assert!(!s.linked);
        assert_eq!(
            s.other_koda.as_deref(),
            Some(root.join("Applications/Koda.app").to_str().unwrap())
        );
        // Not an app: the binary itself.
        assert_eq!(s.running, p.exe.to_string_lossy());
        // A file that isn't Koda isn't another Koda.
        let (root2, q) = places("plain");
        std::fs::create_dir_all(&q.bin_dir).unwrap();
        std::fs::write(q.link(), "").unwrap();
        assert_eq!(status(&q, "").other_koda, None);
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(root2);
    }

    #[test]
    fn replaces_a_link_to_a_koda_thats_gone() {
        let (root, p) = places("moved");
        std::fs::create_dir_all(&p.bin_dir).unwrap();
        std::os::unix::fs::symlink(root.join("old/Koda.app/review-assistant"), p.link()).unwrap();
        install(&p, "").unwrap();
        assert!(status(&p, "").linked);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn refreshes_an_older_skill_only() {
        let (root, p) = places("refresh");
        std::fs::create_dir_all(&p.skill_dir).unwrap();
        std::fs::write(p.skill_dir.join(MARKER), "1").unwrap();
        std::fs::write(p.skill_dir.join("SKILL.md"), "old").unwrap();
        refresh_skill(&p);
        assert!(
            std::fs::read_to_string(p.skill_dir.join("SKILL.md"))
                .unwrap()
                .contains("name: koda")
        );
        std::fs::write(p.skill_dir.join(MARKER), "9999").unwrap();
        std::fs::write(p.skill_dir.join("SKILL.md"), "newer").unwrap();
        refresh_skill(&p);
        assert_eq!(
            std::fs::read_to_string(p.skill_dir.join("SKILL.md")).unwrap(),
            "newer"
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
