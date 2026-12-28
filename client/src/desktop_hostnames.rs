use crate::core::hostname_policy::{HostnamePolicy, HostnameRoutes};
use crate::core::hostname_proxy::HostnameProxy;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};
use tokio::runtime::Runtime;

struct ContentNetwork {
    revision: String,
    routes: HostnameRoutes,
    proxy: Option<HostnameProxy>,
}

static CONTENT_NETWORK: Mutex<Option<ContentNetwork>> = Mutex::new(None);
static PROXY_RUNTIME: OnceLock<Result<Runtime, String>> = OnceLock::new();

pub(crate) fn apply(policy: &HostnamePolicy, server: &str, webkit: bool) -> Result<(), String> {
    let routes = policy.playback_routes(server).map_err(str::to_string)?;
    let mut slot = CONTENT_NETWORK.lock().map_err(|_| "Content network is unavailable")?;
    if slot.as_ref().is_some_and(|state| state.revision == policy.revision && state.routes == routes) {
        return Ok(());
    }

    let empty = routes.hostnames().next().is_none();
    let mut new_proxy = None;
    if !empty && slot.as_ref().is_none_or(|state| state.proxy.is_none()) {
        let runtime = PROXY_RUNTIME.get_or_init(|| tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2).enable_all().build().map_err(|error| error.to_string()));
        let runtime = runtime.as_ref().map_err(Clone::clone)?;
        let result = if webkit {
            runtime.block_on(HostnameProxy::start_with_system_dns(routes.clone()))
        } else {
            runtime.block_on(HostnameProxy::start(routes.clone()))
        };
        new_proxy = Some(result.map_err(|error| error.to_string())?);
    }

    if !empty || slot.as_ref().is_some_and(|state| state.routes.hostnames().next().is_some()) {
        crate::native_hostname_resolver::apply(&routes).map_err(str::to_string)?;
    }
    let proxy = if empty {
        None
    } else {
        slot.as_mut().and_then(|state| state.proxy.take()).or(new_proxy)
    };
    if let Some(proxy) = proxy.as_ref() {
        proxy.replace_routes(routes.clone());
    }
    *slot = Some(ContentNetwork { revision: policy.revision.clone(), routes, proxy });
    Ok(())
}

pub(crate) fn proxy_address() -> Option<SocketAddr> {
    CONTENT_NETWORK.lock().ok()?.as_ref()?.proxy.as_ref().map(HostnameProxy::address)
}

pub(crate) fn active_routes() -> HostnameRoutes {
    CONTENT_NETWORK.lock().ok().and_then(|state| state.as_ref().map(|state| state.routes.clone())).unwrap_or_default()
}

pub(crate) fn stream_routes_changed(
    pipeline: &gstreamer::Pipeline,
    previous: &HostnameRoutes,
    next: &HostnameRoutes,
) -> bool {
    use gstreamer::prelude::*;
    if previous == next { return false; }
    // Redirects, HLS variants and segments can use hosts absent from the initial URI.
    // GStreamer owns those connections, so recreate them on any effective route change.
    if pipeline.by_name(crate::live_media::HTTP_SOURCE).is_some() { return true; }
    rtsp_hostname(pipeline).is_some_and(|host| previous.destination(&host) != next.destination(&host))
}

fn rtsp_hostname(pipeline: &gstreamer::Pipeline) -> Option<String> {
    use gstreamer::prelude::*;
    let source = pipeline.iterate_sources().into_iter()
        .filter_map(Result::ok)
        .find(|element| element.factory().is_some_and(|factory| factory.name() == "rtspsrc"))?;
    let uri = source.property::<Option<String>>("location")?;
    url::Url::parse(&uri).ok()?.host_str().map(str::to_string)
}
