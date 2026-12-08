use crate::hostname_policy::HostnameRoutes;
use http_body_util::{BodyExt, Full, combinators::UnsyncBoxBody};
use hyper::{Method, Request, Response, StatusCode, Uri, body::{Bytes, Incoming}, client::conn, header, server, service::service_fn, upgrade};
use hyper_util::rt::TokioIo;
use std::{convert::Infallible, io, net::{Ipv4Addr, SocketAddr}, sync::Arc, time::Duration};
use tokio::{net::{TcpListener, TcpStream}, sync::{Semaphore, watch}, task::JoinHandle, time::timeout};

type ProxyBody = UnsyncBoxBody<Bytes, hyper::Error>;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub struct HostnameProxy {
    address: SocketAddr,
    routes: watch::Sender<HostnameRoutes>,
    listener: JoinHandle<()>,
}

impl HostnameProxy {
    pub async fn start(routes: HostnameRoutes) -> io::Result<Self> {
        Self::listen(routes, false).await
    }

    /// WebKit's session proxy receives other URLs alongside managed hostnames.
    /// Their endpoints use the operating system resolver.
    pub async fn start_with_system_dns(routes: HostnameRoutes) -> io::Result<Self> {
        Self::listen(routes, true).await
    }

    async fn listen(routes: HostnameRoutes, system_dns: bool) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let address = listener.local_addr()?;
        let (routes, receiver) = watch::channel(routes);
        let limit = Arc::new(Semaphore::new(64));
        let listener = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let Ok(permit) = limit.clone().try_acquire_owned() else { continue };
                let routes = receiver.clone();
                tokio::spawn(async move {
                    let permit = Arc::new(permit);
                    let service = service_fn(|request| handle_request(request, routes.clone(), permit.clone(), system_dns));
                    let _ = server::conn::http1::Builder::new()
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await;
                    drop(permit);
                });
            }
        });
        Ok(Self { address, routes, listener })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn replace_routes(&self, routes: HostnameRoutes) {
        self.routes.send_if_modified(|current| {
            if *current == routes { return false; }
            *current = routes;
            true
        });
    }
}

impl Drop for HostnameProxy {
    fn drop(&mut self) {
        self.replace_routes(HostnameRoutes::default());
        self.listener.abort();
    }
}

async fn handle_request(
    request: Request<Incoming>,
    mut routes: watch::Receiver<HostnameRoutes>,
    permit: Arc<tokio::sync::OwnedSemaphorePermit>,
    system_dns: bool,
) -> Result<Response<ProxyBody>, Infallible> {
    let connect = request.method() == Method::CONNECT;
    let Some(authority) = request.uri().authority() else {
        return Ok(error_response(StatusCode::BAD_REQUEST));
    };
    let port = if connect && request.uri().scheme().is_none() {
        let Some(port) = authority.port_u16() else { return Ok(error_response(StatusCode::BAD_REQUEST)); };
        port
    } else if !connect && request.uri().scheme_str() == Some("http") {
        authority.port_u16().unwrap_or(80)
    } else {
        return Ok(error_response(StatusCode::BAD_REQUEST));
    };
    let hostname = authority.host().to_string();
    let destination = route_target(&routes.borrow_and_update(), &hostname, system_dns).map(str::to_string);
    let Some(destination) = destination else {
        return Ok(error_response(StatusCode::FORBIDDEN));
    };
    let upstream = TcpStream::connect((destination.as_str(), port));
    let remote = tokio::select! {
        result = timeout(CONNECT_TIMEOUT, upstream) => match result {
            Ok(Ok(stream)) => stream,
            Ok(Err(_)) => return Ok(error_response(StatusCode::BAD_GATEWAY)),
            Err(_) => return Ok(error_response(StatusCode::GATEWAY_TIMEOUT)),
        },
        _ = route_changed(routes.clone(), &hostname, &destination, system_dns) => return Ok(error_response(StatusCode::BAD_GATEWAY)),
    };
    let response = if connect {
        tunnel(request, remote, routes, hostname, destination, permit, system_dns)
    } else {
        forward_http(request, remote, routes, hostname, destination, permit, system_dns).await
    };
    Ok(response)
}

fn tunnel(
    request: Request<Incoming>,
    mut remote: TcpStream,
    routes: watch::Receiver<HostnameRoutes>,
    hostname: String,
    destination: String,
    permit: Arc<tokio::sync::OwnedSemaphorePermit>,
    system_dns: bool,
) -> Response<ProxyBody> {
    tokio::spawn(async move {
        let _permit = permit;
        if let Ok(upgraded) = upgrade::on(request).await {
            let mut client = TokioIo::new(upgraded);
            tokio::select! {
                _ = tokio::io::copy_bidirectional(&mut client, &mut remote) => {},
                _ = route_changed(routes, &hostname, &destination, system_dns) => {},
            }
        }
    });
    response(StatusCode::OK)
}

async fn forward_http(
    mut request: Request<Incoming>,
    remote: TcpStream,
    routes: watch::Receiver<HostnameRoutes>,
    hostname: String,
    destination: String,
    permit: Arc<tokio::sync::OwnedSemaphorePermit>,
    system_dns: bool,
) -> Response<ProxyBody> {
    let Some(authority) = request.uri().authority().cloned() else {
        return error_response(StatusCode::BAD_REQUEST);
    };
    let path = request.uri().path_and_query().map_or("/", |path| path.as_str());
    let Ok(path) = path.parse::<Uri>() else { return error_response(StatusCode::BAD_REQUEST); };
    let Ok(host) = authority.as_str().parse::<header::HeaderValue>() else {
        return error_response(StatusCode::BAD_REQUEST);
    };
    let websocket = request.headers().get(header::UPGRADE)
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"));
    *request.uri_mut() = path;
    remove_hop_headers(request.headers_mut(), websocket);
    request.headers_mut().insert(header::HOST, host);
    let incoming_upgrade = websocket.then(|| upgrade::on(&mut request));

    let Ok((mut sender, connection)) = conn::http1::handshake(TokioIo::new(remote)).await else {
        return error_response(StatusCode::BAD_GATEWAY);
    };
    let monitored_routes = routes.clone();
    let monitored_hostname = hostname.clone();
    let monitored_destination = destination.clone();
    tokio::spawn(async move {
        tokio::select! {
            _ = connection.with_upgrades() => {},
            _ = route_changed(monitored_routes, &monitored_hostname, &monitored_destination, system_dns) => {},
        }
    });

    let Ok(mut response) = sender.send_request(request).await else {
        return error_response(StatusCode::BAD_GATEWAY);
    };
    let upgrading = response.status() == StatusCode::SWITCHING_PROTOCOLS;
    if upgrading {
        let Some(incoming_upgrade) = incoming_upgrade else { return error_response(StatusCode::BAD_GATEWAY); };
        let outgoing_upgrade = upgrade::on(&mut response);
        tokio::spawn(async move {
            let _permit = permit;
            if let (Ok(client), Ok(upstream)) = tokio::join!(incoming_upgrade, outgoing_upgrade) {
                let mut client = TokioIo::new(client);
                let mut upstream = TokioIo::new(upstream);
                tokio::select! {
                    _ = tokio::io::copy_bidirectional(&mut client, &mut upstream) => {},
                    _ = route_changed(routes, &hostname, &destination, system_dns) => {},
                }
            }
        });
    }
    remove_hop_headers(response.headers_mut(), upgrading);
    response.map(BodyExt::boxed_unsync)
}

fn remove_hop_headers(headers: &mut header::HeaderMap, upgrade: bool) {
    let nominated: Vec<_> = headers.get_all(header::CONNECTION).iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| name.trim().parse::<header::HeaderName>().ok())
        .collect();
    for name in nominated {
        if !upgrade || name != header::UPGRADE { headers.remove(name); }
    }
    for name in ["connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "proxy-connection", "te", "trailer", "transfer-encoding"] {
        headers.remove(name);
    }
    if upgrade {
        headers.insert(header::CONNECTION, header::HeaderValue::from_static("upgrade"));
    } else {
        headers.remove(header::UPGRADE);
        headers.insert(header::CONNECTION, header::HeaderValue::from_static("close"));
    }
}

fn route_target<'a>(routes: &'a HostnameRoutes, hostname: &'a str, system_dns: bool) -> Option<&'a str> {
    routes.destination(hostname).or_else(|| system_dns.then(|| hostname.trim_start_matches('[').trim_end_matches(']')))
}

async fn route_changed(mut routes: watch::Receiver<HostnameRoutes>, hostname: &str, destination: &str, system_dns: bool) {
    loop {
        if route_target(&routes.borrow_and_update(), hostname, system_dns) != Some(destination) { return; }
        if routes.changed().await.is_err() { return; }
    }
}

fn response(status: StatusCode) -> Response<ProxyBody> {
    let mut response = Response::new(Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync());
    *response.status_mut() = status;
    response
}

fn error_response(status: StatusCode) -> Response<ProxyBody> {
    let mut response = response(status);
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hostname_policy::{HostnamePolicy, HostnameRule, HostnameRuleKind};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn rules(ip: &str) -> HostnameRoutes {
        HostnamePolicy {
            revision: "a".repeat(64),
            rules: vec![HostnameRule {
                hostname: "camera.site.example".into(),
                kind: HostnameRuleKind::Ip,
                value: ip.into(),
            }],
        }
        .routes()
        .unwrap()
    }

    async fn read_headers(stream: &mut TcpStream) -> String {
        let mut bytes = vec![];
        while !bytes.ends_with(b"\r\n\r\n") {
            bytes.push(stream.read_u8().await.unwrap());
        }
        String::from_utf8(bytes).unwrap()
    }

    #[tokio::test]
    async fn streams_http_with_the_original_host_and_filters_proxy_headers() {
        let backend = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = backend.local_addr().unwrap().port();
        let proxy = HostnameProxy::start(rules("127.0.0.1")).await.unwrap();
        let mut browser = TcpStream::connect(proxy.address()).await.unwrap();
        let upstream = tokio::spawn(async move {
            let (mut socket, _) = backend.accept().await.unwrap();
            let request = read_headers(&mut socket).await.to_lowercase();
            assert!(request.starts_with("get /marker?x=1 http/1.1\r\n"));
            assert!(request.contains(&format!("host: camera.site.example:{port}\r\n")));
            assert!(request.contains("authorization: basic fixture\r\n"));
            assert!(!request.contains("proxy-authorization"));
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nmarker").await.unwrap();
        });
        browser.write_all(format!(
            "GET http://camera.site.example:{port}/marker?x=1 HTTP/1.1\r\nHost: camera.site.example:{port}\r\nAuthorization: Basic fixture\r\nProxy-Authorization: Basic proxy-only\r\n\r\n"
        ).as_bytes()).await.unwrap();
        assert!(read_headers(&mut browser).await.starts_with("HTTP/1.1 200"));
        let mut data = [0; 6];
        browser.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, b"marker");
        upstream.await.unwrap();
    }

    #[tokio::test]
    async fn tunnels_bytes_and_closes_only_when_the_target_changes() {
        let backend = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = backend.local_addr().unwrap().port();
        let proxy = HostnameProxy::start(rules("127.0.0.1")).await.unwrap();
        let mut browser = TcpStream::connect(proxy.address()).await.unwrap();
        browser.write_all(format!(
            "CONNECT camera.site.example:{port} HTTP/1.1\r\nHost: camera.site.example:{port}\r\n\r\n"
        ).as_bytes()).await.unwrap();
        let (mut upstream, _) = backend.accept().await.unwrap();
        assert!(read_headers(&mut browser).await.starts_with("HTTP/1.1 200"));
        let mut packet = [0; 4];
        proxy.replace_routes(rules("127.0.0.1"));
        browser.write_all(b"flow").await.unwrap();
        upstream.read_exact(&mut packet).await.unwrap();
        assert_eq!(&packet, b"flow");
        upstream.write_all(b"back").await.unwrap();
        browser.read_exact(&mut packet).await.unwrap();
        assert_eq!(&packet, b"back");
        proxy.replace_routes(HostnameRoutes::default());
        let closed = timeout(Duration::from_secs(2), browser.read(&mut packet)).await.unwrap().unwrap();
        assert_eq!(closed, 0);

        let mut retry = TcpStream::connect(proxy.address()).await.unwrap();
        retry.write_all(format!("CONNECT camera.site.example:{port} HTTP/1.1\r\n\r\n").as_bytes()).await.unwrap();
        assert!(read_headers(&mut retry).await.starts_with("HTTP/1.1 403"));
    }
}
