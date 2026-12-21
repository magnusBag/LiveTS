//! WebSocket broker core.
//!
//! Plain Rust (no napi types) so it can be unit-tested; the napi wrapper
//! `LiveTSWebSocketBroker` in `lib.rs` owns a runtime and calls into this.

use crate::connection::{CloseReason, ConnectionManager};
use crate::ratelimit::{drop_replies, is_ping, ConnLimiter, ConnRateLimit, Verdict};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{interval_at, sleep_until, timeout, Instant, MissedTickBehavior};
use tokio_tungstenite::accept_hdr_async_with_config;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use uuid::Uuid;

/// Events delivered to the application (serialized to JSON for JS).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum BrokerEvent {
    Connected {
        connection_id: String,
        /// Peer IP address of the TCP connection.
        remote_addr: String,
        /// `X-Forwarded-For` of the upgrade request, if any (only meaningful
        /// behind a trusted proxy).
        #[serde(skip_serializing_if = "Option::is_none")]
        forwarded_for: Option<String>,
    },
    Message {
        connection_id: String,
        data: String,
    },
    /// Inbound frames were dropped by the per-connection rate limit
    /// (`dropped` since the last report), or the connection is being closed
    /// for flooding (`closed`). Reported at most once per notice interval.
    RateLimited {
        connection_id: String,
        dropped: u32,
        closed: bool,
    },
    Closed {
        connection_id: String,
    },
}

/// Callback receiving broker events. Must not block.
pub type EventSink = Arc<dyn Fn(BrokerEvent) + Send + Sync>;

/// Broker configuration.
#[derive(Debug, Clone)]
pub struct BrokerConfig {
    /// Request path that WebSocket upgrades must use.
    pub path: String,
    /// Exact origins allowed (e.g. `https://example.com:3000`; `*` allows any).
    /// Empty means "same host": the Origin's hostname must equal the Host header's.
    pub allowed_origins: Vec<String>,
    /// Accept upgrade requests without an Origin header (non-browser clients).
    pub allow_missing_origin: bool,
    /// Max size of one message and one frame, in bytes.
    pub max_message_size: usize,
    /// Interval between server Ping frames.
    pub ping_interval: Duration,
    /// Close a connection after this long without inbound traffic.
    pub idle_timeout: Duration,
    /// Max time to complete the HTTP upgrade after TCP accept.
    pub handshake_timeout: Duration,
    /// Per-connection outbound queue length; a client that lets it fill is closed.
    pub outbound_buffer: usize,
    /// Inbound rate limit per connection (None = unlimited).
    pub rate_limit: Option<ConnRateLimit>,
}

pub const DEFAULT_PATH: &str = "/livets-ws";

impl Default for BrokerConfig {
    fn default() -> Self {
        Self {
            path: DEFAULT_PATH.to_string(),
            allowed_origins: Vec::new(),
            allow_missing_origin: false,
            max_message_size: 64 * 1024,
            ping_interval: Duration::from_secs(25),
            idle_timeout: Duration::from_secs(60),
            handshake_timeout: Duration::from_secs(10),
            outbound_buffer: 1024,
            rate_limit: None,
        }
    }
}

/// A running broker listener. Dropping it does not stop it; call [`BrokerServer::shutdown`].
pub struct BrokerServer {
    local_addr: SocketAddr,
    cancel: CancellationToken,
    tracker: TaskTracker,
    /// Close live connections with 1012 (service restart) instead of 1001.
    restart: Arc<AtomicBool>,
}

impl BrokerServer {
    /// Binds `addr` and starts accepting connections. Bind errors are returned,
    /// never panicked on.
    pub async fn bind(
        addr: &str,
        config: BrokerConfig,
        connections: Arc<ConnectionManager>,
        sink: EventSink,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind(addr).await?;
        let local_addr = listener.local_addr()?;
        let cancel = CancellationToken::new();
        let tracker = TaskTracker::new();
        let restart = Arc::new(AtomicBool::new(false));
        tracker.spawn(accept_loop(
            listener,
            Arc::new(config),
            connections,
            sink,
            ShutdownSignal {
                cancel: cancel.clone(),
                restart: restart.clone(),
            },
            tracker.clone(),
        ));
        tracing::info!(%local_addr, "LiveTS WebSocket broker listening");
        Ok(Self {
            local_addr,
            cancel,
            tracker,
            restart,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Stops accepting, sends Close frames to live connections and waits up to
    /// `grace` for everything to finish. Returns true if all tasks finished in time.
    /// Safe to call more than once.
    pub async fn shutdown(&self, grace: Duration) -> bool {
        self.cancel.cancel();
        self.tracker.close();
        timeout(grace, self.tracker.wait()).await.is_ok()
    }

    /// Like [`BrokerServer::shutdown`], but tells clients the service is
    /// restarting (Close 1012) so they reconnect instead of giving up. Frames
    /// already queued for a connection are flushed before its Close frame.
    pub async fn shutdown_for_restart(&self, grace: Duration) -> bool {
        self.restart.store(true, Ordering::SeqCst);
        self.shutdown(grace).await
    }
}

/// Server-wide shutdown state shared with every connection task.
#[derive(Clone)]
struct ShutdownSignal {
    cancel: CancellationToken,
    restart: Arc<AtomicBool>,
}

async fn accept_loop(
    listener: TcpListener,
    config: Arc<BrokerConfig>,
    connections: Arc<ConnectionManager>,
    sink: EventSink,
    shutdown: ShutdownSignal,
    tracker: TaskTracker,
) {
    let cancel = shutdown.cancel.clone();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            res = listener.accept() => match res {
                Ok((stream, peer)) => {
                    tracker.spawn(handle_connection(
                        stream,
                        peer,
                        config.clone(),
                        connections.clone(),
                        sink.clone(),
                        shutdown.clone(),
                    ));
                }
                Err(e) => {
                    // e.g. EMFILE: back off instead of spinning.
                    tracing::warn!("accept error: {}", e);
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                    }
                }
            }
        }
    }
    tracing::info!("LiveTS WebSocket broker listener stopped");
}

fn reject(status: StatusCode, reason: &str) -> ErrorResponse {
    let mut resp = ErrorResponse::new(Some(reason.to_string()));
    *resp.status_mut() = status;
    resp
}

/// Validates the upgrade request's path and Origin.
pub(crate) fn check_upgrade_request(
    config: &BrokerConfig,
    req: &Request,
) -> Result<(), (StatusCode, &'static str)> {
    if req.uri().path() != config.path {
        return Err((StatusCode::NOT_FOUND, "Not Found"));
    }
    let origin = match req.headers().get("origin") {
        None if config.allow_missing_origin => return Ok(()),
        None => return Err((StatusCode::FORBIDDEN, "Origin required")),
        Some(v) => v.to_str().unwrap_or(""),
    };
    let host = req
        .headers()
        .get("host")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    if origin_allowed(config, origin, host) {
        Ok(())
    } else {
        Err((StatusCode::FORBIDDEN, "Origin not allowed"))
    }
}

fn normalize_origin(o: &str) -> String {
    o.trim().trim_end_matches('/').to_ascii_lowercase()
}

/// Hostname of an authority (`host`, `host:port`, `[v6]:port`), lowercased.
fn authority_host(authority: &str) -> String {
    let a = authority.trim();
    let host = if let Some(rest) = a.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        a.split(':').next().unwrap_or("")
    };
    host.to_ascii_lowercase()
}

fn origin_allowed(config: &BrokerConfig, origin: &str, host_header: &str) -> bool {
    let origin = normalize_origin(origin);
    if !config.allowed_origins.is_empty() {
        return config
            .allowed_origins
            .iter()
            .any(|a| a == "*" || normalize_origin(a) == origin);
    }
    // Same-host fallback.
    let authority = match origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
    {
        Some(a) => a,
        None => return false, // includes the opaque "null" origin
    };
    let origin_host = authority_host(authority.split('/').next().unwrap_or(""));
    !origin_host.is_empty() && origin_host == authority_host(host_header)
}

fn close_frame(
    code: CloseCode,
    reason: impl Into<Cow<'static, str>>,
) -> Option<CloseFrame<'static>> {
    Some(CloseFrame {
        code,
        reason: reason.into(),
    })
}

#[allow(clippy::too_many_arguments)]
async fn handle_connection(
    stream: TcpStream,
    peer: SocketAddr,
    config: Arc<BrokerConfig>,
    connections: Arc<ConnectionManager>,
    sink: EventSink,
    shutdown: ShutdownSignal,
) {
    let server_cancel = shutdown.cancel;
    let ws_config = WebSocketConfig {
        max_message_size: Some(config.max_message_size),
        max_frame_size: Some(config.max_message_size),
        ..Default::default()
    };
    let cb_config = config.clone();
    let forwarded_for: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let cb_forwarded = forwarded_for.clone();
    // The Err type is dictated by tungstenite's `Callback` trait.
    #[allow(clippy::result_large_err)]
    let callback = move |req: &Request, resp: Response| {
        if let Err((status, reason)) = check_upgrade_request(&cb_config, req) {
            return Err(reject(status, reason));
        }
        if let Some(v) = req
            .headers()
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
        {
            if let Ok(mut slot) = cb_forwarded.lock() {
                *slot = Some(v.chars().take(512).collect());
            }
        }
        Ok(resp)
    };

    let ws = tokio::select! {
        _ = server_cancel.cancelled() => return,
        r = timeout(
            config.handshake_timeout,
            accept_hdr_async_with_config(stream, callback, Some(ws_config)),
        ) => match r {
            Ok(Ok(ws)) => ws,
            Ok(Err(e)) => {
                tracing::debug!("websocket handshake rejected/failed: {}", e);
                return;
            }
            Err(_) => {
                tracing::debug!("websocket handshake timed out");
                return;
            }
        }
    };

    let (mut write, mut read) = ws.split();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(config.outbound_buffer.max(1));
    // Cancelled on server shutdown, or by the connection manager for a slow client.
    let conn_cancel = server_cancel.child_token();

    let connection_id = Uuid::new_v4().to_string();
    if let Err(e) = connections.add_connection(connection_id.clone()) {
        tracing::error!("failed to add connection: {}", e);
        return;
    }
    let close_reason: CloseReason = Arc::new(Mutex::new(None));
    let _ = connections.attach_sender(
        &connection_id,
        tx,
        conn_cancel.clone(),
        close_reason.clone(),
    );
    tracing::debug!(%connection_id, "ws connected");
    let forwarded_for = forwarded_for.lock().ok().and_then(|mut s| s.take());
    sink(BrokerEvent::Connected {
        connection_id: connection_id.clone(),
        remote_addr: peer.ip().to_canonical().to_string(),
        forwarded_for,
    });
    let mut limiter = config
        .rate_limit
        .clone()
        .map(|rl| ConnLimiter::new(rl, Instant::now()));

    let mut ping = interval_at(Instant::now() + config.ping_interval, config.ping_interval);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut last_seen = Instant::now();

    // Close frame to send on the way out, if any.
    let close: Option<CloseFrame<'static>> = loop {
        tokio::select! {
            _ = conn_cancel.cancelled() => {
                break if server_cancel.is_cancelled() {
                    // Deliver frames queued before shutdown (e.g. a drain notice).
                    let _ = timeout(Duration::from_secs(1), async {
                        while let Ok(msg) = rx.try_recv() {
                            if write.send(Message::Text(msg)).await.is_err() {
                                break;
                            }
                        }
                    })
                    .await;
                    if shutdown.restart.load(Ordering::SeqCst) {
                        close_frame(CloseCode::Restart, "service restart")
                    } else {
                        close_frame(CloseCode::Away, "server shutting down")
                    }
                } else {
                    match close_reason.lock().ok().and_then(|mut r| r.take()) {
                        Some((code, reason)) => close_frame(CloseCode::from(code), reason),
                        None => close_frame(CloseCode::Policy, "client too slow"),
                    }
                };
            }
            maybe_msg = rx.recv() => match maybe_msg {
                Some(msg) => {
                    if let Err(e) = write.send(Message::Text(msg)).await {
                        tracing::debug!(%connection_id, "write error: {}", e);
                        break None;
                    }
                }
                None => break close_frame(CloseCode::Normal, ""),
            },
            incoming = read.next() => match incoming {
                Some(Ok(msg)) => {
                    last_seen = Instant::now();
                    match msg {
                        Message::Text(data) => {
                            let verdict = match limiter.as_mut() {
                                Some(l) if !is_ping(&data) => l.check(Instant::now()),
                                _ => Verdict::Allow,
                            };
                            match verdict {
                                Verdict::Allow => sink(BrokerEvent::Message {
                                    connection_id: connection_id.clone(),
                                    data,
                                }),
                                Verdict::Drop { notify, retry_after_ms } => {
                                    let mut failed = false;
                                    for reply in drop_replies(&data, notify, retry_after_ms) {
                                        if write.send(Message::Text(reply)).await.is_err() {
                                            failed = true;
                                            break;
                                        }
                                    }
                                    if failed {
                                        break None;
                                    }
                                    if notify {
                                        let dropped = limiter.as_mut().map_or(0, |l| l.take_unreported());
                                        sink(BrokerEvent::RateLimited {
                                            connection_id: connection_id.clone(),
                                            dropped,
                                            closed: false,
                                        });
                                    }
                                }
                                Verdict::Close => {
                                    tracing::debug!(%connection_id, "closing flooding connection");
                                    let dropped = limiter.as_mut().map_or(0, |l| l.take_unreported());
                                    sink(BrokerEvent::RateLimited {
                                        connection_id: connection_id.clone(),
                                        dropped,
                                        closed: true,
                                    });
                                    break close_frame(CloseCode::Policy, "rate limit exceeded");
                                }
                            }
                        }
                        // tungstenite answers Pings automatically; Binary is unused.
                        Message::Binary(_) | Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
                        // tungstenite replies to the Close handshake itself.
                        Message::Close(_) => break None,
                    }
                }
                Some(Err(WsError::Capacity(e))) => {
                    tracing::debug!(%connection_id, "message too big: {}", e);
                    break close_frame(CloseCode::Size, "message too big");
                }
                Some(Err(e)) => {
                    tracing::debug!(%connection_id, "read error: {}", e);
                    break None;
                }
                None => break None,
            },
            _ = sleep_until(last_seen + config.idle_timeout) => {
                tracing::debug!(%connection_id, "idle timeout");
                break close_frame(CloseCode::Away, "idle timeout");
            }
            _ = ping.tick() => {
                if write.send(Message::Ping(Vec::new())).await.is_err() {
                    break None;
                }
            }
        }
    };

    if let Some(frame) = close {
        let _ = timeout(Duration::from_secs(1), async {
            let _ = write.send(Message::Close(Some(frame))).await;
            // Read (and discard) until the client answers the Close. Closing a
            // socket with unread inbound data (e.g. a flood) makes the kernel
            // send RST, and the client would never see our close code.
            while let Some(Ok(msg)) = read.next().await {
                if matches!(msg, Message::Close(_)) {
                    break;
                }
            }
            let _ = write.close().await;
        })
        .await;
    }

    let _ = connections.remove_connection(&connection_id);
    sink(BrokerEvent::Closed {
        connection_id: connection_id.clone(),
    });
    tracing::debug!(%connection_id, "ws removed");
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::{client_async, WebSocketStream};

    type Client = WebSocketStream<TcpStream>;

    async fn start(
        config: BrokerConfig,
    ) -> (
        BrokerServer,
        Arc<ConnectionManager>,
        UnboundedReceiver<BrokerEvent>,
    ) {
        let (tx, rx) = unbounded_channel();
        let sink: EventSink = Arc::new(move |e| {
            let _ = tx.send(e);
        });
        let conns = Arc::new(ConnectionManager::new());
        let server = BrokerServer::bind("127.0.0.1:0", config, conns.clone(), sink)
            .await
            .expect("bind");
        (server, conns, rx)
    }

    #[allow(clippy::result_large_err)]
    async fn connect(
        server: &BrokerServer,
        path: &str,
        origin: Option<&str>,
    ) -> Result<Client, WsError> {
        let addr = server.local_addr();
        let mut req = format!("ws://{}{}", addr, path).into_client_request()?;
        if let Some(o) = origin {
            req.headers_mut().insert("origin", o.parse().unwrap());
        }
        let stream = TcpStream::connect(addr).await.unwrap();
        let (ws, _) = client_async(req, stream).await?;
        Ok(ws)
    }

    fn status_of(err: WsError) -> StatusCode {
        match err {
            WsError::Http(resp) => resp.status(),
            other => panic!("expected HTTP rejection, got {:?}", other),
        }
    }

    async fn next_event(rx: &mut UnboundedReceiver<BrokerEvent>) -> BrokerEvent {
        timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("event timeout")
            .expect("sink closed")
    }

    #[tokio::test]
    async fn accepts_same_host_origin_and_relays_messages() {
        let (server, conns, mut rx) = start(BrokerConfig::default()).await;
        let mut ws = connect(&server, DEFAULT_PATH, Some("http://127.0.0.1:3000"))
            .await
            .expect("same-host origin should be accepted");

        let id = match next_event(&mut rx).await {
            BrokerEvent::Connected { connection_id, .. } => connection_id,
            e => panic!("unexpected {:?}", e),
        };
        assert_eq!(conns.connection_count(), 1);

        ws.send(Message::Text("hello".into())).await.unwrap();
        assert_eq!(
            next_event(&mut rx).await,
            BrokerEvent::Message {
                connection_id: id.clone(),
                data: "hello".into()
            }
        );

        conns.send_to_connection(&id, "world").unwrap();
        let got = timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(got, Message::Text("world".into()));

        ws.close(None).await.unwrap();
        assert_eq!(
            next_event(&mut rx).await,
            BrokerEvent::Closed { connection_id: id }
        );
        assert_eq!(conns.connection_count(), 0);
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn allowlist_accepts_listed_origin() {
        let config = BrokerConfig {
            allowed_origins: vec!["https://app.example.com".into()],
            ..Default::default()
        };
        let (server, _c, _rx) = start(config).await;
        assert!(
            connect(&server, DEFAULT_PATH, Some("https://app.example.com/"))
                .await
                .is_ok()
        );
        let err = connect(&server, DEFAULT_PATH, Some("https://evil.example.com"))
            .await
            .unwrap_err();
        assert_eq!(status_of(err), StatusCode::FORBIDDEN);
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn rejects_bad_path() {
        let (server, conns, _rx) = start(BrokerConfig::default()).await;
        let err = connect(&server, "/other", Some("http://127.0.0.1"))
            .await
            .unwrap_err();
        assert_eq!(status_of(err), StatusCode::NOT_FOUND);
        assert_eq!(conns.connection_count(), 0);
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn rejects_cross_site_and_missing_origin() {
        let (server, _c, _rx) = start(BrokerConfig::default()).await;
        let err = connect(&server, DEFAULT_PATH, Some("https://evil.example.com"))
            .await
            .unwrap_err();
        assert_eq!(status_of(err), StatusCode::FORBIDDEN);
        let err = connect(&server, DEFAULT_PATH, Some("null"))
            .await
            .unwrap_err();
        assert_eq!(status_of(err), StatusCode::FORBIDDEN);
        let err = connect(&server, DEFAULT_PATH, None).await.unwrap_err();
        assert_eq!(status_of(err), StatusCode::FORBIDDEN);
        server.shutdown(Duration::from_secs(2)).await;

        let config = BrokerConfig {
            allow_missing_origin: true,
            ..Default::default()
        };
        let (server, _c, _rx) = start(config).await;
        assert!(connect(&server, DEFAULT_PATH, None).await.is_ok());
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn oversize_message_closes_connection() {
        let config = BrokerConfig {
            max_message_size: 1024,
            allow_missing_origin: true,
            ..Default::default()
        };
        let (server, conns, mut rx) = start(config).await;
        let mut ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            BrokerEvent::Connected { .. }
        ));

        let _ = ws.send(Message::Text("x".repeat(4096))).await;
        // Server must close: we get a Close frame (1009) or the stream ends/errors.
        let mut saw_close = false;
        while let Ok(Some(msg)) = timeout(Duration::from_secs(5), ws.next()).await {
            match msg {
                Ok(Message::Close(frame)) => {
                    if let Some(f) = frame {
                        assert_eq!(f.code, CloseCode::Size);
                    }
                    saw_close = true;
                }
                Ok(_) => continue,
                Err(_) => {
                    saw_close = true;
                    break;
                }
            }
        }
        assert!(saw_close, "connection was not closed");
        assert!(matches!(
            next_event(&mut rx).await,
            BrokerEvent::Closed { .. }
        ));
        assert_eq!(conns.connection_count(), 0);
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn idle_connection_is_closed() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            ping_interval: Duration::from_secs(60),
            idle_timeout: Duration::from_millis(200),
            ..Default::default()
        };
        let (server, _c, mut rx) = start(config).await;
        let _ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            BrokerEvent::Connected { .. }
        ));
        assert!(matches!(
            next_event(&mut rx).await,
            BrokerEvent::Closed { .. }
        ));
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn server_sends_pings() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            ping_interval: Duration::from_millis(100),
            ..Default::default()
        };
        let (server, _c, _rx) = start(config).await;
        let mut ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        let msg = timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(msg, Message::Ping(_)));
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn shutdown_is_prompt_and_closes_open_connections() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            ..Default::default()
        };
        let (server, conns, mut rx) = start(config).await;
        let mut ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            BrokerEvent::Connected { .. }
        ));

        let started = std::time::Instant::now();
        // Keep reading client-side so the close handshake can complete.
        let reader = tokio::spawn(async move {
            let mut close_code = None;
            while let Some(Ok(msg)) = ws.next().await {
                if let Message::Close(Some(f)) = msg {
                    close_code = Some(f.code);
                }
            }
            close_code
        });
        assert!(
            server.shutdown(Duration::from_secs(3)).await,
            "shutdown timed out"
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(reader.await.unwrap(), Some(CloseCode::Away));
        assert_eq!(conns.connection_count(), 0);
        // Idempotent.
        assert!(server.shutdown(Duration::from_secs(1)).await);
        // Listener is gone.
        assert!(TcpStream::connect(server.local_addr()).await.is_err());
    }

    #[tokio::test]
    async fn restart_shutdown_flushes_queued_frames_then_closes_1012() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            ..Default::default()
        };
        let (server, conns, mut rx) = start(config).await;
        let mut ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        let id = match next_event(&mut rx).await {
            BrokerEvent::Connected { connection_id, .. } => connection_id,
            e => panic!("unexpected {:?}", e),
        };
        conns.send_to_connection(&id, r#"["d",500]"#).unwrap();
        let reader = tokio::spawn(async move {
            let mut texts = Vec::new();
            let mut close_code = None;
            while let Some(Ok(msg)) = ws.next().await {
                match msg {
                    Message::Text(t) => texts.push(t),
                    Message::Close(Some(f)) => close_code = Some(f.code),
                    _ => {}
                }
            }
            (texts, close_code)
        });
        assert!(server.shutdown_for_restart(Duration::from_secs(3)).await);
        let (texts, code) = reader.await.unwrap();
        assert_eq!(texts, vec![r#"["d",500]"#.to_string()]);
        assert_eq!(code, Some(CloseCode::Restart));
    }

    #[tokio::test]
    async fn slow_client_is_closed_not_buffered() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            outbound_buffer: 1,
            ..Default::default()
        };
        let (server, conns, mut rx) = start(config).await;
        let _ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        let id = match next_event(&mut rx).await {
            BrokerEvent::Connected { connection_id, .. } => connection_id,
            e => panic!("unexpected {:?}", e),
        };
        // Client never reads; flood until the bounded queue overflows.
        let big = "y".repeat(32 * 1024);
        let mut overflowed = false;
        for _ in 0..10_000 {
            if conns.send_to_connection(&id, &big).is_err() {
                overflowed = true;
                break;
            }
        }
        assert!(overflowed);
        assert!(matches!(
            next_event(&mut rx).await,
            BrokerEvent::Closed { .. }
        ));
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn bind_in_use_port_returns_error() {
        let (server, _c, _rx) = start(BrokerConfig::default()).await;
        let sink: EventSink = Arc::new(|_| {});
        let res = BrokerServer::bind(
            &server.local_addr().to_string(),
            BrokerConfig::default(),
            Arc::new(ConnectionManager::new()),
            sink,
        )
        .await;
        assert!(res.is_err());
        server.shutdown(Duration::from_secs(2)).await;
    }

    async fn read_until_close(ws: &mut Client) -> (Vec<String>, Option<CloseFrame<'static>>) {
        let mut texts = Vec::new();
        let mut close = None;
        while let Ok(Some(Ok(msg))) = timeout(Duration::from_secs(5), ws.next()).await {
            match msg {
                Message::Text(t) => texts.push(t),
                Message::Close(f) => {
                    close = f;
                    break;
                }
                _ => {}
            }
        }
        (texts, close)
    }

    #[tokio::test]
    async fn connected_event_carries_peer_address_and_forwarded_for() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            ..Default::default()
        };
        let (server, _c, mut rx) = start(config).await;
        let addr = server.local_addr();
        let mut req = format!("ws://{}{}", addr, DEFAULT_PATH)
            .into_client_request()
            .unwrap();
        req.headers_mut()
            .insert("x-forwarded-for", "203.0.113.7, 10.0.0.1".parse().unwrap());
        let stream = TcpStream::connect(addr).await.unwrap();
        let (_ws, _) = client_async(req, stream).await.unwrap();
        match next_event(&mut rx).await {
            BrokerEvent::Connected {
                remote_addr,
                forwarded_for,
                ..
            } => {
                assert_eq!(remote_addr, "127.0.0.1");
                assert_eq!(forwarded_for.as_deref(), Some("203.0.113.7, 10.0.0.1"));
            }
            e => panic!("unexpected {:?}", e),
        }
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn rate_limit_drops_with_ack_and_notice_before_js() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            rate_limit: Some(ConnRateLimit {
                per_second: 0.5,
                burst: 2.0,
                close_after: 0,
                ..Default::default()
            }),
            ..Default::default()
        };
        let (server, _c, mut rx) = start(config).await;
        let mut ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        let id = match next_event(&mut rx).await {
            BrokerEvent::Connected { connection_id, .. } => connection_id,
            e => panic!("unexpected {:?}", e),
        };
        for r in 1..=4 {
            let frame = format!(r#"["e","c1","inc","",false,"button",{}]"#, r);
            ws.send(Message::Text(frame)).await.unwrap();
        }
        // Pings are never limited.
        ws.send(Message::Text(r#"["p"]"#.into())).await.unwrap();

        // The first two reach JS, then the notice report, then the ping.
        for r in 1..=2 {
            match next_event(&mut rx).await {
                BrokerEvent::Message { data, .. } => assert!(data.ends_with(&format!("{}]", r))),
                e => panic!("unexpected {:?}", e),
            }
        }
        assert_eq!(
            next_event(&mut rx).await,
            BrokerEvent::RateLimited {
                connection_id: id.clone(),
                dropped: 1,
                closed: false
            }
        );
        match next_event(&mut rx).await {
            BrokerEvent::Message { data, .. } => assert_eq!(data, r#"["p"]"#),
            e => panic!("unexpected {:?}", e),
        }

        // The client got an ack for each dropped ref, and one notice.
        let mut texts = Vec::new();
        while texts.len() < 3 {
            match timeout(Duration::from_secs(5), ws.next()).await {
                Ok(Some(Ok(Message::Text(t)))) => texts.push(t),
                Ok(Some(Ok(_))) => {}
                other => panic!("unexpected {:?}", other),
            }
        }
        assert_eq!(texts[0], r#"["a","c1",3]"#);
        assert!(texts[1].starts_with(r#"["t",{"#) && texts[1].contains(r#""scope":"connection""#));
        assert_eq!(texts[2], r#"["a","c1",4]"#);
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn flooding_connection_is_closed_with_1008() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            rate_limit: Some(ConnRateLimit {
                per_second: 1.0,
                burst: 1.0,
                close_after: 10,
                ..Default::default()
            }),
            ..Default::default()
        };
        let (server, conns, mut rx) = start(config).await;
        let mut ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        let id = match next_event(&mut rx).await {
            BrokerEvent::Connected { connection_id, .. } => connection_id,
            e => panic!("unexpected {:?}", e),
        };
        for _ in 0..50 {
            if ws
                .send(Message::Text(r#"["h","c","x",{}]"#.into()))
                .await
                .is_err()
            {
                break;
            }
        }
        let (_texts, close) = read_until_close(&mut ws).await;
        let close = close.expect("close frame");
        assert_eq!(close.code, CloseCode::Policy);
        assert_eq!(close.reason, "rate limit exceeded");
        let mut saw_closed_report = false;
        loop {
            match next_event(&mut rx).await {
                BrokerEvent::RateLimited { closed: true, .. } => saw_closed_report = true,
                BrokerEvent::Closed { connection_id } => {
                    assert_eq!(connection_id, id);
                    break;
                }
                _ => {}
            }
        }
        assert!(saw_closed_report);
        assert_eq!(conns.connection_count(), 0);
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[tokio::test]
    async fn close_connection_sends_code_and_reason() {
        let config = BrokerConfig {
            allow_missing_origin: true,
            ..Default::default()
        };
        let (server, conns, mut rx) = start(config).await;
        let mut ws = connect(&server, DEFAULT_PATH, None).await.unwrap();
        let id = match next_event(&mut rx).await {
            BrokerEvent::Connected { connection_id, .. } => connection_id,
            e => panic!("unexpected {:?}", e),
        };
        assert!(conns.close_connection(&id, 1008, "rate limit exceeded"));
        assert!(!conns.close_connection(&"nope".to_string(), 1008, "x"));
        let (_t, close) = read_until_close(&mut ws).await;
        let close = close.expect("close frame");
        assert_eq!(close.code, CloseCode::Policy);
        assert_eq!(close.reason, "rate limit exceeded");
        server.shutdown(Duration::from_secs(2)).await;
    }

    #[test]
    fn origin_matching() {
        let c = BrokerConfig::default();
        assert!(origin_allowed(
            &c,
            "http://localhost:3000",
            "localhost:3001"
        ));
        assert!(origin_allowed(&c, "https://Example.com", "example.com"));
        assert!(origin_allowed(&c, "http://[::1]:3000", "[::1]:3001"));
        assert!(!origin_allowed(&c, "http://evil.com", "example.com"));
        assert!(!origin_allowed(
            &c,
            "http://example.com.evil.com",
            "example.com:3001"
        ));
        assert!(!origin_allowed(&c, "null", "example.com"));
        assert!(!origin_allowed(&c, "file://", ""));
        let c = BrokerConfig {
            allowed_origins: vec!["*".into()],
            ..Default::default()
        };
        assert!(origin_allowed(&c, "http://anything", "x"));
    }
}
