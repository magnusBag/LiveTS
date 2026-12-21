//! LiveTS Core - High-performance Rust engine for real-time web applications
//!
//! This module provides the core functionality for LiveTS, including:
//! - WebSocket connection management (the broker)
//! - HTML diffing and patch-frame generation
//! - Client frame parsing

#![deny(clippy::all)]

use napi_derive::napi;

mod broker;
mod cache;
mod connection;
mod differ;
mod parser;
mod ratelimit;
mod types;

use broker::{BrokerConfig, BrokerEvent, BrokerServer};
use cache::ComponentCache;
use differ::HtmlDiffer;
use parser::EventParser;
use types::*;

use dashmap::DashMap;
use napi::bindgen_prelude::AsyncTask;
use napi::{
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
    Env, JsFunction, Result as NapiResult,
};
use std::sync::Arc;
use std::time::Duration;
use tokio::runtime::Runtime;

/// The main LiveTS engine that coordinates all core functionality
#[napi]
pub struct LiveTSEngine {
    html_differ: HtmlDiffer,
    event_parser: EventParser,
    component_cache: ComponentCache,
}

#[napi]
impl LiveTSEngine {
    /// Creates a new LiveTS engine instance
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            html_differ: HtmlDiffer::new(),
            event_parser: EventParser::new(),
            component_cache: ComponentCache::new(1000),
        }
    }

    /// Renders a component and returns the diff patches
    #[napi]
    pub fn render_component(
        &self,
        _component_id: String,
        old_html: String,
        new_html: String,
    ) -> napi::Result<String> {
        let patches = self
            .html_differ
            .diff(&old_html, &new_html)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;

        let serialized =
            serde_json::to_string(&patches).map_err(|e| napi::Error::from_reason(e.to_string()))?;

        Ok(serialized)
    }

    /// Diffs old/new HTML and returns a complete wire-protocol v2 patch frame
    /// (`["p", componentId, [[op, target, ...args], ...]]`), or `null` when
    /// nothing changed.
    #[napi]
    pub fn render_component_message(
        &self,
        component_id: String,
        old_html: String,
        new_html: String,
    ) -> napi::Result<Option<String>> {
        build_component_message(&self.html_differ, &component_id, &old_html, &new_html)
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// Same as `renderComponentMessage`, but parses and diffs on a libuv
    /// worker thread and returns a Promise, so a large diff does not block the
    /// Node event loop. The strings are copied into Rust on the calling thread;
    /// everything else runs off it. Diff errors reject the Promise.
    ///
    /// The hop to the thread pool and back costs more than diffing a small
    /// component, so callers should only use this above a size threshold.
    #[napi(ts_return_type = "Promise<string | null>")]
    pub fn render_component_message_async(
        &self,
        component_id: String,
        old_html: String,
        new_html: String,
    ) -> AsyncTask<DiffTask> {
        AsyncTask::new(DiffTask {
            component_id,
            old_html,
            new_html,
        })
    }

    /// Parses a raw client→server frame (wire protocol v2) and returns it
    /// normalized as JSON: `{"kind":"e",componentId,eventName,value,checked,tagName,ref?,meta?}`,
    /// `{"kind":"j",componentId,token}`, `{"kind":"h",componentId,eventName,payload}`,
    /// `{"kind":"l",componentId}` or `{"kind":"p"}`.
    #[napi]
    pub fn parse_client_frame(&self, raw_message: String) -> napi::Result<String> {
        let frame = self
            .event_parser
            .parse_frame(&raw_message)
            .map_err(|e| napi::Error::from_reason(format!("Frame parsing failed: {}", e)))?;
        serde_json::to_string(&frame)
            .map_err(|e| napi::Error::from_reason(format!("Serialization failed: {}", e)))
    }

    /// Fast check if message is a ping frame (`["p"]`)
    #[napi]
    pub fn is_ping_message(&self, raw_message: String) -> bool {
        self.event_parser.is_ping(&raw_message)
    }

    /// Cache component HTML (useful for initial renders)
    #[napi]
    pub fn cache_component_html(&self, component_id: String, html: String) {
        self.component_cache.set_html(&component_id, html);
    }

    /// Get cached component HTML
    #[napi]
    pub fn get_cached_html(&self, component_id: String) -> Option<String> {
        self.component_cache.get_html(&component_id)
    }

    /// Remove component from cache
    #[napi]
    pub fn remove_component_cache(&self, component_id: String) -> bool {
        self.component_cache
            .remove_component(&component_id)
            .is_some()
    }

    /// Get cache statistics
    #[napi]
    pub fn get_cache_stats(&self) -> napi::Result<String> {
        let stats = self.component_cache.stats();
        serde_json::to_string(&stats)
            .map_err(|e| napi::Error::from_reason(format!("Stats serialization failed: {}", e)))
    }
}

/// Diffs two HTML snapshots and encodes the result as a v2 patch frame.
fn build_component_message(
    differ: &HtmlDiffer,
    component_id: &str,
    old_html: &str,
    new_html: &str,
) -> Result<Option<String>> {
    let patches = differ.diff(old_html, new_html)?;
    if patches.is_empty() {
        return Ok(None);
    }
    Ok(Some(patch_frame(component_id, &patches)))
}

/// Background job behind `renderComponentMessageAsync`: diffs on a libuv
/// worker thread. `HtmlDiffer` is stateless, so each task uses its own.
pub struct DiffTask {
    component_id: String,
    old_html: String,
    new_html: String,
}

impl napi::Task for DiffTask {
    type Output = Option<String>;
    type JsValue = Option<String>;

    fn compute(&mut self) -> napi::Result<Option<String>> {
        // Drop the inputs on the worker thread too, not on the JS thread.
        let old_html = std::mem::take(&mut self.old_html);
        let new_html = std::mem::take(&mut self.new_html);
        build_component_message(&HtmlDiffer::new(), &self.component_id, &old_html, &new_html)
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Option<String>) -> napi::Result<Option<String>> {
        Ok(output)
    }
}

impl Default for LiveTSEngine {
    fn default() -> Self {
        Self::new()
    }
}

/// Options for `LiveTSWebSocketBroker.listen`. All fields are optional.
#[napi(object)]
#[derive(Debug, Default)]
pub struct BrokerOptions {
    /// Upgrade request path (default "/livets-ws").
    pub path: Option<String>,
    /// Exact allowed Origin values (e.g. "https://example.com"; "*" allows any).
    /// Empty or unset: allow only origins whose hostname equals the request's Host.
    pub allowed_origins: Option<Vec<String>>,
    /// Accept upgrades without an Origin header (non-browser clients). Default false.
    pub allow_missing_origin: Option<bool>,
    /// Max message/frame size in bytes (default 65536).
    pub max_message_size: Option<u32>,
    /// Server Ping interval in ms (default 25000).
    pub ping_interval_ms: Option<u32>,
    /// Close connections with no inbound traffic for this long, in ms (default 60000).
    pub idle_timeout_ms: Option<u32>,
    /// Max time for the HTTP upgrade handshake, in ms (default 10000).
    pub handshake_timeout_ms: Option<u32>,
    /// Per-connection outbound queue length; slow clients that fill it are closed (default 1024).
    pub outbound_buffer: Option<u32>,
    /// Inbound rate limit per connection, enforced before frames reach JS.
    /// Unset: unlimited.
    pub rate_limit: Option<BrokerRateLimitOptions>,
}

/// Per-connection inbound rate limit (token bucket).
#[napi(object)]
#[derive(Debug, Default)]
pub struct BrokerRateLimitOptions {
    /// Sustained frames per second (default 100).
    pub per_second: Option<f64>,
    /// Frames accepted in a burst (default 200).
    pub burst: Option<f64>,
    /// Close with 1008 after this many dropped frames within `floodWindowMs`
    /// (default 500; 0 = never close).
    pub close_after: Option<u32>,
    /// Window for `closeAfter`, in ms (default 10000).
    pub flood_window_ms: Option<u32>,
}

impl BrokerRateLimitOptions {
    fn into_config(self) -> napi::Result<ratelimit::ConnRateLimit> {
        let mut c = ratelimit::ConnRateLimit::default();
        if let Some(v) = self.per_second {
            if !(v.is_finite() && v > 0.0) {
                return Err(napi::Error::from_reason("rateLimit.perSecond must be > 0"));
            }
            c.per_second = v;
        }
        if let Some(v) = self.burst {
            if !(v.is_finite() && v >= 1.0) {
                return Err(napi::Error::from_reason("rateLimit.burst must be >= 1"));
            }
            c.burst = v;
        }
        if let Some(v) = self.close_after {
            c.close_after = v;
        }
        if let Some(v) = positive("rateLimit.floodWindowMs", self.flood_window_ms)? {
            c.flood_window = Duration::from_millis(v.into());
        }
        Ok(c)
    }
}

fn positive(name: &str, v: Option<u32>) -> napi::Result<Option<u32>> {
    match v {
        Some(0) => Err(napi::Error::from_reason(format!("{} must be > 0", name))),
        other => Ok(other),
    }
}

impl BrokerOptions {
    fn into_config(self) -> napi::Result<BrokerConfig> {
        let mut c = BrokerConfig::default();
        if let Some(path) = self.path {
            if !path.starts_with('/') {
                return Err(napi::Error::from_reason("path must start with '/'"));
            }
            c.path = path;
        }
        if let Some(origins) = self.allowed_origins {
            c.allowed_origins = origins;
        }
        if let Some(v) = self.allow_missing_origin {
            c.allow_missing_origin = v;
        }
        if let Some(v) = positive("maxMessageSize", self.max_message_size)? {
            c.max_message_size = v as usize;
        }
        if let Some(v) = positive("pingIntervalMs", self.ping_interval_ms)? {
            c.ping_interval = Duration::from_millis(v.into());
        }
        if let Some(v) = positive("idleTimeoutMs", self.idle_timeout_ms)? {
            c.idle_timeout = Duration::from_millis(v.into());
        }
        if let Some(v) = positive("handshakeTimeoutMs", self.handshake_timeout_ms)? {
            c.handshake_timeout = Duration::from_millis(v.into());
        }
        if let Some(v) = positive("outboundBuffer", self.outbound_buffer)? {
            c.outbound_buffer = v as usize;
        }
        if let Some(rl) = self.rate_limit {
            c.rate_limit = Some(rl.into_config()?);
        }
        Ok(c)
    }
}

/// How long `stop()` waits for connections to finish their close handshake.
const STOP_GRACE: Duration = Duration::from_secs(3);

/// Tokio-based WebSocket broker running inside the Rust core
#[napi]
pub struct LiveTSWebSocketBroker {
    rt: Arc<Runtime>,
    server: Option<Arc<BrokerServer>>,
    connections: Arc<connection::ConnectionManager>,
    // JS event handler
    event_handler: Arc<DashMap<&'static str, ThreadsafeFunction<String>>>,
}

/// Background job behind `stop()`: runs off the JS thread so Node never blocks.
pub struct StopTask {
    rt: Arc<Runtime>,
    server: Option<Arc<BrokerServer>>,
    restart: bool,
}

impl napi::Task for StopTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<()> {
        if let Some(server) = self.server.take() {
            let finished = if self.restart {
                self.rt.block_on(server.shutdown_for_restart(STOP_GRACE))
            } else {
                self.rt.block_on(server.shutdown(STOP_GRACE))
            };
            if !finished {
                tracing::warn!("WebSocket broker connections did not close within grace period");
            }
        }
        Ok(())
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> napi::Result<()> {
        Ok(())
    }
}

#[napi]
impl LiveTSWebSocketBroker {
    #[napi(constructor)]
    pub fn new() -> napi::Result<Self> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("livets-ws")
            .build()
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        Ok(Self {
            rt: Arc::new(rt),
            server: None,
            connections: Arc::new(connection::ConnectionManager::new()),
            event_handler: Arc::new(DashMap::new()),
        })
    }

    /// Register a JS callback that receives broker events as JSON strings
    #[napi]
    pub fn set_event_handler(&self, _env: Env, callback: JsFunction) -> NapiResult<()> {
        let tsfn: ThreadsafeFunction<String> = callback.create_threadsafe_function(
            0,
            |ctx: napi::threadsafe_function::ThreadSafeCallContext<String>| {
                ctx.env.create_string(&ctx.value).map(|s| vec![s])
            },
        )?;
        self.event_handler.insert("handler", tsfn);
        Ok(())
    }

    /// Bind host:port and start accepting WebSocket upgrades on `options.path`
    /// (default "/livets-ws"). Fails (instead of crashing) if the port is in use.
    /// Returns the bound port (useful with port 0).
    #[napi]
    pub fn listen(
        &mut self,
        host: String,
        port: u16,
        options: Option<BrokerOptions>,
    ) -> napi::Result<u32> {
        if self.server.is_some() {
            return Err(napi::Error::from_reason(
                "WebSocket broker is already listening",
            ));
        }
        let config = options.unwrap_or_default().into_config()?;
        let addr = if host.contains(':') && !host.starts_with('[') {
            format!("[{}]:{}", host, port)
        } else {
            format!("{}:{}", host, port)
        };

        let handlers = self.event_handler.clone();
        let sink: broker::EventSink = Arc::new(move |evt: BrokerEvent| {
            let Some(tsfn) = handlers.get("handler").map(|e| e.value().clone()) else {
                return;
            };
            match serde_json::to_string(&evt) {
                Ok(json) => {
                    let status = tsfn.call(Ok(json), ThreadsafeFunctionCallMode::NonBlocking);
                    if status != napi::Status::Ok {
                        tracing::warn!("failed to deliver broker event to JS: {:?}", status);
                    }
                }
                Err(e) => tracing::error!("failed to serialize broker event: {}", e),
            }
        });

        let server = self
            .rt
            .block_on(BrokerServer::bind(
                &addr,
                config,
                self.connections.clone(),
                sink,
            ))
            .map_err(|e| {
                napi::Error::from_reason(format!(
                    "Failed to bind WebSocket broker on {}: {}",
                    addr, e
                ))
            })?;
        let bound_port = server.local_addr().port();
        self.server = Some(Arc::new(server));
        Ok(bound_port.into())
    }

    /// Stop listening and close all connections (Close frame 1001, or 1012
    /// "service restart" when `restart` is true, after flushing frames already
    /// queued). Resolves once connections have closed or a short grace period
    /// elapsed. Idempotent.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn stop(&mut self, restart: Option<bool>) -> AsyncTask<StopTask> {
        // Drop the JS callback so it no longer keeps the Node event loop alive.
        self.event_handler.remove("handler");
        AsyncTask::new(StopTask {
            rt: self.rt.clone(),
            server: self.server.take(),
            restart: restart.unwrap_or(false),
        })
    }

    /// Number of open WebSocket connections
    #[napi(getter)]
    pub fn connection_count(&self) -> u32 {
        self.connections.connection_count() as u32
    }

    /// Close a connection with a WebSocket close code (e.g. 1008 policy
    /// violation) and reason. Returns false if the connection is unknown.
    #[napi]
    pub fn close_connection(&self, connection_id: String, code: u16, reason: String) -> bool {
        self.connections
            .close_connection(&connection_id, code, &reason)
    }

    /// Send a JSON-stringified message to a specific connection (non-blocking).
    /// Throws if the connection is unknown/closed or its outbound queue is full
    /// (in which case the slow connection is closed).
    #[napi]
    pub fn send_to_connection(&self, connection_id: String, message: String) -> napi::Result<()> {
        self.connections
            .send_to_connection(&connection_id, &message)
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use napi::Task;

    fn task(old: &str, new: &str) -> DiffTask {
        DiffTask {
            component_id: "c1".to_string(),
            old_html: old.to_string(),
            new_html: new.to_string(),
        }
    }

    #[test]
    fn diff_task_matches_the_sync_path() {
        let rows = |changed: Option<usize>| {
            let mut s = String::from("<ul>");
            for i in 0..500 {
                if Some(i) == changed {
                    s.push_str("<li>CHANGED</li>");
                } else {
                    s.push_str(&format!("<li>Row {}</li>", i));
                }
            }
            s + "</ul>"
        };
        let (old, new) = (rows(None), rows(Some(250)));
        let sync = build_component_message(&HtmlDiffer::new(), "c1", &old, &new).unwrap();
        let async_out = task(&old, &new).compute().unwrap();
        assert_eq!(async_out, sync);
        assert!(async_out.unwrap().contains("CHANGED"));
    }

    #[test]
    fn diff_task_returns_none_when_nothing_changed() {
        assert_eq!(task("<p>a</p>", "<p>a</p>").compute().unwrap(), None);
    }

    #[test]
    fn diff_task_propagates_diff_errors() {
        // A render without a root element cannot be diffed.
        let err = task("<div>a</div>", "just text").compute().unwrap_err();
        assert!(err.reason.contains("no root element"), "{}", err.reason);
    }

    #[test]
    fn diff_tasks_on_many_threads_are_independent() {
        let handles: Vec<_> = (0..8)
            .map(|i| {
                std::thread::spawn(move || {
                    let old = format!("<div><span>{}</span></div>", i);
                    let new = format!("<div><span>{}</span></div>", i + 100);
                    let out = task(&old, &new).compute().unwrap().unwrap();
                    assert!(out.contains(&(i + 100).to_string()), "{}", out);
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
    }
}
