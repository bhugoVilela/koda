//! Open plans' files, live. Each open plan's folder is watched with macOS's
//! file events and its files' texts are kept here; what changes is read again
//! and sent to the window as one "plan-files" event per burst. The files stay
//! the truth: the `koda` CLI, Claude Code's hooks, the app and people write
//! them as they like, and `plan_read` reads them all again.
//!
//! Every change gets a number, higher than those before it, so the window can
//! put events and answers in order however they arrive, and ask only for what
//! changed since the last answer it got.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State, Webview};

use crate::store::{append, data_dir};
use crate::{APP_WEBVIEW, ensure_app};

/// A burst of changes is over after this long without one…
const SETTLE: Duration = Duration::from_millis(30);
/// …and is sent after this long even if it isn't.
const AT_MOST: Duration = Duration::from_millis(100);
/// A change no event told of after this long won't be told: macOS may be slow with Koda in the background, not this slow.
const LATE: Duration = Duration::from_secs(20);

/// The event the window gets changes with.
const EVENT: &str = "plan-files";

/// The files the window shows, in the plan's folder itself.
const TOP: [&str; 6] = [
    "story.json",
    "graph.json",
    "layout.json",
    "sessions.json",
    "memory.md",
    JOURNAL,
];
/// The plan's journal: long, and it grows, so it's read and sent only while the window asks for it.
const JOURNAL: &str = "log.jsonl";
/// And in each subtask's.
const PER_SUBTASK: [&str; 2] = ["spec.md", "memory.md"];

/// The number of the last change, over all plans.
static LAST: AtomicU64 = AtomicU64::new(0);

fn next() -> u64 {
    LAST.fetch_add(1, Ordering::SeqCst) + 1
}

/// What the window gets: some of a plan's files as of change `seq`.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PlanFiles {
    id: String,
    seq: u64,
    /// These are all its files; else only those that changed.
    full: bool,
    /// By path in the plan's folder; null when it's gone. No journal in a full one means it wasn't asked for: when there's
    /// none, it's null.
    files: BTreeMap<String, Option<String>>,
}

/// Where changes go, and what went wrong.
struct To {
    window: Box<dyn Fn(PlanFiles) + Send + Sync>,
    log: Box<dyn Fn(String) + Send + Sync>,
}

/// What a changed path means.
#[derive(Debug, PartialEq)]
enum Changed {
    File(String),
    /// A folder came, went or moved: what's in it may have too.
    Folder,
    Other,
}

/// A path in the plan's folder, as told by a file event.
fn kind(rel: &Path) -> Changed {
    let Some(rel) = rel.to_str() else {
        return Changed::Other;
    };
    match rel.split('/').collect::<Vec<_>>()[..] {
        [""] | ["status"] | ["subtasks"] => Changed::Folder,
        ["subtasks", _] => Changed::Folder,
        [f] if TOP.contains(&f) => Changed::File(rel.into()),
        // Beside a conversation's status are Koda's own notes on it (<session>.primed) and its messaging token.
        ["status", f] if !f.contains('.') => Changed::File(rel.into()),
        ["subtasks", _, f] if PER_SUBTASK.contains(&f) => Changed::File(rel.into()),
        _ => Changed::Other,
    }
}

struct Entry {
    text: Option<String>,
    seq: u64,
}

/// A plan's files as last read.
struct Files {
    id: String,
    dir: PathBuf,
    began: u64,
    /// Whether the window asks for the journal now. Seen by the next read: setting it never waits for one under way.
    journal: Arc<AtomicBool>,
    known: BTreeMap<String, Entry>,
    /// Everything was read, at least once.
    whole: bool,
    /// How many bursts of events were taken in.
    bursts: u64,
    /// When a read found a change that no event had told of, and `bursts` then.
    untold: Option<(Instant, u64)>,
}

impl Files {
    fn new(id: &str, dir: PathBuf, journal: bool) -> Files {
        Files {
            id: id.into(),
            dir,
            began: next(),
            journal: Arc::new(AtomicBool::new(journal)),
            known: BTreeMap::new(),
            whole: false,
            bursts: 0,
            untold: None,
        }
    }

    /// Read these again; what changed, if anything did.
    fn read(&mut self, mut names: BTreeSet<String>) -> Option<PlanFiles> {
        if !self.journal.load(Ordering::SeqCst) {
            names.remove(JOURNAL);
            // Once asked for again, it's new to the window, whatever it says.
            self.known.remove(JOURNAL);
        }
        let mut changed = BTreeMap::new();
        for name in names {
            let text = match std::fs::read(self.dir.join(&name)) {
                Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
                Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                    None
                }
                // Too many open files, say: what it said before stands until it can be read.
                Err(_) => continue,
            };
            let before = self.known.get(&name);
            let was = before.and_then(|e| e.text.as_ref());
            // The window waits for the journal it asked for: it's told when there's none, too.
            let asked = name == JOURNAL && before.is_none();
            // Hooks write a status with `printf > file`, which empties it first: the text is about to come.
            let half = name.starts_with("status/") && text.as_deref() == Some("") && was.is_some();
            if (was != text.as_ref() || asked) && !half {
                changed.insert(name, text);
            }
        }
        // With the whole folder gone (its disk was taken out, say) the plan stays as it was: it's away, not empty.
        if changed.is_empty() || (changed.values().any(Option::is_none) && !self.dir.is_dir()) {
            return None;
        }
        let seq = next();
        for (name, text) in &changed {
            let text = text.clone();
            self.known.insert(name.clone(), Entry { text, seq });
        }
        Some(PlanFiles {
            id: self.id.clone(),
            seq,
            full: false,
            files: changed,
        })
    }

    fn read_all(&mut self) -> Option<PlanFiles> {
        self.whole = true;
        let mut names: BTreeSet<String> = self.known.keys().cloned().collect();
        names.extend(TOP.map(String::from));
        names.extend(
            list(&self.dir.join("status"))
                .iter()
                .map(|f| format!("status/{f}"))
                .filter(|rel| matches!(kind(Path::new(rel)), Changed::File(_))),
        );
        for subtask in list(&self.dir.join("subtasks")) {
            names.extend(PER_SUBTASK.map(|f| format!("subtasks/{subtask}/{f}")));
        }
        self.read(names)
    }

    /// Read everything for the window. True when events don't come any more: one is long overdue.
    fn look(&mut self) -> bool {
        let overdue = match self.untold {
            Some((_, bursts)) if bursts != self.bursts => {
                self.untold = None;
                false
            }
            Some((at, _)) => at.elapsed() > LATE,
            None => false,
        };
        let first = !self.whole;
        let had_journal = self.known.contains_key(JOURNAL);
        // No event tells of a journal that's just been asked for.
        let untold = |c: PlanFiles| c.files.keys().any(|f| f != JOURNAL || had_journal);
        if self.read_all().is_some_and(untold) && !first {
            // Its event may still be on its way.
            self.untold.get_or_insert((Instant::now(), self.bursts));
        }
        overdue
    }

    /// What changed after `since`; everything when that's from before this was watched, or none.
    fn after(&self, since: Option<u64>) -> PlanFiles {
        let since = since.filter(|s| *s >= self.began);
        PlanFiles {
            id: self.id.clone(),
            // Numbers for this plan are given while it's locked, as it is now: later changes get higher ones.
            seq: LAST.load(Ordering::SeqCst),
            full: since.is_none(),
            files: self
                .known
                .iter()
                .filter(|(name, e)| match since {
                    Some(s) => e.seq > s,
                    None => e.text.is_some() || *name == JOURNAL,
                })
                .map(|(name, e)| (name.clone(), e.text.clone()))
                .collect(),
        }
    }
}

/// The names in a folder; none when it isn't there.
fn list(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .collect()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A plan being watched, until it's dropped: the watcher goes, and with it the channel its thread waits on.
struct Watch {
    dir: PathBuf,
    files: Arc<Mutex<Files>>,
    /// The files' own.
    journal: Arc<AtomicBool>,
    _watcher: RecommendedWatcher,
}

impl Watch {
    fn start(id: &str, dir: PathBuf, journal: bool, to: Arc<To>) -> Result<Watch, String> {
        let files = Files::new(id, dir.clone(), journal);
        let journal = files.journal.clone();
        let files = Arc::new(Mutex::new(files));
        let (tx, rx) = channel();
        let mut watcher = notify::recommended_watcher(tx).map_err(|e| e.to_string())?;
        watcher
            .watch(&dir, RecursiveMode::Recursive)
            .map_err(|e| e.to_string())?;
        let theirs = files.clone();
        let real = dir.clone();
        std::thread::Builder::new()
            .name(format!("plan-{id}"))
            .spawn(move || {
                // Known from the start, so that a file that goes before the window's first read is seen going.
                {
                    let mut files = lock(&theirs);
                    if !files.whole {
                        files.read_all();
                    }
                }
                follow(&rx, &real, &theirs, &to);
            })
            .map_err(|e| e.to_string())?;
        Ok(Watch {
            dir,
            files,
            journal,
            _watcher: watcher,
        })
    }
}

/// Read what events say changed, a burst at a time, until the watcher goes.
fn follow(rx: &Receiver<notify::Result<notify::Event>>, dir: &Path, files: &Mutex<Files>, to: &To) {
    while let Ok(first) = rx.recv() {
        let until = Instant::now() + AT_MOST;
        let mut names = BTreeSet::new();
        let mut all = false;
        let mut event = first;
        let open = loop {
            match event {
                Ok(e) => {
                    // macOS dropped some events.
                    all |= e.need_rescan();
                    for path in &e.paths {
                        match path.strip_prefix(dir).map_or(Changed::Other, kind) {
                            Changed::File(name) => drop(names.insert(name)),
                            Changed::Folder => all = true,
                            Changed::Other => {}
                        }
                    }
                }
                Err(_) => all = true,
            }
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break true;
            }
            match rx.recv_timeout(left.min(SETTLE)) {
                Ok(e) => event = e,
                Err(RecvTimeoutError::Timeout) => break true,
                Err(RecvTimeoutError::Disconnected) => break false,
            }
        };
        if !open {
            return;
        }
        let changed = {
            let mut files = lock(files);
            files.bursts += 1;
            if all {
                files.read_all()
            } else {
                files.read(names)
            }
        };
        if let Some(changed) = changed {
            (to.window)(changed);
        }
    }
}

/// The plans open in the window.
#[derive(Default)]
pub struct Plans(Mutex<Open>);

#[derive(Default)]
struct Open {
    wanted: BTreeSet<String>,
    /// Those whose journal shows.
    journals: BTreeSet<String>,
    watches: HashMap<String, Watch>,
    /// Why a plan isn't watched, once logged.
    failed: HashMap<String, String>,
}

impl Open {
    /// Watch a plan, if it's open and isn't watched where it is now.
    fn start(&mut self, stories: &Path, id: &str, to: &Arc<To>) {
        if !self.wanted.contains(id) {
            return;
        }
        // Events come with real paths (/private/var, not /var).
        let started = match (stories.join(id).canonicalize(), self.watches.get(id)) {
            (Ok(dir), Some(w)) if w.dir == dir => return,
            // Its folder is away: it may come back.
            (Err(_), Some(_)) => return,
            (Ok(dir), _) => Watch::start(id, dir, self.journals.contains(id), to.clone()),
            (Err(e), None) => Err(e.to_string()),
        };
        match started {
            Ok(w) => {
                self.failed.remove(id);
                self.watches.insert(id.into(), w);
            }
            // The window's reads every now and then still find its changes, and try this again.
            Err(e) => {
                if self.failed.get(id) != Some(&e) {
                    (to.log)(format!("plan {id}: not watched: {e}"));
                    self.failed.insert(id.into(), e);
                }
            }
        }
    }
}

impl Plans {
    /// Watch these plans, and no others; their journals only for `journals`.
    fn watch(&self, stories: &Path, ids: Vec<String>, journals: Vec<String>, to: &Arc<To>) {
        let mut open = lock(&self.0);
        // One that isn't an id doesn't keep the others from being watched.
        open.wanted = ids.into_iter().filter(|id| check(id).is_ok()).collect();
        open.journals = journals.into_iter().collect();
        let Open {
            wanted,
            journals,
            watches,
            failed,
        } = &mut *open;
        watches.retain(|id, _| wanted.contains(id));
        for (id, w) in watches.iter() {
            w.journal.store(journals.contains(id), Ordering::SeqCst);
        }
        failed.retain(|id, _| wanted.contains(id));
        for id in wanted.clone() {
            open.start(stories, &id, to);
        }
    }

    /// Read a plan's files again, open or not: those that changed since `since`, or all.
    fn read(
        &self,
        stories: &Path,
        id: &str,
        since: Option<u64>,
        to: &Arc<To>,
    ) -> Result<PlanFiles, String> {
        check(id)?;
        let (watched, journal) = {
            let mut open = lock(&self.0);
            // One that couldn't be watched before may be now.
            open.start(stories, id, to);
            let watched = open.watches.get(id).map(|w| w.files.clone());
            (watched, open.journals.contains(id))
        };
        let files = watched
            .unwrap_or_else(|| Arc::new(Mutex::new(Files::new(id, stories.join(id), journal))));
        let (mut answer, began, overdue) = {
            let mut files = lock(&files);
            let overdue = files.look();
            (files.after(since), files.began, overdue)
        };
        let mut open = lock(&self.0);
        let current = open
            .watches
            .get(id)
            .is_some_and(|w| Arc::ptr_eq(&w.files, &files));
        if !current {
            // What's watching the plan now, if anything, may have told of later changes with lower numbers than the last:
            // this is only sure to be newer than what came before it began.
            answer.seq = began;
        } else if overdue {
            (to.log)(format!("plan {id}: file events stopped, watched anew"));
            open.watches.remove(id);
            open.start(stories, id, to);
        }
        Ok(answer)
    }
}

fn to_window(app: AppHandle) -> Arc<To> {
    Arc::new(To {
        window: Box::new(move |changed| {
            let _ = app.emit_to(APP_WEBVIEW, EVENT, changed);
        }),
        log: Box::new(|what| {
            let line = format!("{} {what}", koda_plans::plan::iso_now());
            if let Err(e) = append("stuck.log", &line) {
                eprintln!("{line} (not logged: {e})");
            }
        }),
    })
}

fn check(id: &str) -> Result<(), String> {
    if koda_plans::plan::valid_id(id) {
        Ok(())
    } else {
        Err(format!("\"{id}\" isn't a plan id"))
    }
}

/// The plans open in the window, all of them: their changes come as
/// "plan-files" events, and other plans aren't watched any more. A plan's
/// journal is sent only while it's in `journals`. Not async, so calls take
/// effect in the order they're made.
#[tauri::command]
pub fn plans_watch(
    webview: Webview,
    app: AppHandle,
    plans: State<'_, Plans>,
    ids: Vec<String>,
    journals: Vec<String>,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let stories = data_dir().join("stories");
    plans.watch(&stories, ids, journals, &to_window(app));
    Ok(())
}

/// A plan's files, read from disk now: only those that changed since an
/// earlier answer's `seq`, where that's known.
#[tauri::command(async)]
pub fn plan_read(
    webview: Webview,
    app: AppHandle,
    plans: State<'_, Plans>,
    id: String,
    since: Option<u64>,
) -> Result<PlanFiles, String> {
    ensure_app(&webview)?;
    plans.read(&data_dir().join("stories"), &id, since, &to_window(app))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::mpsc::Sender;

    /// A folder of plans with one, "p", in it.
    struct Stories {
        root: PathBuf,
        plans: Plans,
        to: Arc<To>,
        sent: Receiver<PlanFiles>,
        logged: Receiver<String>,
    }

    fn to() -> (Arc<To>, Receiver<PlanFiles>, Receiver<String>) {
        let ((tx, sent), (log, logged)) = (channel(), channel());
        let (tx, log) = (Mutex::new(tx), Mutex::new(log));
        let to = To {
            window: Box::new(move |c| drop(lock(&tx).send(c))),
            log: Box::new(move |l| drop(lock(&log).send(l))),
        };
        (Arc::new(to), sent, logged)
    }

    impl Stories {
        fn new(name: &str) -> Stories {
            let root =
                std::env::temp_dir().join(format!("koda-watch-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(root.join("p/status")).unwrap();
            fs::create_dir_all(root.join("p/subtasks/a")).unwrap();
            fs::write(root.join("p/graph.json"), "{}").unwrap();
            fs::write(root.join("p/subtasks/a/spec.md"), "spec").unwrap();
            let (to, sent, logged) = to();
            Stories {
                root,
                plans: Plans::default(),
                to,
                sent,
                logged,
            }
        }

        fn open(&self, ids: &[&str]) {
            self.open_with(ids, &[]);
        }

        /// With the journals of some showing.
        fn open_with(&self, ids: &[&str], journals: &[&str]) {
            let own = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect();
            self.plans
                .watch(&self.root, own(ids), own(journals), &self.to);
        }

        fn read(&self, since: Option<u64>) -> PlanFiles {
            self.plans.read(&self.root, "p", since, &self.to).unwrap()
        }

        /// Watched and read, with events from before that (macOS may tell of the folder's making) out of the way.
        fn opened(name: &str) -> Stories {
            let s = Stories::new(name);
            s.open(&["p"]);
            s.read(None);
            s.settle();
            s
        }

        fn settle(&self) {
            sleep(200);
            while self.sent.try_recv().is_ok() {}
        }

        fn path(&self, file: &str) -> PathBuf {
            self.root.join("p").join(file)
        }

        /// In place, as a shell or an editor may.
        fn write(&self, file: &str, text: &str) {
            fs::write(self.path(file), text).unwrap();
        }

        /// As the koda CLI and the app write: a temp file, then a rename.
        fn swap(&self, file: &str, text: &str) {
            let tmp = self.path(&format!("{file}.tmp-1"));
            fs::write(&tmp, text).unwrap();
            fs::rename(tmp, self.path(file)).unwrap();
        }

        fn files(&self) -> Arc<Mutex<Files>> {
            lock(&self.plans.0).watches["p"].files.clone()
        }

        /// The watch hears nothing any more.
        fn deafen(&self) {
            let deaf = notify::recommended_watcher(|_| {}).unwrap();
            lock(&self.plans.0).watches.get_mut("p").unwrap()._watcher = deaf;
        }

        /// The change a read found that no event told of was found long ago.
        fn found_long_ago(&self) {
            let files = self.files();
            let mut files = lock(&files);
            let (at, _) = files.untold.as_mut().unwrap();
            *at = at.checked_sub(LATE + Duration::from_secs(1)).unwrap();
        }

        /// The next event's files.
        fn next(&self) -> Vec<(String, Option<String>)> {
            let got = self.sent.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(!got.full);
            got.files.into_iter().collect()
        }

        fn quiet(&self) {
            let got = self.sent.recv_timeout(Duration::from_millis(400));
            assert!(got.is_err(), "{got:?}");
        }
    }

    impl Drop for Stories {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn sleep(ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }

    fn fifo(at: &Path) {
        use std::os::unix::ffi::OsStrExt;
        let at = std::ffi::CString::new(at.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(at.as_ptr(), 0o600) }, 0);
    }

    fn one(name: &str, text: Option<&str>) -> Vec<(String, Option<String>)> {
        vec![(name.into(), text.map(String::from))]
    }

    #[test]
    fn tells_what_was_written_renamed_in_and_deleted() {
        let s = Stories::opened("changes");
        s.write("memory.md", "by hand");
        assert_eq!(s.next(), one("memory.md", Some("by hand")));
        s.swap("graph.json", "{\"version\":1}");
        assert_eq!(s.next(), one("graph.json", Some("{\"version\":1}")));
        s.write("status/s1", "working 1");
        assert_eq!(s.next(), one("status/s1", Some("working 1")));
        fs::remove_file(s.root.join("p/status/s1")).unwrap();
        assert_eq!(s.next(), one("status/s1", None));
        // Not the window's, or no change.
        s.write("status/s1.inbox", "a token");
        s.write("plan.md", "x");
        s.write("memory.md", "by hand");
        s.quiet();
    }

    #[test]
    fn follows_subtask_folders_that_come_move_and_go() {
        let s = Stories::opened("folders");
        let sub = s.root.join("p/subtasks");
        // Made elsewhere and moved in: macOS tells only of the folder.
        fs::create_dir_all(s.root.join("new")).unwrap();
        fs::write(s.root.join("new/spec.md"), "b's").unwrap();
        fs::rename(s.root.join("new"), sub.join("b")).unwrap();
        assert_eq!(s.next(), one("subtasks/b/spec.md", Some("b's")));
        fs::create_dir_all(sub.join("_removed")).unwrap();
        fs::rename(sub.join("b"), sub.join("_removed/b")).unwrap();
        assert_eq!(s.next(), one("subtasks/b/spec.md", None));
        s.quiet();
    }

    #[test]
    fn a_burst_is_one_event() {
        let s = Stories::opened("burst");
        s.open_with(&["p"], &["p"]);
        let began = Instant::now();
        for i in 0..50 {
            s.swap("log.jsonl", &format!("{i}"));
            s.swap(&format!("status/s{}", i % 3), &format!("working {i}"));
        }
        // On a busy Mac the writing itself takes longer.
        let most = began.elapsed().as_millis() / AT_MOST.as_millis() + 2;
        let mut events = 0;
        let mut last = BTreeMap::new();
        while let Ok(got) = s.sent.recv_timeout(Duration::from_millis(500)) {
            events += 1;
            last.extend(got.files);
        }
        assert!((1..=most).contains(&events), "{events} events");
        assert_eq!(last["log.jsonl"].as_deref(), Some("49"));
        assert_eq!(last["status/s2"].as_deref(), Some("working 47"));
    }

    #[test]
    fn reads_everything_once_and_then_what_changed() {
        let s = Stories::opened("reads");
        let all = s.read(None);
        assert!(all.full);
        let names: Vec<_> = all.files.keys().map(String::as_str).collect();
        assert_eq!(names, ["graph.json", "subtasks/a/spec.md"]);
        let none = s.read(Some(all.seq));
        assert_eq!((none.full, none.files.len()), (false, 0));
        s.write("layout.json", "{}");
        fs::remove_file(s.root.join("p/graph.json")).unwrap();
        // Told by an event or not: an answer goes by the one before it.
        s.next();
        let some = s.read(Some(all.seq));
        assert_eq!(
            some.files.into_iter().collect::<Vec<_>>(),
            [one("graph.json", None), one("layout.json", Some("{}"))].concat()
        );
        // Closed and opened again, what changed meanwhile isn't known.
        s.open(&[]);
        s.open(&["p"]);
        assert!(s.read(Some(some.seq)).full);
    }

    #[test]
    fn a_status_emptied_to_be_written_keeps_what_it_said() {
        let s = Stories::opened("status");
        s.write("status/s1", "working 1");
        s.next();
        s.write("status/s1", "");
        s.quiet();
        s.write("status/s1", "done 2");
        assert_eq!(s.next(), one("status/s1", Some("done 2")));
    }

    #[test]
    fn closing_plans_leaves_no_watchers() {
        let s = Stories::new("close");
        fs::create_dir_all(s.root.join("q")).unwrap();
        s.open(&["p", "q", "gone"]);
        let files: Vec<_> = lock(&s.plans.0)
            .watches
            .values()
            .map(|w| Arc::downgrade(&w.files))
            .collect();
        assert_eq!(files.len(), 2);
        s.open(&["p"]);
        assert_eq!(lock(&s.plans.0).watches.len(), 1);
        s.open(&[]);
        // Each one's thread ends, and lets go of the files.
        let ended = || files.iter().all(|f| f.upgrade().is_none());
        let until = Instant::now() + Duration::from_secs(5);
        while !ended() && Instant::now() < until {
            sleep(10);
        }
        assert!(ended());
        s.write("memory.md", "x");
        s.quiet();
    }

    /// Ends the wait of whoever reads this fifo, also when a test fails; there may be none.
    struct LetGo<'a>(&'a Path);
    impl Drop for LetGo<'_> {
        fn drop(&mut self) {
            use std::os::unix::fs::OpenOptionsExt;
            let write = || {
                fs::OpenOptions::new()
                    .write(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(self.0)
            };
            // Open for a moment: a reader still waking up misses a writer that's gone at once. Fails once none reads.
            while let Ok(_writer) = write() {
                sleep(20);
            }
        }
    }

    /// A read of "p" that has read graph.json and waits in a later file, until it's let go.
    fn slow_read(s: &Stories, meanwhile: impl FnOnce()) -> PlanFiles {
        fs::create_dir_all(s.path("subtasks/z")).unwrap();
        let (inside, outside) = (s.path("subtasks/z/spec.md"), s.root.join("fifo"));
        fifo(&inside);
        std::thread::scope(|scope| {
            let (plans, root, to) = (&s.plans, &s.root, &s.to);
            let read = scope.spawn(move || plans.read(root, "p", None, to).unwrap());
            sleep(300);
            // Out of the way of other reads.
            fs::rename(&inside, &outside).unwrap();
            let let_go = LetGo(&outside);
            meanwhile();
            drop(let_go);
            read.join().unwrap()
        })
    }

    #[test]
    fn an_answer_from_before_the_watch_is_older_than_its_events() {
        let s = Stories::new("order");
        let mut told = None;
        let answer = slow_read(&s, || {
            s.open(&["p"]);
            s.settle();
            s.swap("graph.json", "newer");
            told = Some(s.sent.recv_timeout(Duration::from_secs(5)).unwrap());
        });
        let told = told.unwrap();
        assert_eq!(told.files["graph.json"].as_deref(), Some("newer"));
        assert_eq!(answer.files["graph.json"].as_deref(), Some("{}"));
        assert!(answer.seq < told.seq, "{} < {}", answer.seq, told.seq);
        // And the next one has everything.
        let next = s.read(Some(answer.seq));
        assert!(next.full && next.seq >= told.seq);
        assert_eq!(next.files["graph.json"].as_deref(), Some("newer"));
    }

    #[test]
    fn an_answer_from_a_watch_since_closed_is_older_than_the_new_ones_events() {
        let s = Stories::opened("reopened");
        let mut told = None;
        let answer = slow_read(&s, || {
            s.open(&[]);
            s.open(&["p"]);
            s.settle();
            s.swap("graph.json", "newer");
            told = Some(s.sent.recv_timeout(Duration::from_secs(5)).unwrap());
        });
        assert!(answer.seq < told.unwrap().seq);
        assert!(s.read(Some(answer.seq)).full);
    }

    #[test]
    fn a_read_finds_what_no_event_told() {
        let s = Stories::opened("read-first");
        let was = s.read(None).seq;
        s.swap("graph.json", "new");
        let got = s.read(Some(was));
        assert_eq!(got.files["graph.json"].as_deref(), Some("new"));
        // Its event finds nothing more; if it was first, it's from before the answer.
        while let Ok(told) = s.sent.recv_timeout(Duration::from_millis(400)) {
            assert!(told.seq <= got.seq, "{told:?}");
        }
        // That event came, so the watch is fine.
        assert!(!lock(&s.files()).look());
        assert!(lock(&s.files()).untold.is_none());
    }

    #[test]
    fn a_watch_that_hears_nothing_is_replaced() {
        let s = Stories::opened("deaf");
        let was = s.read(None).seq;
        let old = s.files();
        s.deafen();
        s.swap("graph.json", "1");
        assert_eq!(
            s.read(Some(was)).files["graph.json"].as_deref(),
            Some("1"),
            "a read finds it"
        );
        // Not at once: its event could be on its way.
        s.read(Some(was));
        assert!(Arc::ptr_eq(&old, &s.files()));
        assert!(s.logged.try_recv().is_err());
        s.found_long_ago();
        s.read(Some(was));
        assert!(!Arc::ptr_eq(&old, &s.files()));
        assert!(s.logged.try_recv().unwrap().contains("plan p: file events"));
        s.settle();
        s.swap("graph.json", "2");
        assert_eq!(s.next(), one("graph.json", Some("2")));
    }

    #[test]
    fn a_plan_that_cant_be_watched_is_said_once_and_tried_again() {
        let s = Stories::new("later");
        fs::rename(s.root.join("p"), s.root.join("away")).unwrap();
        // Not an id: left out, and the others are watched.
        s.open(&["p", "../x", ""]);
        s.read(None);
        s.read(None);
        assert!(s.logged.try_recv().unwrap().contains("plan p: not watched"));
        assert!(s.logged.try_recv().is_err());
        assert!(lock(&s.plans.0).watches.is_empty());
        fs::rename(s.root.join("away"), s.root.join("p")).unwrap();
        assert!(s.read(None).full);
        s.settle();
        s.swap("graph.json", "1");
        assert_eq!(s.next(), one("graph.json", Some("1")));
        // One that isn't open is only read.
        s.open(&[]);
        s.read(None);
        assert!(lock(&s.plans.0).watches.is_empty());
    }

    #[test]
    fn only_plans_are_read() {
        let s = Stories::new("ids");
        for id in ["../p", "", "p/status", "."] {
            assert!(s.plans.read(&s.root, id, None, &s.to).is_err(), "{id}");
        }
    }

    #[test]
    fn opening_another_plan_leaves_the_first_ones_watch() {
        let s = Stories::opened("two");
        fs::create_dir_all(s.root.join("q")).unwrap();
        let (was, files) = (s.read(None).seq, s.files());
        s.open(&["p", "q"]);
        assert!(Arc::ptr_eq(&files, &s.files()));
        assert!(!s.read(Some(was)).full);
        s.settle();
        fs::write(s.root.join("q/memory.md"), "q's").unwrap();
        let told = s.sent.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((told.id.as_str(), told.files.len()), ("q", 1));
    }

    #[test]
    fn every_shown_file_is_followed_and_read() {
        let s = Stories::opened("shown");
        s.open_with(&["p"], &["p"]);
        s.read(None);
        fs::remove_file(s.path("graph.json")).unwrap();
        s.next();
        let shown = [
            "graph.json",
            "layout.json",
            "log.jsonl",
            "memory.md",
            "sessions.json",
            "status/s1",
            "story.json",
            "subtasks/a/memory.md",
            "subtasks/a/spec.md",
        ];
        for file in shown {
            s.swap(file, &format!("{file}'s"));
            assert_eq!(s.next(), one(file, Some(&format!("{file}'s"))));
        }
        for file in ["status/s1.inbox", "status/s1.primed", "archive.md"] {
            s.write(file, "not shown");
        }
        s.write("subtasks/a/notes.md", "not shown");
        s.quiet();
        let read = |s: &Stories| s.read(None).files.into_keys().collect::<Vec<_>>();
        assert_eq!(read(&s), shown);
        fs::remove_file(s.path("story.json")).unwrap();
        s.next();
        assert_eq!(read(&s).len(), shown.len() - 1);
        // Not watched, the same.
        s.open_with(&[], &["p"]);
        assert_eq!(read(&s).len(), shown.len() - 1);
    }

    #[test]
    fn the_journal_is_sent_only_while_asked_for() {
        let s = Stories::new("journal");
        s.write(JOURNAL, "1");
        s.open(&["p"]);
        let was = s.read(None);
        assert!(!was.files.contains_key(JOURNAL));
        s.settle();
        s.swap(JOURNAL, "1 2");
        s.quiet();
        assert!(s.read(Some(was.seq)).files.is_empty());
        // Other files' changes come without it.
        s.swap(JOURNAL, "1 2 3");
        s.swap("memory.md", "m");
        assert_eq!(s.next(), one("memory.md", Some("m")));

        // Asked for: with the next read, then as it changes. The watch stays.
        let watch = s.files();
        let was = s.read(None);
        s.open_with(&["p"], &["p"]);
        let got = s.read(Some(was.seq));
        assert!(!got.full);
        assert_eq!(
            got.files.into_iter().collect::<Vec<_>>(),
            one(JOURNAL, Some("1 2 3"))
        );
        assert!(s.read(Some(got.seq)).files.is_empty());
        s.swap(JOURNAL, "4");
        assert_eq!(s.next(), one(JOURNAL, Some("4")));
        assert!(Arc::ptr_eq(&watch, &s.files()));

        // Not any more.
        s.open(&["p"]);
        s.swap(JOURNAL, "5");
        s.quiet();
        let was = s.read(None);
        assert!(!was.files.contains_key(JOURNAL));
        // Asked for again, it's sent though it says what it said when it last was.
        s.swap(JOURNAL, "4");
        s.quiet();
        s.open_with(&["p"], &["p"]);
        assert_eq!(s.read(Some(was.seq)).files[JOURNAL].as_deref(), Some("4"));
    }

    #[test]
    fn a_journal_just_asked_for_doesnt_make_the_watch_look_deaf() {
        let s = Stories::opened("journal-asked");
        s.write(JOURNAL, "1");
        s.quiet();
        s.open_with(&["p"], &["p"]);
        assert!(s.read(None).files.contains_key(JOURNAL));
        assert!(lock(&s.files()).untold.is_none());
        // A change to it that no event tells of does.
        s.deafen();
        s.write(JOURNAL, "2");
        s.read(None);
        assert!(lock(&s.files()).untold.is_some());
        // The watch that replaces it sends the journal too.
        s.found_long_ago();
        s.read(None);
        s.settle();
        s.swap(JOURNAL, "3");
        assert_eq!(s.next(), one(JOURNAL, Some("3")));
    }

    #[test]
    fn a_plan_without_a_journal_says_so_when_asked() {
        let s = Stories::opened("no-journal");
        let was = s.read(None);
        s.open_with(&["p"], &["p"]);
        let got = s.read(Some(was.seq));
        assert_eq!(
            got.files.into_iter().collect::<Vec<_>>(),
            one(JOURNAL, None)
        );
        assert_eq!(s.read(None).files.get(JOURNAL), Some(&None));
        s.swap(JOURNAL, "1");
        assert_eq!(s.next(), one(JOURNAL, Some("1")));
    }

    #[test]
    fn asking_for_a_journal_doesnt_wait_for_a_slow_read() {
        let s = Stories::opened("journal-slow");
        slow_read(&s, || {
            let began = Instant::now();
            s.open_with(&["p"], &["p"]);
            s.open(&["p"]);
            assert!(began.elapsed() < Duration::from_millis(200));
        });
    }

    #[test]
    fn unreadable_keeps_its_text() {
        use std::os::unix::fs::PermissionsExt;
        let s = Stories::opened("unreadable");
        s.write("memory.md", "one");
        s.next();
        let mode = |m| fs::set_permissions(s.path("memory.md"), fs::Permissions::from_mode(m));
        mode(0o000).unwrap();
        assert_eq!(s.read(None).files["memory.md"].as_deref(), Some("one"));
        s.quiet();
        mode(0o600).unwrap();
        fs::write(s.path("memory.md"), b"caf\xff").unwrap();
        assert_eq!(s.next(), one("memory.md", Some("caf\u{fffd}")));
        // Only a status that's empty is about to be written.
        s.write("memory.md", "");
        assert_eq!(s.next(), one("memory.md", Some("")));
    }

    #[test]
    fn a_status_folder_moved_in_is_read() {
        let s = Stories::opened("status-folder");
        fs::remove_dir(s.path("status")).unwrap();
        fs::create_dir_all(s.root.join("new")).unwrap();
        fs::write(s.root.join("new/s1"), "working 1").unwrap();
        fs::rename(s.root.join("new"), s.path("status")).unwrap();
        assert_eq!(s.next(), one("status/s1", Some("working 1")));
    }

    #[test]
    fn a_plan_whose_folder_is_away_stays_as_it_was() {
        let s = Stories::opened("away");
        let was = s.read(None);
        let away = s.root.join("away");
        fs::rename(s.root.join("p"), &away).unwrap();
        s.quiet();
        assert_eq!(s.read(None).files, was.files);
        fs::write(away.join("graph.json"), "while away").unwrap();
        fs::rename(&away, s.root.join("p")).unwrap();
        assert_eq!(s.next(), one("graph.json", Some("while away")));
        s.swap("graph.json", "back");
        assert_eq!(s.next(), one("graph.json", Some("back")));
        // Deleted and made again.
        fs::remove_dir_all(s.root.join("p")).unwrap();
        s.settle();
        fs::create_dir_all(s.root.join("p")).unwrap();
        s.write("memory.md", "new");
        let until = Instant::now() + Duration::from_secs(5);
        let mut told = BTreeMap::new();
        while !(told.contains_key("memory.md") && told.contains_key("subtasks/a/spec.md"))
            && Instant::now() < until
        {
            if let Ok(got) = s.sent.recv_timeout(Duration::from_millis(100)) {
                told.extend(got.files);
            }
        }
        assert_eq!(told["memory.md"].as_deref(), Some("new"));
        assert_eq!(told["subtasks/a/spec.md"], None);
    }

    #[test]
    fn a_data_folder_that_points_elsewhere_is_watched_there() {
        let s = Stories::new("link");
        fs::rename(s.root.join("p"), s.root.join("one")).unwrap();
        fs::create_dir_all(s.root.join("two")).unwrap();
        fs::write(s.root.join("two/graph.json"), "two's").unwrap();
        let point = |to: &str| {
            let _ = fs::remove_file(s.root.join("p"));
            std::os::unix::fs::symlink(s.root.join(to), s.root.join("p")).unwrap();
        };
        point("one");
        s.open(&["p"]);
        let was = s.read(None);
        assert_eq!(was.files["graph.json"].as_deref(), Some("{}"));
        point("two");
        let now = s.read(Some(was.seq));
        assert!(now.full);
        assert_eq!(now.files["graph.json"].as_deref(), Some("two's"));
        s.settle();
        s.swap("graph.json", "two's, changed");
        assert_eq!(s.next(), one("graph.json", Some("two's, changed")));
    }

    /// `follow` with events made by hand.
    fn by_hand(name: &str, test: impl FnOnce(&Stories, Sender<Event>, &Receiver<PlanFiles>)) {
        let s = Stories::new(name);
        let dir = s.root.join("p");
        let files = Mutex::new(Files::new("p", dir.clone(), true));
        lock(&files).read_all();
        let (to, sent, _logged) = to();
        let (tx, rx) = channel();
        std::thread::scope(|scope| {
            let (dir, files, to) = (&dir, &files, &to);
            scope.spawn(move || follow(&rx, dir, files, to));
            test(&s, tx, &sent);
        });
    }
    type Event = notify::Result<notify::Event>;

    #[test]
    fn when_macos_dropped_events_everything_is_read() {
        by_hand("dropped", |s, tx, sent| {
            let dropped = notify::Event::new(notify::EventKind::Other)
                .add_path("/".into())
                .set_flag(notify::event::Flag::Rescan);
            for (i, event) in [Ok(dropped), Err(notify::Error::generic("x"))]
                .into_iter()
                .enumerate()
            {
                s.write("graph.json", &format!("{i}"));
                s.write("subtasks/a/memory.md", &format!("{i}"));
                tx.send(event).unwrap();
                let got = sent.recv_timeout(Duration::from_secs(5)).unwrap();
                assert_eq!(got.files.len(), 2, "{got:?}");
            }
        });
    }

    #[test]
    fn a_burst_that_goes_on_is_told_as_it_goes() {
        by_hand("long-burst", |s, tx, sent| {
            let began = Instant::now();
            let (mut events, mut first) = (0, None);
            for i in 0..60 {
                s.write("log.jsonl", &format!("{i}"));
                let event = notify::Event::new(notify::EventKind::Any);
                tx.send(Ok(event.add_path(s.path("log.jsonl")))).unwrap();
                sleep(10);
                while sent.try_recv().is_ok() {
                    events += 1;
                    first.get_or_insert(began.elapsed());
                }
            }
            assert!(first.unwrap() < Duration::from_millis(400), "{first:?}");
            assert!(events > 1, "{events}");
        });
    }

    #[test]
    fn events_waiting_dont_put_off_telling() {
        by_hand("queued", |s, tx, sent| {
            s.write("log.jsonl", "1");
            // Events faster than they're taken in, for a second.
            let until = Instant::now() + Duration::from_secs(1);
            let path = s.path("log.jsonl");
            let mut told = false;
            while Instant::now() < until && !told {
                for _ in 0..200 {
                    let event = notify::Event::new(notify::EventKind::Any);
                    tx.send(Ok(event.add_path(path.clone()))).unwrap();
                }
                told = sent.try_recv().is_ok();
            }
            assert!(told);
        });
    }

    #[test]
    fn a_file_gone_before_the_first_read_is_told() {
        let s = Stories::new("early");
        s.open(&["p"]);
        s.settle();
        fs::remove_file(s.path("graph.json")).unwrap();
        assert_eq!(s.next(), one("graph.json", None));
    }

    #[test]
    fn the_window_gets_what_it_expects() {
        // src/lib/planContract.test.ts reads the same file.
        const FIXTURE: &str = include_str!("../../src/lib/planFiles.fixture.json");
        let expected: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let files = [("memory.md", Some("It's \"here\"\n")), ("status/s1", None)];
        let payload = PlanFiles {
            id: "p".into(),
            seq: 7,
            full: false,
            files: files.map(|(f, t)| (f.into(), t.map(String::from))).into(),
        };
        assert_eq!(
            serde_json::json!({ "event": EVENT, "payload": payload }),
            expected
        );
    }
}
