//! Full-screen information views. Use each surface's allocation in GTK logical
//! pixels, so mixed-DPI outputs never share font sizes or minimum window sizes.
use gtk4::{self as gtk, Label, Orientation, pango, prelude::*};

#[derive(Clone, Copy)]
pub(super) enum Role {
    Display,
    Code,
    Warning,
    Title,
    Body,
    Detail,
}

impl Role {
    // Target font size and maximum paragraph height per 1000 short-edge pixels.
    fn metrics(self) -> (i32, i32, i32) {
        match self {
            Self::Display => (152, 330, 2),
            Self::Code => (148, 185, 1),
            Self::Warning => (52, 92, 2),
            Self::Title => (62, 145, 2),
            Self::Body => (40, 165, 4),
            Self::Detail => (30, 138, 4),
        }
    }

    fn attributes(self, size: i32) -> pango::AttrList {
        let attrs = pango::AttrList::new();
        attrs.insert(pango::AttrSize::new_size_absolute(size * pango::SCALE));
        if !matches!(self, Self::Body | Self::Detail) {
            attrs.insert(pango::AttrInt::new_weight(pango::Weight::Bold));
        }
        if matches!(self, Self::Code) {
            attrs.insert(pango::AttrString::new_family("monospace"));
            attrs.insert(pango::AttrInt::new_letter_spacing(size * pango::SCALE / 10));
        }
        attrs
    }

    fn fit(self, label: &Label, width: i32, height: i32) {
        let edge = width.min(height);
        if edge < 1 {
            return;
        }
        let (target, budget, lines) = self.metrics();
        let available = (width - width / 10).max(1);
        let layout = label.create_pango_layout(Some(&label.text()));
        layout.set_width(available * pango::SCALE);
        layout.set_wrap(pango::WrapMode::WordChar);
        let mut low = (edge / 60).max(9);
        let mut high = (edge * target / 1000).max(low);
        while low < high {
            let size = (low + high + 1) / 2;
            layout.set_attributes(Some(&self.attributes(size)));
            let (w, h) = layout.pixel_size();
            if w <= available && h <= edge * budget / 1000 && layout.line_count() <= lines {
                low = size;
            } else {
                high = size - 1;
            }
        }
        label.set_attributes(Some(&self.attributes(low)));
    }
}

pub(super) struct Panel {
    pub overlay: gtk::Overlay,
    area: gtk::DrawingArea,
    stack: gtk::Box,
}

impl Panel {
    pub fn plain() -> Self {
        let overlay = gtk::Overlay::new();
        overlay.add_css_class("bf-info");
        overlay.set_hexpand(true);
        overlay.set_vexpand(true);
        let area = gtk::DrawingArea::new();
        overlay.set_child(Some(&area));
        let stack = gtk::Box::new(Orientation::Vertical, 0);
        stack.set_valign(gtk::Align::Center);
        stack.add_css_class("bf-info-stack");
        overlay.add_overlay(&stack);
        let content = stack.clone();
        area.connect_resize(move |_, width, height| {
            content.set_margin_start(width / 20);
            content.set_margin_end(width / 20);
            content.set_spacing(width.min(height) / 36);
        });
        Self {
            overlay,
            area,
            stack,
        }
    }

    pub fn new() -> Self {
        let panel = Self::plain();
        let logo = gtk::Picture::new();
        logo.set_content_fit(gtk::ContentFit::Contain);
        logo.set_can_shrink(true);
        // Keep the texture's physical pixels out of GTK's logical requisition.
        let frame = gtk::Overlay::new();
        frame.set_halign(gtk::Align::Center);
        frame.add_overlay(&logo);
        logo.set_alternative_text(Some("BetterFrame"));
        panel.stack.append(&frame);
        panel.area.connect_resize(move |area, width, height| {
            if width < 1 || height < 1 {
                return;
            }
            let w = (width * 3 / 5).min(height * 11 / 10).max(1);
            let h = (w * 88 / 360).max(1);
            frame.set_size_request(w, h);
            let pixels = (w * area.scale_factor()).clamp(1, 4096);
            let svg = include_bytes!("../../../assets/betterframe-logo-dark.svg");
            let texture = decode("svg", svg, pixels)
                .or_else(|_| decode("png", super::BETTERFRAME_LOGO_PNG, pixels));
            if let Ok(texture) = texture {
                logo.set_paintable(Some(&texture));
            }
        });
        panel
    }

    pub fn banner(text: &str) -> gtk::Overlay {
        let panel = Self::plain();
        panel.overlay.remove_css_class("bf-info");
        panel.overlay.set_can_target(false);
        panel.stack.set_valign(gtk::Align::End);
        panel
            .label(Role::Detail, text, "update-banner")
            .set_halign(gtk::Align::Start);
        panel.overlay
    }

    pub fn mark(&self) {
        let mark = super::logo_picture(super::BETTERFRAME_MARK_PNG, 256, 256, "cell-logo");
        let frame = gtk::Overlay::new();
        frame.set_halign(gtk::Align::Center);
        mark.set_size_request(-1, -1);
        mark.set_halign(gtk::Align::Fill);
        mark.set_valign(gtk::Align::Fill);
        frame.add_overlay(&mark);
        self.stack.append(&frame);
        self.area.connect_resize(move |_, w, h| {
            let side = (w.min(h) / 4).max(1);
            frame.set_size_request(side, side);
        });
    }

    pub fn label(&self, role: Role, text: &str, class: &str) -> Label {
        let label = Label::new(Some(text));
        label.add_css_class(class);
        label.set_justify(gtk::Justification::Center);
        label.set_wrap(true);
        label.set_wrap_mode(pango::WrapMode::WordChar);
        label.set_ellipsize(pango::EllipsizeMode::End);
        label.set_lines(role.metrics().2);
        self.stack.append(&label);
        let item = label.clone();
        self.area
            .connect_resize(move |_, w, h| role.fit(&item, w, h));
        let area = self.area.downgrade();
        label.connect_label_notify(move |item| {
            if let Some(area) = area.upgrade() {
                role.fit(item, area.width(), area.height());
            }
        });
        label
    }

    pub fn progress(&self) {
        let spinner = super::spinner(32);
        self.stack.append(&spinner);
        self.area.connect_resize(move |_, w, h| {
            let side = (w.min(h) / 18).max(1);
            spinner.set_size_request(side, side);
        });
    }
}

fn decode(kind: &str, bytes: &[u8], width: i32) -> Result<gtk::gdk::Texture, gtk::glib::Error> {
    let loader = gdk_pixbuf::PixbufLoader::with_type(kind)?;
    loader.set_size(width, (width * 88 / 360).max(1));
    loader.write(bytes)?;
    loader.close()?;
    loader
        .pixbuf()
        .map(|p| gtk::gdk::Texture::for_pixbuf(&p))
        .ok_or_else(|| gtk::glib::Error::new(gtk::glib::FileError::Failed, "Empty wordmark"))
}

pub(super) fn find_label(root: &gtk::Widget, class: &str) -> Option<Label> {
    let mut child = root.first_child();
    while let Some(widget) = child {
        if widget.has_css_class("bf-info-stack") {
            return find_label(&widget, class);
        }
        if widget.has_css_class(class) {
            return widget.downcast().ok();
        }
        child = widget.next_sibling();
    }
    None
}

#[cfg(test)]
pub(super) fn check_sizes(window: &gtk::ApplicationWindow) {
    let context = gtk::glib::MainContext::default();
    let settle = || {
        let until = std::time::Instant::now() + std::time::Duration::from_millis(300);
        while std::time::Instant::now() < until {
            while context.pending() {
                context.iteration(false);
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    };
    for (w, h, name) in [
        (1920, 1080, "Display 2"),
        (3840, 2160, "1 3"),
        (720, 1280, "West entrance and reception"),
        (800, 480, "NorthCorridorServiceEntranceDisplay"),
    ] {
        let view = super::identify_displays::identification_content("Control Room", name, None);
        window.set_default_size(w, h);
        window.set_child(Some(&view));
        settle();
        let label = find_label(&view, "identify-display-name").unwrap();
        let stack = label.parent().unwrap();
        let logo = stack.first_child().unwrap();
        let edge = view.width().min(view.height());
        assert!(edge > 0 && stack.height() <= view.height());
        assert!((logo.width() - view.width() * 3 / 5).abs() <= 2);
        let logo = logo.first_child().unwrap();
        assert!(
            logo.downcast_ref::<gtk::Picture>()
                .unwrap()
                .paintable()
                .is_some()
        );
        assert!(!label.layout().is_ellipsized(), "{name}");
        assert!(label.layout().pixel_size().0 <= view.width());
        if name.len() < 12 {
            assert!(label.height() >= edge / 8);
        }
        if let Some(dir) = std::env::var_os("BF_TEST_CAPTURE_DIR") {
            let paintable = gtk::WidgetPaintable::new(Some(&view));
            let snapshot = gtk::Snapshot::new();
            paintable.snapshot(&snapshot, view.width() as f64, view.height() as f64);
            let texture = window
                .renderer()
                .unwrap()
                .render_texture(&snapshot.to_node().unwrap(), None);
            texture
                .save_to_png(std::path::Path::new(&dir).join(format!("identify-{w}.png")))
                .unwrap();
        }
    }

    let view = super::placeholder(Some("No content assigned"));
    window.set_default_size(320, 180);
    window.set_child(Some(&view));
    settle();
    let label = find_label(&view, "bf-placeholder-text").unwrap();
    let frame = label.prev_sibling().unwrap();
    let mark = frame.first_child().unwrap();
    let side = view.width().min(view.height()) / 4;
    assert_eq!((mark.width(), mark.height()), (side, side));
    assert!(label.parent().unwrap().height() <= view.height());
}
