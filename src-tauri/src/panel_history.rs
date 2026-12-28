//! Where the panel's webviews can go back and forward to, told to the app as
//! it changes (`panel-history`), so its buttons know when there's somewhere to
//! go.
//!
//! A site's webview outlives the pages the panel opens in it: a PR opened from
//! a review may land in a webview that still has another PR's pages behind it.
//! So each webview has a first page, the one the panel last opened in it, and
//! Back stops there.
//!
//! Sites that move by `pushState` (GitHub, Jira) load no page, so this watches
//! WebKit's own `URL`, `canGoBack` and `canGoForward`, which follow those too.

use tauri::{AppHandle, Webview};

use crate::panel::Pane;

/// Where a webview can go, for the app's Back and Forward buttons.
#[derive(serde::Serialize, Clone)]
struct PanelHistory {
    site: Pane,
    back: bool,
    forward: bool,
}

/// Whether Back stays within the pages opened from the webview's first page.
/// `first`: where that page is from the current one (0 is the current page,
/// 1 the next one), or `None` when it's behind it or dropped from the list.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn can_go_back(has_back: bool, first: Option<usize>) -> bool {
    has_back && first.is_none()
}

#[cfg(target_os = "macos")]
pub use mac::{first_is_current, first_is_next, forget, go, page_started, report, watch};

#[cfg(target_os = "macos")]
mod mac {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr::null_mut;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject};
    use objc2::{AllocAnyThread, DefinedClass, define_class, msg_send};
    use objc2_foundation::{
        NSDictionary, NSKeyValueChangeKey, NSKeyValueObservingOptions,
        NSObjectNSKeyValueObserverRegistration, NSObjectProtocol, NSString, ns_string,
    };
    use objc2_web_kit::{WKBackForwardListItem, WKWebView};
    use tauri::Emitter;

    use super::*;
    use crate::APP_WEBVIEW;

    struct Watched {
        observer: Retained<HistoryObserver>,
        /// `None` until the page being opened starts.
        first: Option<Retained<WKBackForwardListItem>>,
    }

    thread_local! {
        /// Only used on the main thread, where WebKit's objects live.
        static WATCHED: RefCell<HashMap<Pane, Watched>> = RefCell::default();
    }

    struct Ivars {
        view: Retained<WKWebView>,
        changed: Box<dyn Fn()>,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements.
        #[unsafe(super(NSObject))]
        #[ivars = Ivars]
        struct HistoryObserver;

        impl HistoryObserver {
            // SAFETY: the signature is NSKeyValueObserving's.
            #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
            fn observe_value(
                &self,
                _key_path: Option<&NSString>,
                _object: Option<&AnyObject>,
                _change: Option<&NSDictionary<NSKeyValueChangeKey, AnyObject>>,
                _context: *mut c_void,
            ) {
                (self.ivars().changed)();
            }
        }

        unsafe impl NSObjectProtocol for HistoryObserver {}
    );

    fn key_paths() -> [&'static NSString; 3] {
        [
            ns_string!("URL"),
            ns_string!("canGoBack"),
            ns_string!("canGoForward"),
        ]
    }

    impl HistoryObserver {
        fn new(view: Retained<WKWebView>, changed: Box<dyn Fn()>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(Ivars { view, changed });
            // SAFETY: NSObject's init; the observer is removed when dropped, and
            // it keeps the view alive until then.
            unsafe {
                let this: Retained<Self> = msg_send![super(this), init];
                for key in key_paths() {
                    this.ivars().view.addObserver_forKeyPath_options_context(
                        &this,
                        key,
                        NSKeyValueObservingOptions::New,
                        null_mut(),
                    );
                }
                this
            }
        }
    }

    impl Drop for HistoryObserver {
        fn drop(&mut self) {
            for key in key_paths() {
                // SAFETY: added in `new`.
                unsafe { self.ivars().view.removeObserver_forKeyPath(self, key) };
            }
        }
    }

    fn view(pane: &Pane) -> Option<Retained<WKWebView>> {
        WATCHED.with_borrow(|w| w.get(pane).map(|w| w.observer.ivars().view.clone()))
    }

    fn current(view: &WKWebView) -> Option<Retained<WKBackForwardListItem>> {
        // SAFETY: called on the main thread, as everything in this module.
        unsafe { view.backForwardList().currentItem() }
    }

    fn set_first(pane: &Pane, first: Option<Retained<WKBackForwardListItem>>) {
        WATCHED.with_borrow_mut(|w| {
            if let Some(w) = w.get_mut(pane) {
                w.first = first;
            }
        });
    }

    /// Back and forward, as the app may use them now.
    fn reach(pane: &Pane) -> (bool, bool) {
        let Some(view) = view(pane) else {
            return (false, false);
        };
        // A page being opened: nowhere to go until it starts.
        let Some(first) = WATCHED.with_borrow(|w| w.get(pane).and_then(|w| w.first.clone())) else {
            return (false, false);
        };
        // SAFETY: on the main thread. WebKit gives the same object for the same item.
        unsafe {
            let list = view.backForwardList();
            let at = (0..)
                .map_while(|i| list.itemAtIndex(i as isize))
                .position(|item| Retained::as_ptr(&item) == Retained::as_ptr(&first));
            (can_go_back(view.canGoBack(), at), view.canGoForward())
        }
    }

    /// Tell the app where the webview can go, once WebKit is done with the
    /// change this may be called from the middle of.
    pub fn report(app: &AppHandle, pane: &Pane) {
        let (app, pane) = (app.clone(), pane.clone());
        tauri::async_runtime::spawn(async move {
            let main = app.clone();
            let _ = main.run_on_main_thread(move || {
                let (back, forward) = reach(&pane);
                let history = PanelHistory {
                    site: pane,
                    back,
                    forward,
                };
                let _ = app.emit_to(APP_WEBVIEW, "panel-history", history);
            });
        });
    }

    /// Follow a new webview's history, until `forget`.
    pub fn watch(app: &AppHandle, panel: &Webview, pane: &Pane) -> Result<(), String> {
        let (app, pane) = (app.clone(), pane.clone());
        panel
            .with_webview(move |platform| {
                // SAFETY: on macOS `inner` is this webview's WKWebView, alive for
                // this call, and Tauri runs the closure on the main thread.
                let view = unsafe { Retained::retain(platform.inner().cast::<WKWebView>()) };
                let Some(view) = view else { return };
                let first = current(&view);
                let observer = {
                    let pane = pane.clone();
                    HistoryObserver::new(view, Box::new(move || report(&app, &pane)))
                };
                let before =
                    WATCHED.with_borrow_mut(|w| w.insert(pane, Watched { observer, first }));
                drop(before);
            })
            .map_err(|e| e.to_string())
    }

    /// The webview is about to be closed.
    pub fn forget(app: &AppHandle, pane: &Pane) {
        let gone = pane.clone();
        let _ = app.run_on_main_thread(move || {
            let watched = WATCHED.with_borrow_mut(|w| w.remove(&gone));
            drop(watched);
        });
        report(app, pane);
    }

    /// The panel is opening a page: it's the first one, once it starts.
    pub fn first_is_next(app: &AppHandle, pane: &Pane) {
        let opening = pane.clone();
        let _ = app.run_on_main_thread(move || set_first(&opening, None));
        report(app, pane);
    }

    /// The panel opened the page the webview is already on.
    pub fn first_is_current(app: &AppHandle, pane: &Pane) {
        let opened = pane.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(item) = view(&opened).and_then(|v| current(&v)) {
                set_first(&opened, Some(item));
            }
        });
        report(app, pane);
    }

    /// A page started to show in the webview.
    pub fn page_started(app: &AppHandle, pane: &Pane) {
        let started = pane.clone();
        let _ = app.run_on_main_thread(move || {
            let opening =
                WATCHED.with_borrow(|w| w.get(&started).is_some_and(|w| w.first.is_none()));
            if opening && let Some(view) = view(&started) {
                set_first(&started, current(&view));
            }
        });
        report(app, pane);
    }

    /// One page back (negative) or forward, if the app may go there.
    pub fn go(app: &AppHandle, pane: &Pane, delta: i32) -> Result<(), String> {
        let pane = pane.clone();
        app.run_on_main_thread(move || {
            let (back, forward) = reach(&pane);
            if !(if delta < 0 { back } else { forward }) {
                return;
            }
            let Some(view) = view(&pane) else { return };
            // Exactly one page: WebKit's own goBack skips pages a script added,
            // which could pass the first page.
            // SAFETY: on the main thread.
            unsafe {
                if let Some(item) = view.backForwardList().itemAtIndex(delta.signum() as isize) {
                    view.goToBackForwardListItem(&item);
                }
            }
        })
        .map_err(|e| e.to_string())
    }
}

/// Elsewhere there's no history to read: the buttons stay off.
#[cfg(not(target_os = "macos"))]
mod other {
    use super::*;

    pub fn report(_: &AppHandle, _: &Pane) {}
    pub fn watch(_: &AppHandle, _: &Webview, _: &Pane) -> Result<(), String> {
        Ok(())
    }
    pub fn forget(_: &AppHandle, _: &Pane) {}
    pub fn first_is_next(_: &AppHandle, _: &Pane) {}
    pub fn first_is_current(_: &AppHandle, _: &Pane) {}
    pub fn page_started(_: &AppHandle, _: &Pane) {}
    pub fn go(_: &AppHandle, _: &Pane, _: i32) -> Result<(), String> {
        Ok(())
    }
}
#[cfg(not(target_os = "macos"))]
pub use other::{first_is_current, first_is_next, forget, go, page_started, report, watch};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn back_stops_at_the_first_page() {
        assert!(can_go_back(true, None));
        // On it, or (the page went back by itself) before it.
        assert!(!can_go_back(true, Some(0)));
        assert!(!can_go_back(true, Some(2)));
        assert!(!can_go_back(false, None));
    }
}
