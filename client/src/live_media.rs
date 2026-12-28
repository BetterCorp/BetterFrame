//! Shared desktop video sources. The UI owns visibility, including cases where
//! several visible blocks share a single warm decoder on Linux.
use gstreamer::{self as gst, prelude::*};
use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
pub struct AudioGate(Arc<Mutex<AudioState>>);

#[derive(Default)]
struct AudioState {
    listeners: usize,
    volume: Option<gst::Element>,
    pending: Option<(gst::glib::WeakRef<gst::Pipeline>, gst::glib::WeakRef<gst::Pad>, bool)>,
}

impl AudioGate {
    pub fn listen(&self, visible: bool) {
        let mut state = self.0.lock().unwrap();
        if visible {
            state.listeners += 1;
        } else {
            state.listeners = state.listeners.saturating_sub(1);
        }
        if visible {
            if let Some((pipeline, pad, rtp)) = state.pending.take() {
                if let (Some(pipeline), Some(pad)) = (pipeline.upgrade(), pad.upgrade()) {
                    Self::link(&mut state, &pipeline, &pad, rtp);
                }
            }
        }
        if let Some(volume) = &state.volume {
            volume.set_property("mute", state.listeners == 0);
        }
    }

    fn attach(&self, pipeline: &gst::Pipeline, pad: &gst::Pad, rtp: bool) {
        // Create the branch only when an audio track actually exists. A
        // dangling sink would block preroll on video-only cameras.
        let mut state = self.0.lock().unwrap();
        if state.listeners == 0 && state.volume.is_none() {
            state.pending = Some((pipeline.downgrade(), pad.downgrade(), rtp));
            return;
        }
        Self::link(&mut state, pipeline, pad, rtp);
    }

    fn link(state: &mut AudioState, pipeline: &gst::Pipeline, pad: &gst::Pad, rtp: bool) {
        let branch = if let Some(branch) = pipeline.by_name("live-audio") {
            branch
        } else {
            let decode = if rtp { "decodebin ! " } else { "" };
            let description = format!(
                "queue leaky=downstream max-size-time=500000000 ! {decode}audioconvert ! audioresample ! volume name=level mute=true ! autoaudiosink"
            );
            let Ok(bin) = gst::parse::bin_from_description_with_name(&description, true, "live-audio") else { return };
            let Some(volume) = bin.by_name("level") else { return };
            volume.set_property("mute", state.listeners == 0);
            if pipeline.add(&bin).is_err() { return; }
            state.volume = Some(volume);
            bin.upcast()
        };
        let Some(target) = branch.static_pad("sink") else { return };
        if !target.is_linked() && pad.link(&target).is_ok() {
            let _ = branch.sync_state_with_parent();
        }
    }
}

pub(crate) const HTTP_SOURCE: &str = "live-http-source";

pub fn video_decoder(
    pipeline: &gst::Pipeline,
    uri: &str,
    username: Option<&str>,
    password: Option<&str>,
    audio: AudioGate,
) -> Result<gst::Element, String> {
    let weak = pipeline.downgrade();
    if uri.starts_with("https://") || uri.starts_with("http://") {
        let decode = gst::ElementFactory::make("uridecodebin3")
            .name(HTTP_SOURCE)
            .property("uri", uri).build().map_err(|e| e.to_string())?;
        pipeline.add(&decode).map_err(|e| e.to_string())?;
        decode.connect_pad_added(move |_, pad| {
            let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
            if caps.structure(0).is_some_and(|s| s.name().starts_with("audio/")) {
                if let Some(pipeline) = weak.upgrade() {
                    audio.attach(&pipeline, pad, false);
                }
            }
        });
        return Ok(decode);
    }
    let mut builder = gst::ElementFactory::make("rtspsrc")
        .property("location", uri)
        .property("latency", 300u32)
        .property_from_str("protocols", "tcp");
    if let Some(value) = username.filter(|v| !v.is_empty()) {
        builder = builder.property("user-id", value);
    }
    if let Some(value) = password.filter(|v| !v.is_empty()) {
        builder = builder.property("user-pw", value);
    }
    let src = builder.build().map_err(|e| e.to_string())?;
    let decode = gst::ElementFactory::make("decodebin").build().map_err(|e| e.to_string())?;
    pipeline.add_many([&src, &decode]).map_err(|e| e.to_string())?;
    let decoder = decode.downgrade();
    src.connect_pad_added(move |_, pad| {
        let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
        let text = caps.to_string();
        if text.contains("media=(string)audio") {
            if let Some(pipeline) = weak.upgrade() {
                audio.attach(&pipeline, pad, true);
            }
        } else if text.contains("media=(string)video") || text.contains("encoding-name=(string)H26") {
            if let Some(sink) = decoder.upgrade().and_then(|d| d.static_pad("sink")) {
                if !sink.is_linked() {
                    let _ = pad.link(&sink);
                }
            }
        }
    });
    Ok(decode)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_refresh_covers_secondary_http_hosts_and_targets_rtsp() {
        use crate::core::hostname_policy::{HostnamePolicy, HostnameRule, HostnameRuleKind};
        use crate::desktop_hostnames::stream_routes_changed;
        gst::init().unwrap();
        let routes = |ip: &str| HostnamePolicy {
            revision: "a".repeat(64),
            rules: vec![HostnameRule {
                hostname: "segments.example.test".into(),
                kind: HostnameRuleKind::Ip,
                value: ip.into(),
            }],
        }.routes().unwrap();
        let old = routes("192.0.2.1");
        let new = routes("192.0.2.2");
        for scheme in ["http", "https"] {
            let pipeline = gst::Pipeline::new();
            let uri = format!("{scheme}://live.example.test:8080/channel.m3u8");
            video_decoder(&pipeline, &uri, None, None, AudioGate::default()).unwrap();
            assert!(!stream_routes_changed(&pipeline, &old, &old));
            assert!(stream_routes_changed(&pipeline, &old, &new));
        }
        for (host, changed) in [("live.example.test", false), ("segments.example.test", true)] {
            let pipeline = gst::Pipeline::new();
            let uri = format!("rtsp://{host}/live");
            video_decoder(&pipeline, &uri, None, None, AudioGate::default()).unwrap();
            assert_eq!(stream_routes_changed(&pipeline, &old, &new), changed);
        }
    }

    #[test]
    fn only_visible_listeners_keep_a_shared_stream_audible() {
        let a = AudioGate::default();
        let b = a.clone();
        assert_eq!(a.0.lock().unwrap().listeners, 0);
        a.listen(true);
        b.listen(true);
        a.listen(false);
        assert_eq!(b.0.lock().unwrap().listeners, 1);
        b.listen(false);
        assert_eq!(a.0.lock().unwrap().listeners, 0);
    }
}
