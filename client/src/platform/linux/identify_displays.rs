use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use gtk4::{self as gtk, Application, ApplicationWindow, Label, Orientation, prelude::*};
use serde::Deserialize;

use crate::cec::{sway_output_power, sway_sleeping_outputs};

use super::{
    BETTERFRAME_LOGO_PNG, CURRENT_BUNDLE, DISPLAYS, DisplayTopology, PAIRING_CODE_FONT_SIZE_PX,
    assigned_monitor, cache_gtk_outputs, hide_cursor_on, logo_picture, normalized_output_name,
    query_display_topology,
};

const DURATION: Duration = Duration::from_secs(5 * 60);

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum IdentifyDisplaysCommand {
    Show {
        kiosk_name: String,
        displays: Vec<DisplayName>,
    },
    Hide,
}

#[derive(Deserialize)]
pub struct DisplayName {
    name: String,
    native_name: Option<String>,
    index: usize,
}

struct Identification {
    kiosk_name: String,
    displays: Vec<DisplayName>,
    expires_at: Instant,
    overlays: Vec<(gtk::Overlay, gtk::Widget)>,
    windows: HashMap<gtk::gdk::Monitor, ApplicationWindow>,
    temporarily_awake: HashSet<String>,
}

impl Identification {
    fn remove_overlays(&mut self) {
        for (parent, widget) in self.overlays.drain(..) {
            parent.remove_overlay(&widget);
        }
    }

    fn add_overlay(&mut self, parent: gtk::Overlay, widget: gtk::Widget) {
        parent.add_overlay(&widget);
        self.overlays.push((parent, widget));
    }

    fn display_name<'a>(&'a self, output: &'a str, index: usize) -> &'a str {
        let output_name = normalized_output_name(output);
        self.displays
            .iter()
            .find(|display| {
                display
                    .native_name
                    .as_deref()
                    .is_some_and(|name| normalized_output_name(name) == output_name)
            })
            .or_else(|| {
                self.displays
                    .iter()
                    .find(|display| display.native_name.is_none() && display.index == index)
            })
            .map_or(output, |display| display.name.as_str())
    }
}

impl Drop for Identification {
    fn drop(&mut self) {
        self.remove_overlays();
        for (_, window) in self.windows.drain() {
            window.close();
        }
        for output in self.temporarily_awake.drain() {
            sway_output_power(&output, false);
        }
    }
}

thread_local! {
    static ACTIVE: RefCell<Option<Identification>> = const { RefCell::new(None) };
}

pub(super) fn is_active() -> bool {
    ACTIVE.with(|active| active.borrow().is_some())
}

pub(super) fn hide() {
    ACTIVE.with(|active| active.replace(None));
}

pub(super) fn expire(now: Instant) {
    ACTIVE.with(|active| {
        if active
            .borrow()
            .as_ref()
            .is_some_and(|state| now >= state.expires_at)
        {
            active.replace(None);
        }
    });
}

pub(super) fn set(
    app: &Application,
    pairing: &ApplicationWindow,
    command: IdentifyDisplaysCommand,
) -> usize {
    match command {
        IdentifyDisplaysCommand::Hide => {
            hide();
            0
        }
        IdentifyDisplaysCommand::Show {
            kiosk_name,
            displays,
        } => {
            let expires_at = Instant::now() + DURATION;
            ACTIVE.with(|active| {
                let mut active = active.borrow_mut();
                if let Some(state) = active.as_mut() {
                    state.kiosk_name = kiosk_name;
                    state.displays = displays;
                    state.expires_at = expires_at;
                } else {
                    *active = Some(Identification {
                        kiosk_name,
                        displays,
                        expires_at,
                        overlays: Vec::new(),
                        windows: HashMap::new(),
                        temporarily_awake: HashSet::new(),
                    });
                }
            });
            cache_gtk_outputs(&WidgetExt::display(pairing).monitors());
            refresh(app, pairing, &query_display_topology())
        }
    }
}

pub(super) fn refresh(
    app: &Application,
    pairing: &ApplicationWindow,
    topology: &DisplayTopology,
) -> usize {
    ACTIVE.with(|active| {
        let mut active = active.borrow_mut();
        let Some(state) = active.as_mut() else {
            return 0;
        };
        state.remove_overlays();
        let mut old_windows = std::mem::take(&mut state.windows);
        let display = WidgetExt::display(pairing);
        let monitors: Vec<_> = display
            .monitors()
            .iter::<gtk::gdk::Monitor>()
            .flatten()
            .collect();
        let output_names: Vec<_> = topology
            .outputs
            .iter()
            .map(|(name, _, _)| name.clone())
            .collect();
        let assigned = CURRENT_BUNDLE.with(|bundle| {
            let displays = bundle
                .borrow()
                .as_ref()
                .map(|bundle| bundle.normalized_displays())
                .unwrap_or_default();
            DISPLAYS.with(|states| {
                let states = states.borrow();
                displays
                    .iter()
                    .enumerate()
                    .filter_map(|(index, display)| {
                        let state = states.get(&display.id)?;
                        let monitor = assigned_monitor(
                            display,
                            &monitors,
                            &output_names,
                            &topology.monitor_names,
                            index,
                        )?;
                        let overlay = state.window.child()?.downcast::<gtk::Overlay>().ok()?;
                        Some((monitor.clone(), overlay))
                    })
                    .collect::<HashMap<_, _>>()
            })
        });
        let pairing_surface = pairing
            .is_visible()
            .then(|| {
                let monitor = display.monitor_at_surface(&pairing.surface()?)?;
                let overlay = pairing.child()?.downcast::<gtk::Overlay>().ok()?;
                Some((monitor, overlay))
            })
            .flatten();

        let sleeping_outputs = sway_sleeping_outputs();
        let mut visible_displays = 0;
        for (monitor, name) in monitors.iter().zip(&topology.monitor_names) {
            let Some(name) = name else {
                continue;
            };
            let index = output_names.iter().position(|output| output == name);
            let label = index.map_or(name.as_str(), |index| state.display_name(name, index));
            let content = identification_content(&state.kiosk_name, label);
            if let Some(overlay) = assigned.get(monitor) {
                state.add_overlay(overlay.clone(), content);
            } else if let Some((_, overlay)) = pairing_surface
                .as_ref()
                .filter(|(output, _)| output == monitor)
            {
                state.add_overlay(overlay.clone(), content);
            } else {
                let window = old_windows.remove(monitor).unwrap_or_else(|| {
                    let window = ApplicationWindow::builder()
                        .application(app)
                        .title("Identify display")
                        .build();
                    hide_cursor_on(&window);
                    window.fullscreen_on_monitor(monitor);
                    window
                });
                window.set_child(Some(&content));
                if !window.is_visible() {
                    window.present();
                }
                state.windows.insert(monitor.clone(), window);
            }
            let connector = monitor.connector();
            let connector = connector.as_deref().unwrap_or(name);
            if let Some(output) = sleeping_outputs
                .iter()
                .find(|output| output.as_str() == connector)
                && sway_output_power(output, true) == Some(true)
            {
                state.temporarily_awake.insert(output.clone());
            }
            visible_displays += 1;
        }

        for (_, window) in old_windows {
            window.close();
        }
        visible_displays
    })
}

fn identification_content(kiosk_name: &str, display_name: &str) -> gtk::Widget {
    let surface = gtk::CenterBox::new();
    surface.set_orientation(Orientation::Vertical);
    surface.add_css_class("bf-identify-display");

    let names = gtk::Box::new(Orientation::Vertical, 12);
    names.set_margin_start(24);
    names.set_margin_end(24);
    let logo = logo_picture(BETTERFRAME_LOGO_PNG, 360, 88, "identify-logo");
    logo.set_size_request(-1, -1);
    logo.set_margin_bottom(16);
    names.append(&logo);
    for (name, class) in [
        (kiosk_name, "identify-kiosk-name"),
        (display_name, "identify-display-name"),
    ] {
        let label = Label::new(Some(name));
        label.add_css_class(class);
        label.set_justify(gtk::Justification::Center);
        label.set_wrap(true);
        label.set_wrap_mode(gtk::pango::WrapMode::WordChar);
        label.set_max_width_chars(32);
        names.append(&label);
    }
    surface.set_center_widget(Some(&names));
    surface.upcast()
}

pub(super) fn install_style(display: &gtk::gdk::Display) {
    let css = gtk::CssProvider::new();
    css.load_from_string(&format!(
        "
        .bf-identify-display {{ background-color: #000; color: #fff; }}
        .bf-identify-display .identify-kiosk-name {{ color: #ccc; font-size: 24px; }}
        .bf-identify-display .identify-display-name {{ font-size: {PAIRING_CODE_FONT_SIZE_PX}px; font-weight: 700; }}
    "
    ));
    gtk::style_context_add_provider_for_display(
        display,
        &css,
        gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
    );
}

#[cfg(test)]
pub(super) fn test_identification_on_two_outputs(
    app: &Application,
    pairing: &ApplicationWindow,
    monitors: &[gtk::gdk::Monitor],
    assigned_output: &str,
) {
    let display = WidgetExt::display(pairing);
    let command = || IdentifyDisplaysCommand::Show {
        kiosk_name: "Control room".into(),
        displays: vec![DisplayName {
            name: "Camera wall".into(),
            native_name: Some(assigned_output.into()),
            index: 0,
        }],
    };
    let layout = DISPLAYS.with(|states| states.borrow()["0"].content_overlay.clone());
    let original = layout.child().unwrap();
    assert_eq!(set(app, pairing, command()), 2);

    fn labels(content: gtk::Widget) -> (String, String) {
        let names = content
            .downcast::<gtk::CenterBox>()
            .unwrap()
            .center_widget()
            .unwrap();
        assert!(names.first_child().unwrap().has_css_class("identify-logo"));
        let kiosk = names
            .first_child()
            .unwrap()
            .next_sibling()
            .unwrap()
            .downcast::<Label>()
            .unwrap();
        let output = names.last_child().unwrap().downcast::<Label>().unwrap();
        (kiosk.text().to_string(), output.text().to_string())
    }

    let (label, temporary_window, first_expiry) = ACTIVE.with(|active| {
        let active = active.borrow();
        let active = active.as_ref().unwrap();
        assert_eq!(active.overlays.len(), 1);
        assert_eq!(active.windows.len(), 1);
        assert_eq!(active.overlays[0].0, layout);
        (
            active.overlays[0].1.clone(),
            active.windows[&monitors[1]].clone(),
            active.expires_at,
        )
    });
    assert_eq!(
        labels(label.clone()),
        ("Control room".into(), "Camera wall".into())
    );
    assert_eq!(
        labels(temporary_window.child().unwrap()),
        (
            "Control room".into(),
            monitors[1].connector().unwrap().to_string()
        )
    );
    let geometry = monitors[1].geometry();
    let is_fullscreen_on_blank_output = || {
        temporary_window.is_fullscreen()
            && temporary_window
                .surface()
                .and_then(|surface| display.monitor_at_surface(&surface))
                .as_ref()
                == Some(&monitors[1])
            && temporary_window.width() == geometry.width()
            && temporary_window.height() == geometry.height()
    };
    let context = gtk::glib::MainContext::default();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && !is_fullscreen_on_blank_output() {
        while context.pending() {
            context.iteration(false);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(is_fullscreen_on_blank_output());
    assert_eq!(layout.child().unwrap(), original);

    assert_eq!(set(app, pairing, command()), 2);
    expire(first_expiry);
    assert!(is_active());
    assert!(temporary_window.is_visible());
    assert!(label.parent().is_none());
    set(app, pairing, IdentifyDisplaysCommand::Hide);
    assert!(!is_active());
    assert!(!temporary_window.is_visible());
    assert_eq!(layout.child().unwrap(), original);

    super::standby_display(Some("0"));
    let connector = monitors[0].connector().unwrap().to_string();
    assert!(sway_sleeping_outputs().contains(&connector));
    let sleep_screen = DISPLAYS.with(|states| states.borrow()["0"].window.child().unwrap());
    assert_eq!(set(app, pairing, command()), 2);
    assert!(!sway_sleeping_outputs().contains(&connector));
    ACTIVE.with(|active| {
        let active = active.borrow();
        let (parent, content) = &active.as_ref().unwrap().overlays[0];
        assert_eq!(parent.clone().upcast::<gtk::Widget>(), sleep_screen);
        assert_eq!(
            labels(content.clone()),
            ("Control room".into(), "Camera wall".into())
        );
    });
    let expiry = ACTIVE.with(|active| active.borrow().as_ref().unwrap().expires_at);
    expire(expiry - Duration::from_millis(1));
    assert!(is_active());
    expire(expiry);
    assert!(!is_active());
    assert!(sway_sleeping_outputs().contains(&connector));
    DISPLAYS.with(|states| assert!(states.borrow()["0"].is_asleep));
    assert_eq!(layout.child().unwrap(), original);
    super::wake_display(Some("0"));
}
