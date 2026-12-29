//! Keeps hidden web pages out of drags.
//!
//! macOS finds what a drag is over by asking each view, and passes over hidden
//! ones. WebKit answers that question itself, for its whole frame, hidden or
//! not. So a web page left open in another tab took the files dropped on the
//! terminal drawn in its place: the app heard nothing, and the hidden page
//! opened the file. Unregistering the view's dragged types changes nothing, as
//! WebKit's answer doesn't look at them.
//!
//! This corrects the answer for the class all of Koda's web views have: a
//! hidden one isn't there. It holds however a view came to be hidden. The
//! question is a private method, `_hitTest:dragTypes:`; on a macOS without it,
//! this does nothing.

use std::ffi::c_void;
use std::sync::OnceLock;

use objc2::ffi::{class_addMethod, method_getTypeEncoding};
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{msg_send, sel};
use objc2_web_kit::WKWebView;

type HitTest =
    unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut c_void, *mut AnyObject) -> *mut AnyObject;

/// WebKit's own answer.
static WEBKITS: OnceLock<HitTest> = OnceLock::new();

unsafe extern "C-unwind" fn hit_test(
    view: *mut AnyObject,
    cmd: Sel,
    point: *mut c_void,
    types: *mut AnyObject,
) -> *mut AnyObject {
    // SAFETY: AppKit calls this on a live web view, with what WebKit's own takes.
    unsafe {
        let hidden: bool = msg_send![view, isHiddenOrHasHiddenAncestor];
        match WEBKITS.get() {
            Some(webkits) if !hidden => webkits(view, cmd, point, types),
            _ => std::ptr::null_mut(),
        }
    }
}

/// Make hidden web views of `view`'s class, wry's own, take no drags. Once is enough for all of them.
pub fn skip_hidden(view: &WKWebView) {
    let question = sel!(_hitTest:dragTypes:);
    // SAFETY: `class` is the view's class as declared, not the one KVO puts in its place.
    let class: &AnyClass = unsafe { msg_send![view, class] };
    let Some(method) = class.instance_method(question) else {
        return;
    };
    WEBKITS.get_or_init(|| {
        // SAFETY: the method has this signature, and ours is added with the same
        // types to wry's subclass, over WebKit's. Tauri calls this on the main
        // thread, the only one that asks.
        unsafe {
            let webkits = std::mem::transmute::<Imp, HitTest>(method.implementation());
            let ours = std::mem::transmute::<HitTest, Imp>(hit_test);
            class_addMethod(
                std::ptr::from_ref(class).cast_mut(),
                question,
                ours,
                method_getTypeEncoding(method),
            );
            webkits
        }
    });
}

#[cfg(test)]
mod tests {
    use objc2::{ClassType, sel};
    use objc2_web_kit::WKWebView;

    /// If this fails on a new macOS, hidden pages may take drags again: try a real one.
    #[test]
    fn webkit_still_answers_for_itself() {
        let method = |class: &objc2::runtime::AnyClass| {
            class
                .instance_method(sel!(_hitTest:dragTypes:))
                .map(|m| m.implementation() as usize)
        };
        let webkits = method(WKWebView::class());
        assert!(webkits.is_some());
        assert_ne!(webkits, method(WKWebView::class().superclass().unwrap()));
    }
}
