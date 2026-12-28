//! The app menu. Its shortcuts work wherever focus is, including inside a
//! side panel page, which a key listener in our own page would miss.
//!
//! The app's own items are actions, listed in src/lib/actions.ts: the React
//! app sends them here when it starts (`menu_set`), and they're put beside
//! macOS's own items (copy, hide, quit…), which the menu has from the start.
//! Choosing one sends its id to the app webview as a `menu` event, which runs
//! it (src/lib/runActions.ts).

use serde::Deserialize;
use tauri::menu::{HELP_SUBMENU_ID, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Runtime, Webview};

use crate::{APP_WEBVIEW, ensure_app};

/// An action in the menu.
#[derive(Deserialize)]
pub struct Item {
    id: String,
    title: String,
    /// Its tooltip.
    description: String,
    accelerator: Option<String>,
}

/// Each menu's actions, in groups with a separator between.
#[derive(Default, Deserialize)]
pub struct Menus {
    app: Vec<Vec<Item>>,
    file: Vec<Vec<Item>>,
    view: Vec<Vec<Item>>,
    window: Vec<Vec<Item>>,
    help: Vec<Vec<Item>>,
}

type Items<R> = Vec<Box<dyn IsMenuItem<R>>>;

/// A menu of groups of items, with a separator between those that have any.
fn submenu<R: Runtime>(
    app: &AppHandle<R>,
    id: &str,
    title: &str,
    groups: Vec<Items<R>>,
) -> tauri::Result<Submenu<R>> {
    let menu = Submenu::with_id(app, id, title, true)?;
    for (i, group) in groups.iter().filter(|g| !g.is_empty()).enumerate() {
        if i > 0 {
            menu.append(&PredefinedMenuItem::separator(app)?)?;
        }
        for item in group {
            menu.append(item.as_ref())?;
        }
    }
    Ok(menu)
}

fn actions<R: Runtime>(app: &AppHandle<R>, groups: &[Vec<Item>]) -> tauri::Result<Vec<Items<R>>> {
    let item = |i: &Item| -> tauri::Result<Box<dyn IsMenuItem<R>>> {
        Ok(Box::new(MenuItem::with_id(
            app,
            &i.id,
            &i.title,
            true,
            i.accelerator.as_deref(),
        )?))
    };
    groups
        .iter()
        .map(|g| g.iter().map(item).collect())
        .collect()
}

/// macOS's own items alone, until the app sends its actions.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    with_actions(app, &Menus::default())
}

fn with_actions<R: Runtime>(app: &AppHandle<R>, menus: &Menus) -> tauri::Result<Menu<R>> {
    let mut first: Vec<Items<R>> =
        vec![vec![Box::new(PredefinedMenuItem::about(app, None, None)?)]];
    first.extend(actions(app, &menus.app)?);
    first.push(vec![Box::new(PredefinedMenuItem::services(app, None)?)]);
    first.push(vec![
        Box::new(PredefinedMenuItem::hide(app, None)?),
        Box::new(PredefinedMenuItem::hide_others(app, None)?),
        Box::new(PredefinedMenuItem::show_all(app, None)?),
    ]);
    first.push(vec![Box::new(PredefinedMenuItem::quit(app, None)?)]);

    // Without these, text fields lose copy, paste and undo shortcuts.
    let edit: Vec<Items<R>> = vec![
        vec![
            Box::new(PredefinedMenuItem::undo(app, None)?),
            Box::new(PredefinedMenuItem::redo(app, None)?),
        ],
        vec![
            Box::new(PredefinedMenuItem::cut(app, None)?),
            Box::new(PredefinedMenuItem::copy(app, None)?),
            Box::new(PredefinedMenuItem::paste(app, None)?),
            Box::new(PredefinedMenuItem::select_all(app, None)?),
        ],
    ];

    let mut view = actions(app, &menus.view)?;
    view.push(vec![Box::new(PredefinedMenuItem::fullscreen(app, None)?)]);

    let mut window: Vec<Items<R>> = vec![vec![
        Box::new(PredefinedMenuItem::minimize(app, None)?),
        Box::new(PredefinedMenuItem::maximize(app, None)?),
    ]];
    window.extend(actions(app, &menus.window)?);

    let menu = Menu::new(app)?;
    menu.append(&submenu(app, "app", &app.package_info().name, first)?)?;
    if !menus.file.is_empty() {
        menu.append(&submenu(app, "file", "File", actions(app, &menus.file)?)?)?;
    }
    menu.append(&submenu(app, "edit", "Edit", edit)?)?;
    menu.append(&submenu(app, "view", "View", view)?)?;
    menu.append(&submenu(app, "window", "Window", window)?)?;
    if !menus.help.is_empty() {
        // By this id, Tauri makes it macOS's Help menu, which has a search of the menus.
        let help = actions(app, &menus.help)?;
        menu.append(&submenu(app, HELP_SUBMENU_ID, "Help", help)?)?;
    }
    Ok(menu)
}

/// Put the app's actions in the menu, replacing those it had. `muted`, no item has a shortcut, macOS's own neither: every
/// key then reaches the page, which is recording one. Not async, so it runs on the main thread, as menus must.
#[tauri::command]
pub fn menu_set(webview: Webview, app: AppHandle, menus: Menus, muted: bool) -> Result<(), String> {
    ensure_app(&webview)?;
    let menu = with_actions(&app, &menus).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    native::finish(&menus, muted);
    Ok(())
}

pub fn handle<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let _ = app.emit_to(APP_WEBVIEW, "menu", id);
}

/// What Tauri's menu items can't do, done on the native ones: tooltips (they're found by their titles), and macOS's own
/// items without their shortcuts.
#[cfg(target_os = "macos")]
mod native {
    use std::collections::HashMap;

    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;

    use super::Menus;

    pub fn finish(menus: &Menus, muted: bool) {
        let Some(main) = MainThreadMarker::new() else {
            return;
        };
        let texts: HashMap<&str, &str> = [
            &menus.app,
            &menus.file,
            &menus.view,
            &menus.window,
            &menus.help,
        ]
        .into_iter()
        .flatten()
        .flatten()
        .map(|i| (i.title.as_str(), i.description.as_str()))
        .collect();
        let Some(bar) = NSApplication::sharedApplication(main).mainMenu() else {
            return;
        };
        for menu in bar.itemArray().iter().filter_map(|i| i.submenu()) {
            for item in menu.itemArray().iter() {
                if let Some(text) = texts.get(item.title().to_string().as_str()) {
                    item.setToolTip(Some(&NSString::from_str(text)));
                }
                if muted {
                    item.setKeyEquivalent(&NSString::from_str(""));
                }
            }
        }
    }
}
