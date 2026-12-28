//! Koda's plans on disk, shared by the app and the `koda` CLI.
//!
//! A plan is a folder, `<data dir>/stories/<id>/`, of plain files that both
//! the app and Claude read and write. The formats and the instructions Claude
//! gets live in `plan-files/` at the repo root, which the app's frontend
//! imports too, so there is one copy of each.

pub mod actions;
pub mod app;
pub mod catchup;
pub mod cli;
pub mod compaction;
pub mod files;
pub mod graph;
pub mod help;
pub mod journal;
pub mod knowledge;
pub mod lookups;
pub mod memory;
pub mod messages;
pub mod nudge;
pub mod plan;
pub mod prime;
pub mod prs;
pub mod review;
pub mod search;
pub mod subtasks;
pub mod tidy;

use std::path::PathBuf;

/// The app's data folder. A dev build keeps its own, so it can run beside the
/// installed app without sharing plans, Claudes or review worktrees.
///
/// The installed app uses `~/.koda`, unless `~/.review-assistant-app` exists:
/// installs from before the name Koda keep that folder, as plan conversations
/// and worktrees are filed by its path.
///
/// `KODA_DATA_DIR` overrides it: the app sets it for the Claudes it starts, so
/// their `koda` works on that app's plans whichever build it is.
pub fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("KODA_DATA_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"));
    if cfg!(debug_assertions) {
        return home.join(".koda-dev");
    }
    installed_data_dir(&home)
}

/// The installed app's folder under `home`: the old one if it's there, else `~/.koda`.
fn installed_data_dir(home: &std::path::Path) -> PathBuf {
    let old = home.join(".review-assistant-app");
    if old.is_dir() {
        old
    } else {
        home.join(".koda")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("koda-home-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_new_install_uses_dot_koda() {
        let home = home("new");
        assert_eq!(installed_data_dir(&home), home.join(".koda"));
    }

    #[test]
    fn an_install_from_before_the_name_keeps_its_folder() {
        let home = home("old");
        std::fs::create_dir(home.join(".review-assistant-app")).unwrap();
        // Even with a ~/.koda beside it: the old folder holds the plans.
        std::fs::create_dir(home.join(".koda")).unwrap();
        assert_eq!(
            installed_data_dir(&home),
            home.join(".review-assistant-app")
        );
    }
}
