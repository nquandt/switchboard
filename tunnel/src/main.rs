//! mcp-tunnel: the iroh tunnel between switchboard and MCP hosts in sandboxes.
//!
//! `mcp-tunnel host` runs in a sandbox. It dials the gateway, says hello, and pipes each stream that the
//! gateway opens to the local MCP server (the adapter).
//!
//! `mcp-tunnel gateway` runs next to switchboard. It accepts hosts after a hello check by switchboard, and it
//! serves HTTP on localhost: `/h/<name>/<path>` goes to the host `<name>`, one stream for each request.
//!
//! See docs/mcp-hosts.md.

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail};
use bytes::Bytes;
use clap::{Args, Parser, Subcommand};
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use hyper::{
    Request, Response, StatusCode,
    body::Incoming,
    header::{CONNECTION, CONTENT_TYPE, HOST, HeaderValue},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use iroh::{
    Endpoint, EndpointAddr, EndpointId, SecretKey,
    endpoint::{Connection, QuicTransportConfig, RecvStream, SendStream, VarInt, presets},
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::AsyncWriteExt,
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tracing::{debug, info, warn};

const ALPN: &[u8] = b"switchboard/mcp-host/1";
const HELLO_MAX: usize = 4096;
const KEEP_ALIVE: Duration = Duration::from_secs(5);
/// A suspended sandbox does not close its connection: the gateway sees it only at the idle timeout.
const IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(10);
const BACKOFF_MIN: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const READY_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const READY_BACKOFF_MIN: Duration = Duration::from_millis(100);
const READY_BACKOFF_MAX: Duration = Duration::from_secs(1);

#[derive(Parser)]
#[command(version, about = "iroh tunnel between switchboard and MCP hosts in sandboxes")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run in the sandbox: dial the gateway and pipe its streams to the local MCP server.
    Host(HostArgs),
    /// Run next to switchboard: accept hosts and serve HTTP on localhost.
    Gateway(GatewayArgs),
    /// Print the endpoint ID of a key (makes the key file when it is missing).
    Id(KeyArgs),
}

#[derive(Args, Clone)]
struct KeyArgs {
    /// The secret key in hex. Takes priority over the key file.
    #[arg(long, env = "MCP_TUNNEL_SECRET", hide_env_values = true)]
    secret: Option<String>,
    /// The file with the secret key in hex. Made on the first start.
    #[arg(long, env = "MCP_TUNNEL_KEY_FILE")]
    key_file: Option<PathBuf>,
}

#[derive(Args, Clone)]
struct HostArgs {
    #[command(flatten)]
    key: KeyArgs,
    /// The endpoint ID of the gateway.
    #[arg(long, env = "GATEWAY_ID")]
    gateway_id: String,
    /// The name of this host, as switchboard knows it.
    #[arg(long, env = "HOST_NAME")]
    name: String,
    /// The one-time join token for the first hello.
    #[arg(long, env = "JOIN_TOKEN", hide_env_values = true)]
    join_token: Option<String>,
    /// The local MCP server.
    #[arg(long, env = "MCP_HOST_TARGET", default_value = "127.0.0.1:8090")]
    target: String,
    /// The HTTP path on the local MCP server that answers 2xx when it is ready. The host says hello only after it
    /// answers. Empty: wait only until the port accepts a connection.
    #[arg(long, env = "MCP_HOST_READY_PATH", default_value = "/healthz")]
    ready_path: String,
    /// How long to wait for the local MCP server before the hello (seconds). After that the host says hello anyway.
    #[arg(long, env = "MCP_HOST_READY_TIMEOUT", default_value_t = 120)]
    ready_timeout: u64,
}

#[derive(Args, Clone)]
struct GatewayArgs {
    #[command(flatten)]
    key: KeyArgs,
    /// The HTTP address for switchboard (keep it on localhost).
    #[arg(long, env = "MCP_TUNNEL_LISTEN", default_value = "127.0.0.1:8092")]
    listen: SocketAddr,
    /// The switchboard URL that checks a hello, for example http://127.0.0.1:8093/internal/hosts/hello.
    #[arg(long, env = "MCP_TUNNEL_CONTROL_URL")]
    control_url: Option<hyper::Uri>,
    /// The bearer token for the control URL.
    #[arg(long, env = "MCP_TUNNEL_CONTROL_TOKEN", hide_env_values = true)]
    control_token: Option<String>,
    /// Accept each host without a check. For local tests only.
    #[arg(long)]
    insecure_accept_all: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    join_token: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct HelloReply {
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,iroh=warn,noq=warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    match Cli::parse().command {
        Command::Host(a) => run_host(a).await,
        Command::Gateway(a) => run_gateway(a).await,
        Command::Id(a) => {
            println!("{}", load_key(&a)?.public());
            Ok(())
        }
    }
}

// ---------------------------------------------------------------- keys and endpoint

fn load_key(a: &KeyArgs) -> Result<SecretKey> {
    if let Some(hex) = &a.secret {
        return parse_key(hex);
    }
    let path = a.key_file.as_deref().context("give --secret or --key-file")?;
    match std::fs::read_to_string(path) {
        Ok(text) => parse_key(&text).with_context(|| format!("key file {}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            write_private(path, &hex::encode(key.to_bytes()))?;
            info!(path = %path.display(), "made a new key");
            Ok(key)
        }
        Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
    }
}

fn parse_key(hex_text: &str) -> Result<SecretKey> {
    let bytes: [u8; 32] = hex::decode(hex_text.trim())
        .context("the key is not hex")?
        .try_into()
        .map_err(|_| anyhow!("the key must be 32 bytes"))?;
    Ok(SecretKey::from_bytes(&bytes))
}

fn write_private(path: &Path, text: &str) -> Result<()> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    let mut file = options.open(path).with_context(|| format!("make {}", path.display()))?;
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    Ok(())
}

async fn make_endpoint(key: SecretKey, alpns: Vec<Vec<u8>>) -> Result<Endpoint> {
    let transport = QuicTransportConfig::builder()
        .keep_alive_interval(KEEP_ALIVE)
        .max_idle_timeout(Some(IDLE_TIMEOUT.try_into()?))
        .build();
    Endpoint::builder(presets::N0)
        .secret_key(key)
        .alpns(alpns)
        .transport_config(transport)
        .bind()
        .await
        .map_err(|e| anyhow!("bind the iroh endpoint: {e}"))
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

// ---------------------------------------------------------------- host

async fn run_host(a: HostArgs) -> Result<()> {
    if !valid_name(&a.name) {
        bail!("the host name must be 1-63 characters a-z, 0-9 or -");
    }
    let gateway: EndpointId = a.gateway_id.trim().parse().map_err(|e| anyhow!("GATEWAY_ID: {e}"))?;
    let key = load_key(&a.key)?;
    info!(endpoint = %key.public(), name = %a.name, %gateway, "host start");
    let endpoint = make_endpoint(key, vec![]).await?;
    let ready_limit = Duration::from_secs(a.ready_timeout);
    let mut backoff = BACKOFF_MIN;
    loop {
        // The gateway sends requests as soon as the hello is done: say hello only when the local server answers,
        // else the first request of a new sandbox fails (the adapter starts at the same time as the tunnel).
        wait_ready(&a.target, &a.ready_path, ready_limit).await;
        match host_session(&endpoint, gateway, &a).await {
            Ok(()) => {
                info!("the gateway connection closed");
                backoff = BACKOFF_MIN;
            }
            Err(e) => warn!("{e:#}"),
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

/// One connection to the gateway. Returns Ok after the gateway accepted the hello and the connection closed.
async fn host_session(endpoint: &Endpoint, gateway: EndpointId, a: &HostArgs) -> Result<()> {
    let conn = endpoint
        .connect(EndpointAddr::new(gateway), ALPN)
        .await
        .map_err(|e| anyhow!("connect to the gateway: {e}"))?;
    let (mut send, mut recv) = conn.open_bi().await.context("open the hello stream")?;
    let hello = Hello { name: a.name.clone(), join_token: a.join_token.clone() };
    send.write_all(&serde_json::to_vec(&hello)?).await?;
    send.finish()?;
    let reply = timeout(HELLO_TIMEOUT, recv.read_to_end(HELLO_MAX))
        .await
        .context("no hello reply")??;
    let reply: HelloReply = serde_json::from_slice(&reply).context("bad hello reply")?;
    if !reply.ok {
        bail!("the gateway refused this host: {}", reply.error.unwrap_or_default());
    }
    info!("connected to the gateway");
    loop {
        let (send, recv) = match conn.accept_bi().await {
            Ok(streams) => streams,
            Err(e) => {
                debug!("accept: {e}");
                return Ok(());
            }
        };
        let target = a.target.clone();
        tokio::spawn(async move {
            if let Err(e) = pipe_to_tcp(send, recv, &target).await {
                debug!("stream: {e:#}");
            }
        });
    }
}

/// Wait until the local MCP server is ready: `GET <path>` answers 2xx (or, with an empty path, the port accepts a
/// connection). Polls with a short backoff. Returns false when `limit` passed first.
async fn wait_ready(target: &str, path: &str, limit: Duration) -> bool {
    let start = tokio::time::Instant::now();
    let mut backoff = READY_BACKOFF_MIN;
    let mut tries = 0u32;
    loop {
        tries += 1;
        let last = match timeout(READY_PROBE_TIMEOUT, probe(target, path)).await {
            Ok(Ok(())) => {
                if tries > 1 {
                    info!(target, waited_ms = start.elapsed().as_millis() as u64, tries, "the local MCP server is ready");
                } else {
                    debug!(target, "the local MCP server is ready");
                }
                return true;
            }
            Ok(Err(e)) => format!("{e:#}"),
            Err(_) => "no answer".to_string(),
        };
        if tries == 1 {
            info!(target, path, "waiting for the local MCP server: {last}");
        }
        if start.elapsed() + backoff > limit {
            warn!(target, path, tries, "the local MCP server is not ready after {limit:?} ({last}); hello anyway");
            return false;
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(READY_BACKOFF_MAX);
    }
}

/// One readiness check of the local MCP server.
async fn probe(target: &str, path: &str) -> Result<()> {
    let stream = TcpStream::connect(target).await.with_context(|| format!("connect to {target}"))?;
    if path.is_empty() {
        return Ok(());
    }
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let req = Request::get(path)
        .header(HOST, "localhost")
        .header(CONNECTION, "close")
        .body(Full::new(Bytes::new()))?;
    let res = sender.send_request(req).await?;
    if res.status().is_success() {
        Ok(())
    } else {
        bail!("GET {path} answered {}", res.status())
    }
}

async fn pipe_to_tcp(mut send: SendStream, mut recv: RecvStream, target: &str) -> Result<()> {
    let tcp = match TcpStream::connect(target).await {
        Ok(tcp) => tcp,
        Err(e) => {
            send.reset(VarInt::from_u32(1)).ok();
            return Err(e).with_context(|| format!("connect to {target}"));
        }
    };
    let (mut tcp_read, mut tcp_write) = tcp.into_split();
    let up = async {
        tokio::io::copy(&mut recv, &mut tcp_write).await?;
        tcp_write.shutdown().await?;
        anyhow::Ok(())
    };
    let down = async {
        tokio::io::copy(&mut tcp_read, &mut send).await?;
        send.finish()?;
        anyhow::Ok(())
    };
    let (up, down) = tokio::join!(up, down);
    up.and(down)
}

// ---------------------------------------------------------------- gateway

struct Gateway {
    endpoint_id: EndpointId,
    hosts: Mutex<HashMap<String, Connection>>,
    control_url: Option<hyper::Uri>,
    control_token: Option<String>,
    accept_all: bool,
}

type Body = BoxBody<Bytes, hyper::Error>;

async fn run_gateway(a: GatewayArgs) -> Result<()> {
    if a.control_url.is_none() && !a.insecure_accept_all {
        bail!("give --control-url (or --insecure-accept-all for a local test)");
    }
    let key = load_key(&a.key)?;
    let endpoint = make_endpoint(key, vec![ALPN.to_vec()]).await?;
    let gateway = Arc::new(Gateway {
        endpoint_id: endpoint.id(),
        hosts: Mutex::new(HashMap::new()),
        control_url: a.control_url,
        control_token: a.control_token,
        accept_all: a.insecure_accept_all,
    });
    if gateway.accept_all {
        warn!("the gateway accepts each host without a check");
    }
    info!(endpoint = %gateway.endpoint_id, listen = %a.listen, "gateway start");

    let accept = {
        let gateway = gateway.clone();
        let endpoint = endpoint.clone();
        tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                let gateway = gateway.clone();
                tokio::spawn(async move {
                    let accepting = match incoming.accept() {
                        Ok(accepting) => accepting,
                        Err(e) => return warn!("accept: {e}"),
                    };
                    let conn = match accepting.await {
                        Ok(conn) => conn,
                        Err(e) => return warn!("handshake: {e}"),
                    };
                    if let Err(e) = serve_host(gateway, conn).await {
                        warn!("{e:#}");
                    }
                });
            }
        })
    };

    let listener = TcpListener::bind(a.listen).await.with_context(|| format!("listen on {}", a.listen))?;
    let serve = async {
        loop {
            let (stream, _) = listener.accept().await?;
            let gateway = gateway.clone();
            tokio::spawn(async move {
                let service = service_fn(move |req| handle_http(gateway.clone(), req));
                if let Err(e) = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await
                {
                    debug!("http: {e}");
                }
            });
        }
        #[allow(unreachable_code)]
        anyhow::Ok(())
    };
    tokio::select! {
        r = serve => r?,
        _ = accept => bail!("the iroh endpoint closed"),
        _ = shutdown_signal() => info!("stop"),
    }
    endpoint.close().await;
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

/// Read the hello of a new host, ask switchboard, and keep the connection until it closes.
async fn serve_host(gateway: Arc<Gateway>, conn: Connection) -> Result<()> {
    let remote = conn.remote_id();
    let (mut send, mut recv) = timeout(HELLO_TIMEOUT, conn.accept_bi())
        .await
        .with_context(|| format!("{remote}: no hello"))??;
    let hello = timeout(HELLO_TIMEOUT, recv.read_to_end(HELLO_MAX))
        .await
        .with_context(|| format!("{remote}: no hello"))??;
    let hello: Hello = serde_json::from_slice(&hello).with_context(|| format!("{remote}: bad hello"))?;
    let name = hello.name.clone();
    let verdict = if valid_name(&name) {
        gateway.check(&hello, remote).await
    } else {
        Err(anyhow!("bad host name"))
    };
    let reply = match &verdict {
        Ok(()) => HelloReply { ok: true, error: None },
        Err(e) => HelloReply { ok: false, error: Some(e.to_string()) },
    };
    send.write_all(&serde_json::to_vec(&reply)?).await?;
    send.finish()?;
    if let Err(e) = verdict {
        let _ = timeout(Duration::from_secs(2), send.stopped()).await;
        conn.close(VarInt::from_u32(1), b"refused");
        bail!("refused host {name:?} ({remote}): {e:#}");
    }

    let id = conn.stable_id();
    let old = gateway.hosts.lock().unwrap().insert(name.clone(), conn.clone());
    if let Some(old) = old {
        old.close(VarInt::from_u32(2), b"replaced");
    }
    info!(host = %name, endpoint = %remote, "host connected");
    let reason = conn.closed().await;
    {
        let mut hosts = gateway.hosts.lock().unwrap();
        if hosts.get(&name).map(|c| c.stable_id()) == Some(id) {
            hosts.remove(&name);
        }
    }
    info!(host = %name, "host disconnected: {reason}");
    Ok(())
}

impl Gateway {
    async fn check(&self, hello: &Hello, remote: EndpointId) -> Result<()> {
        if self.accept_all {
            return Ok(());
        }
        let url = self.control_url.as_ref().context("no control URL")?;
        let body = serde_json::json!({
            "name": hello.name,
            "endpointId": remote.to_string(),
            "joinToken": hello.join_token,
        });
        let status = timeout(CONTROL_TIMEOUT, post_json(url, self.control_token.as_deref(), &body))
            .await
            .context("the control URL did not answer")??;
        if status.is_success() {
            Ok(())
        } else {
            bail!("switchboard refused the host ({status})")
        }
    }

    fn connection(&self, name: &str) -> Option<Connection> {
        self.hosts.lock().unwrap().get(name).cloned()
    }

    fn forget(&self, name: &str, conn: &Connection) {
        let mut hosts = self.hosts.lock().unwrap();
        if hosts.get(name).map(|c| c.stable_id()) == Some(conn.stable_id()) {
            hosts.remove(name);
        }
    }
}

async fn post_json(url: &hyper::Uri, token: Option<&str>, body: &serde_json::Value) -> Result<StatusCode> {
    let host = url.host().context("the control URL has no host")?;
    let port = url.port_u16().unwrap_or(80);
    let stream = TcpStream::connect((host, port)).await.context("connect to the control URL")?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(conn);
    let path = url.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let mut req = Request::post(path)
        .header(HOST, format!("{host}:{port}"))
        .header(CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    let res = sender.send_request(req.body(Full::new(Bytes::from(serde_json::to_vec(body)?)))?).await?;
    Ok(res.status())
}

fn full(status: StatusCode, content_type: &str, body: impl Into<Bytes>) -> Response<Body> {
    let mut res = Response::new(Full::new(body.into()).map_err(|never| match never {}).boxed());
    *res.status_mut() = status;
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_str(content_type).unwrap());
    res
}

fn json(status: StatusCode, value: serde_json::Value) -> Response<Body> {
    full(status, "application/json", value.to_string())
}

fn offline(name: &str) -> Response<Body> {
    let mut res = json(
        StatusCode::SERVICE_UNAVAILABLE,
        serde_json::json!({ "error": "host offline", "host": name }),
    );
    res.headers_mut().insert("x-mcp-host", HeaderValue::from_static("offline"));
    res
}

async fn handle_http(gateway: Arc<Gateway>, req: Request<Incoming>) -> Result<Response<Body>, hyper::Error> {
    let path = req.uri().path().to_string();
    if path == "/info" {
        return Ok(json(
            StatusCode::OK,
            serde_json::json!({ "endpointId": gateway.endpoint_id.to_string() }),
        ));
    }
    if let Some(name) = path.strip_prefix("/hosts/") {
        let connected = gateway.connection(name).is_some();
        return Ok(json(StatusCode::OK, serde_json::json!({ "name": name, "connected": connected })));
    }
    let Some(rest) = path.strip_prefix("/h/") else {
        return Ok(full(StatusCode::NOT_FOUND, "text/plain", "not found"));
    };
    let (name, tail) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let Some(conn) = gateway.connection(name) else {
        return Ok(offline(name));
    };
    let streams = match timeout(OPEN_TIMEOUT, conn.open_bi()).await {
        Ok(Ok(streams)) => streams,
        Ok(Err(e)) => {
            debug!(host = name, "open stream: {e}");
            gateway.forget(name, &conn);
            return Ok(offline(name));
        }
        Err(_) => {
            gateway.forget(name, &conn);
            conn.close(VarInt::from_u32(3), b"no stream");
            return Ok(offline(name));
        }
    };
    match forward(streams, req, tail).await {
        Ok(res) => Ok(res),
        Err(e) if conn.close_reason().is_some() => {
            // The host went away (a suspended sandbox): offline, so that switchboard resumes it and calls again.
            info!(host = name, "forward on a closed connection: {e:#}");
            gateway.forget(name, &conn);
            Ok(offline(name))
        }
        Err(e) => {
            warn!(host = name, "forward: {e:#}");
            Ok(json(StatusCode::BAD_GATEWAY, serde_json::json!({ "error": "host stream failed", "host": name })))
        }
    }
}

async fn forward(
    (send, recv): (SendStream, RecvStream),
    req: Request<Incoming>,
    tail: &str,
) -> Result<Response<Body>> {
    let io = TokioIo::new(tokio::io::join(recv, send));
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await?;
    tokio::spawn(async move {
        if let Err(e) = conn.await {
            debug!("host stream: {e}");
        }
    });
    let (mut parts, body) = req.into_parts();
    let path = match parts.uri.query() {
        Some(q) => format!("{tail}?{q}"),
        None => tail.to_string(),
    };
    parts.uri = path.parse()?;
    parts.headers.insert(HOST, HeaderValue::from_static("localhost"));
    parts.headers.insert(CONNECTION, HeaderValue::from_static("close"));
    let res = sender.send_request(Request::from_parts(parts, body)).await?;
    Ok(res.map(|b| b.boxed()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A local HTTP server: `GET /healthz` answers `status`, after `delay` (the server is not listening before).
    async fn server_later(delay: Duration, status: StatusCode) -> String {
        // Reserve a free port, then free it until the server starts.
        let addr = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let listener = TcpListener::bind(addr).await.unwrap();
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let service = service_fn(move |req: Request<Incoming>| async move {
                        let status = if req.uri().path() == "/healthz" { status } else { StatusCode::NOT_FOUND };
                        Ok::<_, hyper::Error>(full(status, "text/plain", "x"))
                    });
                    let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
                });
            }
        });
        addr.to_string()
    }

    #[tokio::test]
    async fn waits_until_the_local_server_answers() {
        let target = server_later(Duration::from_millis(400), StatusCode::OK).await;
        let start = std::time::Instant::now();
        assert!(wait_ready(&target, "/healthz", Duration::from_secs(10)).await);
        assert!(start.elapsed() >= Duration::from_millis(400));
        // Ready at once the next time.
        let start = std::time::Instant::now();
        assert!(wait_ready(&target, "/healthz", Duration::from_secs(10)).await);
        assert!(start.elapsed() < Duration::from_millis(400));
    }

    #[tokio::test]
    async fn gives_up_after_the_limit() {
        let target = server_later(Duration::from_secs(3600), StatusCode::OK).await;
        let start = std::time::Instant::now();
        assert!(!wait_ready(&target, "/healthz", Duration::from_millis(500)).await);
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn a_listening_server_that_is_not_ready_is_not_ready() {
        let target = server_later(Duration::ZERO, StatusCode::SERVICE_UNAVAILABLE).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(probe(&target, "/healthz").await.is_err());
        assert!(!wait_ready(&target, "/healthz", Duration::from_millis(300)).await);
        // With no path, a port that accepts a connection is enough.
        assert!(wait_ready(&target, "", Duration::from_millis(300)).await);
    }

    #[test]
    fn host_args_have_ready_defaults() {
        let cli = Cli::try_parse_from(["mcp-tunnel", "host", "--gateway-id", "x", "--name", "h-1", "--secret", "00"]).unwrap();
        let Command::Host(a) = cli.command else { panic!("not host") };
        assert_eq!(a.ready_path, "/healthz");
        assert_eq!(a.ready_timeout, 120);
        assert_eq!(a.target, "127.0.0.1:8090");
    }
}
