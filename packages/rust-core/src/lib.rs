//! LiveTS Core - High-performance Rust engine for real-time web applications
//!
//! This module provides the core functionality for LiveTS, including:
//! - WebSocket connection management
//! - HTML diffing and patching
//! - Event routing and handling
//! - Pub/Sub messaging system

#![deny(clippy::all)]

use napi_derive::napi;

mod broker;
mod cache;
mod connection;
mod differ;
mod events;
mod parser;
mod pubsub;
mod types;

pub use broker::{BrokerConfig, BrokerEvent, BrokerServer};
pub use cache::ComponentCache;
pub use connection::ConnectionManager;
pub use differ::HtmlDiffer;
pub use events::EventRouter;
pub use parser::EventParser;
pub use pubsub::PubSubSystem;
pub use types::*;

use dashmap::DashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::runtime::Runtime;
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, JsFunction, Result as NapiResult, threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode}};

/// The main LiveTS engine that coordinates all core functionality
#[napi]
pub struct LiveTSEngine {
    html_differ: HtmlDiffer,
    event_parser: EventParser,
    component_cache: ComponentCache,
    event_processor_callback: Option<ThreadsafeFunction<String>>,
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
            event_processor_callback: None,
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

        let serialized = serde_json::to_string(&patches)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;

        Ok(serialized)
    }

    /// Renders a component and returns compact string patches for ultra-efficient WebSocket transmission
    #[napi]
    pub fn render_component_compact(
        &self,
        _component_id: String,
        old_html: String,
        new_html: String,
    ) -> napi::Result<String> {
        let patches = self
            .html_differ
            .diff(&old_html, &new_html)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;

        // Convert patches to compact string format
        let compact_patches = self
            .html_differ
            .patches_to_compact(patches);

        let serialized = serde_json::to_string(&compact_patches)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;

        Ok(serialized)
    }

    /// Renders a component and returns complete ultra-compact WebSocket message
    /// This eliminates ALL JSON operations in TypeScript layer
    #[napi]
    pub fn render_component_message(
        &self,
        component_id: String,
        old_html: String,
        new_html: String,
    ) -> napi::Result<String> {
        let patches = self
            .html_differ
            .diff(&old_html, &new_html)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;

        // Convert patches to compact string format
        let compact_patches = self
            .html_differ
            .patches_to_compact(patches);

        // Build complete WebSocket message using direct string formatting
        let short_id = &component_id[..8.min(component_id.len())];
        let patches_str = compact_patches
            .iter()
            .map(|p| format!("\"{}\"", p))
            .collect::<Vec<_>>()
            .join(",");
        
        let message = format!(r#"{{"t":"p","c":"{}","d":[{}]}}"#, short_id, patches_str);
        
        Ok(message)
    }

    /// Parse WebSocket event message directly in Rust (Phase 1 optimization)
    /// This eliminates Node.js parsing overhead and reduces FFI crossings
    #[napi]
    pub fn parse_event_message(&self, raw_message: String) -> napi::Result<String> {
        match self.event_parser.parse_message(&raw_message) {
            Ok(parsed_event) => {
                // Validate the parsed event
                if let Err(e) = self.event_parser.validate_event(&parsed_event) {
                    return Err(napi::Error::from_reason(format!("Event validation failed: {}", e)));
                }

                // Serialize the parsed event for Node.js callback
                match serde_json::to_string(&parsed_event) {
                    Ok(json) => Ok(json),
                    Err(e) => Err(napi::Error::from_reason(format!("Serialization failed: {}", e))),
                }
            }
            Err(e) => Err(napi::Error::from_reason(format!("Event parsing failed: {}", e))),
        }
    }

    /// Fast check if message is a ping (avoids parsing overhead)
    #[napi]
    pub fn is_ping_message(&self, raw_message: String) -> bool {
        raw_message == "\"p\""
    }

    /// Set the TypeScript event processor callback
    #[napi]
    pub fn set_event_processor(&mut self, _env: Env, callback: JsFunction) -> NapiResult<()> {
        let tsfn: ThreadsafeFunction<String> = callback.create_threadsafe_function(0, |ctx: napi::threadsafe_function::ThreadSafeCallContext<String>| {
            match ctx.env.create_string(&ctx.value) {
                Ok(js_string) => Ok(vec![js_string]),
                Err(e) => Err(e),
            }
        })?;
        
        self.event_processor_callback = Some(tsfn);
        Ok(())
    }

    /// Parse event and prepare for processing (Phase 2 step 1)
    /// Returns parsed event data with cached HTML for TypeScript processing
    #[napi]
    pub fn parse_event_and_get_cache(&self, raw_message: String) -> napi::Result<String> {
        // 1. Parse event in Rust (no FFI)
        let parsed_event = match self.event_parser.parse_message(&raw_message) {
            Ok(event) => event,
            Err(e) => return Err(napi::Error::from_reason(format!("Parse failed: {}", e))),
        };

        // 2. Get cached HTML (no FFI)
        let old_html = self.component_cache
            .get_html(&parsed_event.component_id)
            .unwrap_or_else(|| String::new());

        // 3. Return structured data for TypeScript processing
        let request_with_cache = serde_json::json!({
            "component_id": parsed_event.component_id,
            "event_name": parsed_event.event_name,
            "event_data": parsed_event.event_data,
            "old_html": old_html
        });

        Ok(request_with_cache.to_string())
    }

    /// Process response and generate message (Phase 2 step 2)
    /// Takes new HTML from TypeScript and generates optimized diff response
    #[napi]
    pub fn process_response_and_generate_message(&self, component_id: String, old_html: String, new_html: String) -> napi::Result<String> {
        // 1. Update cache with new HTML (no FFI)
        self.component_cache.set_html(&component_id, new_html.clone());

        // 2. Generate diff and compact message (no FFI)
        let message = self
            .render_component_message(component_id, old_html, new_html)
            .map_err(|e| napi::Error::from_reason(format!("Diff generation failed: {}", e)))?;

        Ok(message)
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
        self.component_cache.remove_component(&component_id).is_some()
    }

    /// Get cache statistics
    #[napi]
    pub fn get_cache_stats(&self) -> napi::Result<String> {
        let stats = self.component_cache.stats();
        serde_json::to_string(&stats)
            .map_err(|e| napi::Error::from_reason(format!("Stats serialization failed: {}", e)))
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
}

impl napi::Task for StopTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<()> {
        if let Some(server) = self.server.take() {
            if !self.rt.block_on(server.shutdown(STOP_GRACE)) {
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
    pub fn listen(&mut self, host: String, port: u16, options: Option<BrokerOptions>) -> napi::Result<u32> {
        if self.server.is_some() {
            return Err(napi::Error::from_reason("WebSocket broker is already listening"));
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
            .block_on(BrokerServer::bind(&addr, config, self.connections.clone(), sink))
            .map_err(|e| napi::Error::from_reason(format!("Failed to bind WebSocket broker on {}: {}", addr, e)))?;
        let bound_port = server.local_addr().port();
        self.server = Some(Arc::new(server));
        Ok(bound_port.into())
    }

    /// Stop listening and close all connections (Close frame 1001). Resolves once
    /// connections have closed or a short grace period elapsed. Idempotent.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn stop(&mut self) -> AsyncTask<StopTask> {
        AsyncTask::new(StopTask {
            rt: self.rt.clone(),
            server: self.server.take(),
        })
    }

    /// Number of open WebSocket connections
    #[napi(getter)]
    pub fn connection_count(&self) -> u32 {
        self.connections.connection_count() as u32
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

    /// Register a component to a connection (for targeted broadcasts)
    #[napi]
    pub fn register_component(&self, component_id: String, connection_id: String) -> napi::Result<()> {
        self.connections
            .register_component(component_id, connection_id)
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// Unregister a component from a connection
    #[napi]
    pub fn unregister_component(&self, component_id: String, connection_id: String) -> napi::Result<()> {
        self.connections
            .unregister_component(&component_id, &connection_id)
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }
}
