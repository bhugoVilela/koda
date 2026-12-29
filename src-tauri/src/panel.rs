//! The side panel: native webviews inside the main window that show web
//! pages. The React app reserves the space and reports its bounds; this module
//! places the webview there.
//!
//! Each site has its own webview. GitHub's goes to whichever PR page is opened.
//! Jira's keeps its place: hiding it and showing it again leaves it where the
//! user left it. The web one shows any other page opened from a terminal link;
//! links in it, new-window ones included, stay in it. Sign-in popups (Google,
//! Apple, Microsoft, Atlassian, GitHub) are the exception: they open in a real
//! window of their own, so they can report back to the page that opened them.
//! Every panel says it is Safari, since Google won't sign in from a bare WebKit.
//!
//! A webview going to a new page stays hidden until that page has started to
//! draw, so the previous page never flashes; the app shows a spinner under it
//! meanwhile.
//!
//! A hidden webview is suspended, so its page uses no CPU. One that stays
//! hidden for `UNLOAD_AFTER` is closed to give its memory back; its address is
//! kept, so showing it again opens the same page.
//!
//! Browser tabs (pages moved from the panel into the app's tab bar) are the
//! same kind of webview, one per tab, keyed by the tab's id: like the web one,
//! links in them stay in them. Closing the tab closes its webview.
//!
//! Panel pages load remote content and are granted no capabilities, so they
//! cannot call any app command.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowFeatures, NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, Url, Webview, WebviewBuilder,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

#[cfg(target_os = "macos")]
use crate::panel_drags;
use crate::{APP_WEBVIEW, ensure_app, panel_history};

const UNLOAD_AFTER: Duration = Duration::from_secs(15 * 60);
/// After the new page commits, how long to let it draw before revealing it.
const REVEAL_AFTER_COMMIT: Duration = Duration::from_millis(350);
/// Reveal anyway if the page never reports loading (it failed, or is slow).
const REVEAL_AT_THE_LATEST: Duration = Duration::from_secs(8);

/// What the panel's webviews say they are: Safari. WebKit's own user agent has
/// no Safari version in it, and Google refuses to sign in from it ("this
/// browser or app may not be secure").
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";

/// Sign-in pages that sites open in a popup ("Continue with Google").
fn is_sign_in(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("");
    matches!(
        host,
        "accounts.google.com"
            | "appleid.apple.com"
            | "login.microsoftonline.com"
            | "id.atlassian.com"
            | "auth.atlassian.com"
    ) || (host == "github.com" && url.path().starts_with("/login"))
}

static SIGN_IN_POPUPS: AtomicU32 = AtomicU32::new(0);

/// A real window for a sign-in popup, so the popup can report back to the page
/// that opened it (`window.opener`). Loaded in the panel instead, the sign-in
/// has nowhere to return to. Like the panels, it is granted no capabilities.
fn sign_in_popup(app: &AppHandle, url: &Url, features: NewWindowFeatures) -> Option<WebviewWindow> {
    let n = SIGN_IN_POPUPS.fetch_add(1, Ordering::Relaxed);
    WebviewWindowBuilder::new(
        app,
        format!("sign-in-{n}"),
        WebviewUrl::External("about:blank".parse().ok()?),
    )
    .window_features(features)
    .user_agent(USER_AGENT)
    .title(url.host_str().unwrap_or("Sign in"))
    .build()
    .ok()
}

#[derive(serde::Deserialize, serde::Serialize, Clone, Copy, PartialEq, Eq, Hash, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Site {
    Github,
    Jira,
    /// Any other page: one at a time, opened from a link in a terminal.
    Web,
}

impl Site {
    fn label(self) -> &'static str {
        match self {
            Site::Github => "panel",
            Site::Jira => "jira",
            Site::Web => "web",
        }
    }
}

/// A webview this module manages: a side panel site's, or a browser tab's.
/// From the app it's `"github"` (a site) or `{ "tab": "<id>" }`.
#[derive(serde::Deserialize, serde::Serialize, Clone, PartialEq, Eq, Hash, Debug)]
#[serde(untagged)]
pub enum Pane {
    Site(Site),
    /// A browser tab in the app's tab bar, by its id.
    Tab {
        tab: String,
    },
}

impl Pane {
    fn label(&self) -> String {
        match self {
            Pane::Site(site) => site.label().into(),
            Pane::Tab { tab } => format!("tab-{tab}"),
        }
    }

    /// The web view and browser tabs are any page: they take http too, and a
    /// link that asks for a new window opens in them.
    fn any_page(&self) -> bool {
        matches!(self, Pane::Site(Site::Web) | Pane::Tab { .. })
    }

    /// A tab's id becomes part of a webview label: letters, digits and dashes only.
    fn checked(self) -> Result<Self, String> {
        if let Pane::Tab { tab } = &self {
            let ok = !tab.is_empty()
                && tab.len() <= 40
                && tab.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
            if !ok {
                return Err(format!("bad tab id {tab}"));
            }
        }
        Ok(self)
    }
}

/// The page a panel webview finished loading, for the app's header.
#[derive(serde::Serialize, Clone)]
struct PanelPage {
    site: Pane,
    url: String,
}

/// A panel webview's page title changed, for a browser tab's label.
#[derive(serde::Serialize, Clone)]
struct PanelTitle {
    site: Pane,
    title: String,
}

#[derive(Default)]
struct Slot {
    /// Bumped on every show and hide, so an unload scheduled by a hide is
    /// dropped when the webview is shown again before it fires.
    generation: u64,
    /// Where an unloaded webview was, to reopen it there.
    resume: Option<Url>,
    /// Shown, but kept hidden until its new page loads.
    revealing: bool,
}

#[derive(Default)]
pub struct Panels(Mutex<HashMap<Pane, Slot>>);

/// GitHub and Jira only take https pages; the web view and tabs take http too.
fn parse_url(pane: &Pane, url: &str) -> Result<Url, String> {
    let parsed: Url = url.parse().map_err(|e| format!("bad url {url}: {e}"))?;
    let allowed = if pane.any_page() {
        matches!(parsed.scheme(), "https" | "http")
    } else {
        parsed.scheme() == "https"
    };
    if !allowed {
        return Err(format!("this page can't open in the panel: {url}"));
    }
    Ok(parsed)
}

/// Bounds reported by the page, in the page's CSS pixels.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    /// `window.innerHeight` of the app page.
    viewport_height: f64,
}

/// Convert page coordinates to window coordinates.
///
/// On macOS the app webview fills the whole window, title bar included, and
/// WebKit insets the page below the title bar. Page y = 0 is therefore lower
/// than window y = 0 by the difference between the webview's height and the
/// page's viewport height.
fn to_window(app: &AppHandle, r: &PageRect) -> (LogicalPosition<f64>, LogicalSize<f64>) {
    let inset = app
        .get_webview(APP_WEBVIEW)
        .and_then(|w| {
            let scale = w.window().scale_factor().ok()?;
            let bounds = w.bounds().ok()?;
            Some(bounds.size.to_logical::<f64>(scale).height - r.viewport_height)
        })
        .unwrap_or(0.0)
        .max(0.0);
    (
        LogicalPosition::new(r.x, r.y + inset),
        LogicalSize::new(r.width.max(1.0), r.height.max(1.0)),
    )
}

/// Keep a site's webview hidden until its new page loads; returns the
/// generation to reveal it at.
fn hold(app: &AppHandle, pane: &Pane) -> u64 {
    let generation = {
        let panels = app.state::<Panels>();
        let mut slots = panels.0.lock().unwrap();
        let slot = slots.entry(pane.clone()).or_default();
        slot.revealing = true;
        slot.generation
    };
    reveal_later(app.clone(), pane.clone(), generation, REVEAL_AT_THE_LATEST);
    generation
}

/// Show the webview, unless it was hidden or shown again since `generation`.
fn reveal(app: &AppHandle, pane: &Pane, generation: u64) {
    let due = {
        let panels = app.state::<Panels>();
        let mut slots = panels.0.lock().unwrap();
        let Some(slot) = slots.get_mut(pane) else {
            return;
        };
        let due = slot.revealing && slot.generation == generation;
        if due {
            slot.revealing = false;
        }
        due
    };
    if due && let Some(panel) = app.get_webview(&pane.label()) {
        let _ = panel.show();
    }
}

fn reveal_later(app: AppHandle, pane: Pane, generation: u64, after: Duration) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(after).await;
        reveal(&app, &pane, generation);
    });
}

/// Page load events from a site's webview: reveal a held webview once its
/// page has had a moment to draw, or has finished loading, and tell the app
/// which page it's on.
fn on_page_load(app: &AppHandle, pane: &Pane, event: PageLoadEvent, url: &Url) {
    if event == PageLoadEvent::Started {
        panel_history::page_started(app, pane);
    }
    if event == PageLoadEvent::Finished {
        let page = PanelPage {
            site: pane.clone(),
            url: url.to_string(),
        };
        let _ = app.emit_to(APP_WEBVIEW, "panel-page", page);
    }
    let generation = {
        let panels = app.state::<Panels>();
        let slots = panels.0.lock().unwrap();
        match slots.get(pane) {
            Some(slot) if slot.revealing => slot.generation,
            _ => return,
        }
    };
    let after = match event {
        PageLoadEvent::Started => REVEAL_AFTER_COMMIT,
        PageLoadEvent::Finished => Duration::ZERO,
    };
    reveal_later(app.clone(), pane.clone(), generation, after);
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.origin() == b.origin()
}

/// Whether a webview on `at` stays there when shown for `url` (see `panel_show`).
fn stays_at(pane: &Pane, keep_place: bool, at: &Url, url: &Url) -> bool {
    match pane {
        Pane::Tab { .. } => true,
        Pane::Site(Site::Web) => keep_place,
        Pane::Site(_) => keep_place && same_origin(at, url),
    }
}

/// What Tauri has no option for: a hidden page takes no drags (`panel_drags`),
/// and pinch to zoom, two-finger double-tap to zoom, and scrolling around the
/// zoomed page, as in Safari, which WebKit has off.
fn set_up_view(panel: &Webview) -> Result<(), String> {
    panel
        .with_webview(|platform| {
            #[cfg(target_os = "macos")]
            // SAFETY: on macOS `inner` is this webview's WKWebView, alive for this
            // call, and Tauri runs the closure on the main thread.
            unsafe {
                let view: &objc2_web_kit::WKWebView = &*platform.inner().cast();
                view.setAllowsMagnification(true);
                panel_drags::skip_hidden(view);
            }
        })
        .map_err(|e| e.to_string())
}

/// Show a site's or tab's webview over `rect`.
///
/// With `keep_place`, a webview that exists, or was unloaded, stays on the
/// page it was on, as long as that page is on the same site as `url` (the
/// configured board may have changed). Otherwise it goes to `url`. The web
/// view is any page, so with `keep_place` it stays on another site too; a
/// browser tab always stays where it was: it goes wherever its links take it.
#[tauri::command]
pub async fn panel_show(
    app: AppHandle,
    webview: Webview,
    panels: State<'_, Panels>,
    site: Pane,
    url: String,
    rect: PageRect,
    keep_place: bool,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let pane = site.checked()?;
    let url = parse_url(&pane, &url)?;
    let resume = {
        let mut slots = panels.0.lock().unwrap();
        let slot = slots.entry(pane.clone()).or_default();
        slot.generation += 1;
        slot.revealing = false;
        slot.resume.take()
    };
    let stays = |at: &Url| stays_at(&pane, keep_place, at, &url);
    let (position, size) = to_window(&app, &rect);
    if let Some(panel) = app.get_webview(&pane.label()) {
        let current = panel.url().ok();
        let stay = current.as_ref().is_some_and(stays);
        let navigating = !stay && current.as_ref() != Some(&url);
        panel.set_position(position).map_err(|e| e.to_string())?;
        panel.set_size(size).map_err(|e| e.to_string())?;
        if navigating {
            // Hidden until the new page draws, so the old one doesn't flash.
            panel.hide().map_err(|e| e.to_string())?;
            hold(&app, &pane);
            panel_history::first_is_next(&app, &pane);
            panel.navigate(url).map_err(|e| e.to_string())?;
        } else {
            if stay {
                panel_history::report(&app, &pane);
            } else {
                panel_history::first_is_current(&app, &pane);
            }
            panel.show().map_err(|e| e.to_string())?;
        }
    } else {
        let start = match resume {
            Some(r) if stays(&r) => r,
            _ => url,
        };
        let popup_app = app.clone();
        let title_app = app.clone();
        let (load_pane, popup_pane, title_pane) = (pane.clone(), pane.clone(), pane.clone());
        let builder = WebviewBuilder::new(pane.label(), WebviewUrl::External(start))
            .background_throttling(BackgroundThrottlingPolicy::Suspend)
            .user_agent(USER_AGENT)
            // Tauri's handler takes every drag for itself (for dropping files on the
            // app), so the site's own drag and drop, like moving Jira cards, never ran.
            .disable_drag_drop_handler()
            .on_page_load(move |wv, payload| {
                on_page_load(wv.app_handle(), &load_pane, payload.event(), payload.url())
            })
            .on_document_title_changed(move |_, title| {
                let page = PanelTitle {
                    site: title_pane.clone(),
                    title,
                };
                let _ = title_app.emit_to(APP_WEBVIEW, "panel-title", page);
            })
            .on_new_window(move |url, features| {
                if is_sign_in(&url) {
                    return match sign_in_popup(&popup_app, &url, features) {
                        Some(window) => NewWindowResponse::Create { window },
                        None => NewWindowResponse::Deny,
                    };
                }
                // The web view and tabs are one page: a link that asks for a new window opens in it.
                if popup_pane.any_page() && matches!(url.scheme(), "https" | "http") {
                    let app = popup_app.clone();
                    let label = popup_pane.label();
                    tauri::async_runtime::spawn(async move {
                        if let Some(panel) = app.get_webview(&label) {
                            let _ = panel.navigate(url);
                        }
                    });
                }
                NewWindowResponse::Deny
            });
        let created = webview
            .window()
            .add_child(builder, position, size)
            .map_err(|e| e.to_string())?;
        set_up_view(&created)?;
        panel_history::watch(&app, &created, &pane)?;
        // A new webview is blank until its first page draws; hold it too.
        created.hide().map_err(|e| e.to_string())?;
        hold(&app, &pane);
    }
    Ok(())
}

/// Send a site's webview to `url` without moving or showing it.
#[tauri::command]
pub async fn panel_navigate(
    app: AppHandle,
    webview: Webview,
    site: Pane,
    url: String,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let pane = site.checked()?;
    let url = parse_url(&pane, &url)?;
    if let Some(panel) = app.get_webview(&pane.label()) {
        panel.navigate(url).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn panel_bounds(
    app: AppHandle,
    webview: Webview,
    site: Pane,
    rect: PageRect,
) -> Result<(), String> {
    ensure_app(&webview)?;
    if let Some(panel) = app.get_webview(&site.checked()?.label()) {
        let (position, size) = to_window(&app, &rect);
        panel.set_position(position).map_err(|e| e.to_string())?;
        panel.set_size(size).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Hide a site's webview, and unload it if it's still hidden after `UNLOAD_AFTER`.
#[tauri::command]
pub async fn panel_hide(
    app: AppHandle,
    webview: Webview,
    panels: State<'_, Panels>,
    site: Pane,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let pane = site.checked()?;
    let Some(panel) = app.get_webview(&pane.label()) else {
        return Ok(());
    };
    panel.hide().map_err(|e| e.to_string())?;
    let generation = {
        let mut slots = panels.0.lock().unwrap();
        let slot = slots.entry(pane.clone()).or_default();
        slot.generation += 1;
        slot.revealing = false;
        slot.generation
    };
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(UNLOAD_AFTER).await;
        let panels = app.state::<Panels>();
        let mut slots = panels.0.lock().unwrap();
        // Closed meanwhile (a browser tab): nothing to unload.
        let Some(slot) = slots.get_mut(&pane) else {
            return;
        };
        if slot.generation != generation {
            return;
        }
        if let Some(panel) = app.get_webview(&pane.label()) {
            slot.resume = panel.url().ok();
            panel_history::forget(&app, &pane);
            let _ = panel.close();
        }
    });
    Ok(())
}

/// Close a browser tab's webview for good, forgetting where it was.
#[tauri::command]
pub async fn panel_close(
    app: AppHandle,
    webview: Webview,
    panels: State<'_, Panels>,
    site: Pane,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let pane = site.checked()?;
    panels.0.lock().unwrap().remove(&pane);
    if let Some(panel) = app.get_webview(&pane.label()) {
        panel_history::forget(&app, &pane);
        panel.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn panel_reload(app: AppHandle, webview: Webview, site: Pane) -> Result<(), String> {
    ensure_app(&webview)?;
    if let Some(panel) = app.get_webview(&site.checked()?.label()) {
        panel.reload().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Back (-1) or forward (1) in a webview's history. Back stops at the page the
/// panel opened in it (see `panel_history`).
#[tauri::command]
pub async fn panel_go(
    app: AppHandle,
    webview: Webview,
    site: Pane,
    delta: i32,
) -> Result<(), String> {
    ensure_app(&webview)?;
    panel_history::go(&app, &site.checked()?, delta)
}

/// The page a site's webview is on, or where it was when it was unloaded.
#[tauri::command]
pub async fn panel_url(
    app: AppHandle,
    webview: Webview,
    panels: State<'_, Panels>,
    site: Pane,
) -> Result<Option<String>, String> {
    ensure_app(&webview)?;
    let pane = site.checked()?;
    let live = app.get_webview(&pane.label()).and_then(|p| p.url().ok());
    let url = live.or_else(|| {
        let slots = panels.0.lock().unwrap();
        slots.get(&pane).and_then(|s| s.resume.clone())
    });
    Ok(url.map(|u| u.to_string()))
}

/// Whether the GitHub panel's browser session is signed in to github.com,
/// from GitHub's own `logged_in` cookie. `None` until the panel exists.
#[tauri::command]
pub async fn panel_signed_in(app: AppHandle, webview: Webview) -> Result<Option<bool>, String> {
    ensure_app(&webview)?;
    let Some(panel) = app.get_webview(Site::Github.label()) else {
        return Ok(None);
    };
    let cookies = panel
        .cookies_for_url("https://github.com/".parse().expect("static url"))
        .map_err(|e| e.to_string())?;
    Ok(Some(
        cookies
            .iter()
            .any(|c| c.name() == "logged_in" && c.value() == "yes"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_sign_in_pages() {
        let yes = |u: &str| is_sign_in(&Url::parse(u).unwrap());
        assert!(yes(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=x"
        ));
        assert!(yes("https://github.com/login/oauth/authorize?client_id=x"));
        assert!(yes("https://id.atlassian.com/login"));
        assert!(!yes("https://github.com/acme/api/pull/1"));
        assert!(!yes("https://claude.ai/artifact/abc"));
        assert!(!yes("https://www.google.com/search?q=x"));
    }

    #[test]
    fn reads_sites_and_tabs() {
        let pane = |j: &str| serde_json::from_str::<Pane>(j).unwrap();
        assert_eq!(pane(r#""jira""#), Pane::Site(Site::Jira));
        assert_eq!(pane(r#"{"tab":"b-1x"}"#), Pane::Tab { tab: "b-1x".into() });
        assert_eq!(pane(r#"{"tab":"b-1x"}"#).label(), "tab-b-1x");
        assert_eq!(
            serde_json::to_string(&Pane::Site(Site::Github)).unwrap(),
            r#""github""#
        );
    }

    #[test]
    fn tab_ids_are_plain() {
        let tab = |t: &str| Pane::Tab { tab: t.into() }.checked().is_ok();
        assert!(tab("b-m1x2y3-ab12"));
        assert!(!tab(""));
        assert!(!tab("../x"));
        assert!(!tab("a b"));
    }

    #[test]
    fn stays_on_its_page() {
        let url = |u: &str| Url::parse(u).unwrap();
        let (a, b) = (url("https://a.com/x"), url("https://b.com/"));
        let stays = |pane: &Pane, keep: bool| stays_at(pane, keep, &a, &b);
        assert!(stays(&Pane::Tab { tab: "x".into() }, false));
        // The web view goes from site to site; Jira's board may have changed.
        assert!(stays(&Pane::Site(Site::Web), true));
        assert!(!stays(&Pane::Site(Site::Web), false));
        assert!(!stays(&Pane::Site(Site::Jira), true));
        assert!(stays_at(
            &Pane::Site(Site::Jira),
            true,
            &a,
            &url("https://a.com/y")
        ));
    }

    #[test]
    fn tabs_take_any_page() {
        let tab = Pane::Tab { tab: "x".into() };
        assert!(parse_url(&tab, "http://localhost:3000/").is_ok());
        assert!(parse_url(&Pane::Site(Site::Github), "http://github.com/").is_err());
        assert!(parse_url(&tab, "file:///etc/passwd").is_err());
    }
}
