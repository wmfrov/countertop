//! Countertop: macOS menu bar mode.
//!
//! Injected into Pake's Tauri template by `scripts/desktop-pake.mjs`.
//!
//! The web app keeps ownership of counts (stored in its localStorage). It sends
//! the counters here with `countertop_sync`. In menu bar mode, this module shows
//! one status item per counter and sends click and menu actions back to the web
//! app as `countertop://action` events. The web app applies each action and
//! syncs again. The chosen display mode is saved in the app config directory.

use serde::{Deserialize, Serialize};
use std::sync::{atomic::AtomicBool, Mutex};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, LogicalSize, Manager, Wry,
};

const WINDOW: &str = "pake";
const MODE_FILE: &str = "countertop-display-mode";
const ACTION_EVENT: &str = "countertop://action";
const MODE_EVENT: &str = "countertop://mode";
const TRAY_PREFIX: &str = "countertop-tray:";
const MENU_PREFIX: &str = "countertop:";
// Shown before the web app first syncs, or if it never does, so menu bar mode
// always leaves a way back to the floating window.
const PLACEHOLDER_TRAY: &str = "countertop-tray-placeholder";
const SETTINGS_SIZE: (f64, f64) = (460.0, 640.0);
const MAX_LABEL_CHARS: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Window,
    Menubar,
}

impl Mode {
    fn parse(raw: &str) -> Mode {
        match raw.trim() {
            "menubar" => Mode::Menubar,
            _ => Mode::Window,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Mode::Window => "window",
            Mode::Menubar => "menubar",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct CounterView {
    id: String,
    label: String,
    count: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct Action {
    id: String,
    action: &'static str,
}

#[derive(Debug, PartialEq)]
enum MenuCommand {
    Decrement(String),
    Reset(String),
    Settings,
    Floating,
    Quit,
}

#[derive(Default)]
struct Inner {
    mode: Option<Mode>,
    counters: Vec<CounterView>,
    /// (id, label) per status item currently shown, in display order.
    shown: Vec<(String, String)>,
    placeholder: bool,
    settings_open: bool,
    restore_size: Option<LogicalSize<f64>>,
}

#[derive(Default)]
pub struct CountertopState(Mutex<Inner>);

/// Menu bar text: label then count, with a fallback when the label is empty.
fn tray_title(counter: &CounterView, index: usize) -> String {
    let label = counter.label.trim();
    let label = if label.is_empty() {
        format!("#{}", index + 1)
    } else if label.chars().count() > MAX_LABEL_CHARS {
        let cut: String = label.chars().take(MAX_LABEL_CHARS - 1).collect();
        format!("{}…", cut.trim_end())
    } else {
        label.to_string()
    };
    format!("{} {}", label, counter.count)
}

fn parse_menu_id(id: &str) -> Option<MenuCommand> {
    let rest = id.strip_prefix(MENU_PREFIX)?;
    let (kind, target) = rest.split_once(':').unwrap_or((rest, ""));
    match kind {
        "dec" if !target.is_empty() => Some(MenuCommand::Decrement(target.to_string())),
        "reset" if !target.is_empty() => Some(MenuCommand::Reset(target.to_string())),
        "settings" => Some(MenuCommand::Settings),
        "floating" => Some(MenuCommand::Floating),
        "quit" => Some(MenuCommand::Quit),
        _ => None,
    }
}

fn layout(counters: &[CounterView]) -> Vec<(String, String)> {
    counters
        .iter()
        .map(|c| (c.id.clone(), c.label.clone()))
        .collect()
}

fn mode_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(MODE_FILE))
}

fn read_mode(app: &AppHandle) -> Mode {
    mode_path(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|raw| Mode::parse(&raw))
        .unwrap_or(Mode::Window)
}

fn write_mode(app: &AppHandle, mode: Mode) -> Result<(), String> {
    let path = mode_path(app).ok_or("No app config directory")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, mode.as_str()).map_err(|e| e.to_string())
}

fn emit_action(app: &AppHandle, id: &str, action: &'static str) {
    let _ = app.emit_to(
        WINDOW,
        ACTION_EVENT,
        Action {
            id: id.to_string(),
            action,
        },
    );
}

fn build_menu(app: &AppHandle, id: &str, label: &str) -> tauri::Result<tauri::menu::Menu<Wry>> {
    let heading = if label.trim().is_empty() { "Counter" } else { label.trim() };
    MenuBuilder::new(app)
        .item(&MenuItemBuilder::new(heading).enabled(false).build(app)?)
        .item(&MenuItemBuilder::with_id(format!("{MENU_PREFIX}dec:{id}"), "Decrement").build(app)?)
        .item(&MenuItemBuilder::with_id(format!("{MENU_PREFIX}reset:{id}"), "Reset to 0").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id(format!("{MENU_PREFIX}settings:{id}"), "Settings…").build(app)?)
        .item(&MenuItemBuilder::with_id(format!("{MENU_PREFIX}floating:{id}"), "Show as Floating Window").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id(format!("{MENU_PREFIX}quit:{id}"), "Quit Countertop").build(app)?)
        .build()
}

fn remove_trays(app: &AppHandle, inner: &mut Inner) {
    for (id, _) in inner.shown.drain(..) {
        let _ = app.remove_tray_by_id(&format!("{TRAY_PREFIX}{id}"));
    }
    if inner.placeholder {
        let _ = app.remove_tray_by_id(PLACEHOLDER_TRAY);
        inner.placeholder = false;
    }
}

fn show_placeholder(app: &AppHandle, inner: &mut Inner) -> tauri::Result<()> {
    if inner.placeholder {
        return Ok(());
    }
    let menu = build_menu(app, "placeholder", "Countertop")?;
    TrayIconBuilder::with_id(PLACEHOLDER_TRAY)
        .title("Countertop")
        .tooltip("Countertop")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .build(app)?;
    inner.placeholder = true;
    Ok(())
}

/// Bring the status items in line with `inner.counters`. Titles update in
/// place; a changed set, order, or label rebuilds every item so order holds.
fn render_trays(app: &AppHandle, inner: &mut Inner) -> tauri::Result<()> {
    if inner.counters.is_empty() {
        remove_trays(app, inner);
        return show_placeholder(app, inner);
    }
    let wanted = layout(&inner.counters);
    if wanted != inner.shown || inner.placeholder {
        remove_trays(app, inner);
        // macOS inserts each new status item to the left of existing ones, so
        // create from last to first to read left-to-right in counter order.
        for (index, counter) in inner.counters.iter().enumerate().rev() {
            let menu = build_menu(app, &counter.id, &counter.label)?;
            let counter_id = counter.id.clone();
            TrayIconBuilder::with_id(format!("{TRAY_PREFIX}{}", counter.id))
                .title(tray_title(counter, index))
                .tooltip("Click to add 1 · right-click for more")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(move |tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        emit_action(tray.app_handle(), &counter_id, "increment");
                    }
                })
                .build(app)?;
        }
        inner.shown = wanted;
    } else {
        for (index, counter) in inner.counters.iter().enumerate() {
            if let Some(tray) = app.tray_by_id(&format!("{TRAY_PREFIX}{}", counter.id)) {
                tray.set_title(Some(tray_title(counter, index)))?;
            }
        }
    }
    Ok(())
}

fn set_dock_visible(app: &AppHandle, visible: bool) {
    #[cfg(target_os = "macos")]
    {
        let policy = if visible {
            tauri::ActivationPolicy::Regular
        } else {
            tauri::ActivationPolicy::Accessory
        };
        let _ = app.set_activation_policy(policy);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, visible);
}

fn restore_window_size(app: &AppHandle, inner: &mut Inner) {
    if let (Some(size), Some(window)) = (inner.restore_size.take(), app.get_webview_window(WINDOW)) {
        let _ = window.set_size(size);
    }
    inner.settings_open = false;
}

fn show_settings(app: &AppHandle) {
    let state = app.state::<CountertopState>();
    let mut inner = state.0.lock().unwrap();
    let Some(window) = app.get_webview_window(WINDOW) else { return };
    if !inner.settings_open {
        // The floating strip is too small for settings; enlarge temporarily.
        if let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) {
            inner.restore_size = Some(size.to_logical(scale));
        }
        let _ = window.set_size(LogicalSize::new(SETTINGS_SIZE.0, SETTINGS_SIZE.1));
        let _ = window.center();
        inner.settings_open = true;
    }
    drop(inner);
    let _ = window.show();
    let _ = window.set_focus();
    emit_action(app, "", "open-settings");
}

fn apply_mode(app: &AppHandle, mode: Mode) -> Result<(), String> {
    let state = app.state::<CountertopState>();
    let mut inner = state.0.lock().unwrap();
    inner.mode = Some(mode);
    let window = app.get_webview_window(WINDOW);
    match mode {
        Mode::Menubar => {
            render_trays(app, &mut inner).map_err(|e| e.to_string())?;
            restore_window_size(app, &mut inner);
            if let Some(window) = &window {
                let _ = window.hide();
            }
            set_dock_visible(app, false);
        }
        Mode::Window => {
            remove_trays(app, &mut inner);
            restore_window_size(app, &mut inner);
            set_dock_visible(app, true);
            if let Some(window) = &window {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    }
    drop(inner);
    let _ = app.emit_to(WINDOW, MODE_EVENT, mode);
    Ok(())
}

fn handle_menu(app: &AppHandle, id: &str) {
    match parse_menu_id(id) {
        Some(MenuCommand::Decrement(counter)) => emit_action(app, &counter, "decrement"),
        Some(MenuCommand::Reset(counter)) => emit_action(app, &counter, "reset"),
        Some(MenuCommand::Settings) => show_settings(app),
        Some(MenuCommand::Floating) => {
            if write_mode(app, Mode::Window).is_ok() {
                let _ = apply_mode(app, Mode::Window);
            }
        }
        Some(MenuCommand::Quit) => app.exit(0),
        None => {}
    }
}

/// Call once from Pake's setup, after the main window exists.
pub fn setup(app: &mut App, startup_revealed: &AtomicBool) -> tauri::Result<()> {
    app.manage(CountertopState::default());
    // One app-wide handler: Tauri broadcasts menu events to every handler, so
    // per-tray handlers would apply one menu click once per status item.
    app.on_menu_event(|app, event| handle_menu(app, event.id().as_ref()));

    let handle = app.handle().clone();
    let mode = read_mode(&handle);
    if mode == Mode::Menubar {
        // Keep the window hidden: cancel Pake's automatic startup reveal.
        crate::cancel_startup_reveal(startup_revealed);
        #[cfg(target_os = "macos")]
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        let state = handle.state::<CountertopState>();
        let mut inner = state.0.lock().unwrap();
        inner.mode = Some(Mode::Menubar);
        show_placeholder(&handle, &mut inner)?;
    } else {
        handle.state::<CountertopState>().0.lock().unwrap().mode = Some(Mode::Window);
    }
    Ok(())
}

#[tauri::command]
pub fn countertop_get_mode(state: tauri::State<'_, CountertopState>) -> Mode {
    state.0.lock().unwrap().mode.unwrap_or(Mode::Window)
}

#[tauri::command]
pub fn countertop_set_mode(app: AppHandle, mode: Mode) -> Result<(), String> {
    write_mode(&app, mode)?;
    apply_mode(&app, mode)
}

#[tauri::command]
pub fn countertop_sync(
    app: AppHandle,
    state: tauri::State<'_, CountertopState>,
    counters: Vec<CounterView>,
) -> Result<(), String> {
    let mut inner = state.0.lock().unwrap();
    inner.counters = counters;
    if inner.mode == Some(Mode::Menubar) {
        render_trays(&app, &mut inner).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The web app closed its settings sheet. In menu bar mode, hide the window.
#[tauri::command]
pub fn countertop_settings_closed(app: AppHandle, state: tauri::State<'_, CountertopState>) {
    let mut inner = state.0.lock().unwrap();
    if inner.mode != Some(Mode::Menubar) {
        return;
    }
    restore_window_size(&app, &mut inner);
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.hide();
    }
}

#[cfg(test)]
mod countertop_tests {
    use super::*;

    fn counter(label: &str, count: i64) -> CounterView {
        CounterView { id: "a".into(), label: label.into(), count }
    }

    #[test]
    fn titles_show_label_and_count() {
        assert_eq!(tray_title(&counter("TAKEN", 12), 0), "TAKEN 12");
        assert_eq!(tray_title(&counter("  ", 3), 1), "#2 3");
        assert_eq!(tray_title(&counter("TICKETS RESPONDED TODAY", 4), 0), "TICKETS RESPOND… 4");
    }

    #[test]
    fn menu_ids_parse_only_countertop_commands() {
        assert_eq!(parse_menu_id("countertop:dec:x1"), Some(MenuCommand::Decrement("x1".into())));
        assert_eq!(parse_menu_id("countertop:reset:x1"), Some(MenuCommand::Reset("x1".into())));
        assert_eq!(parse_menu_id("countertop:settings:x1"), Some(MenuCommand::Settings));
        assert_eq!(parse_menu_id("countertop:floating:x1"), Some(MenuCommand::Floating));
        assert_eq!(parse_menu_id("countertop:quit:x1"), Some(MenuCommand::Quit));
        assert_eq!(parse_menu_id("countertop:dec:"), None);
        assert_eq!(parse_menu_id("reload"), None);
        assert_eq!(parse_menu_id("new_window"), None);
    }

    #[test]
    fn unknown_saved_mode_falls_back_to_window() {
        assert_eq!(Mode::parse("menubar\n"), Mode::Menubar);
        assert_eq!(Mode::parse("window"), Mode::Window);
        assert_eq!(Mode::parse("garbage"), Mode::Window);
    }
}
