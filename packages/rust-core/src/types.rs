//! Type definitions for the LiveTS core engine

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Unique identifier for a WebSocket connection
pub type ConnectionId = String;

/// Unique identifier for a component instance
pub type ComponentId = String;

/// Unique identifier for a pub/sub channel
pub type ChannelId = String;

/// Client event sent from the browser
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientEvent {
    pub event_type: String,
    pub event_name: String,
    pub component_id: String,
    pub payload: serde_json::Value,
    pub target: Option<EventTarget>,
}

/// Optimized compact event format for high-performance parsing
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactEvent {
    pub component_id: String,
    pub event_name: String,
    pub value: String,
    pub checked: bool,
    pub tag_name: String,
}

/// Parsed event ready for processing
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedEvent {
    pub component_id: String,
    pub event_name: String,
    pub event_data: EventData,
}

/// Event data extracted from client
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventData {
    pub event_type: String,
    pub target: EventTarget,
}

/// Event parsing result
#[derive(Debug, Clone)]
pub enum EventParseResult {
    Compact(CompactEvent),
    Json(ClientEvent),
    Invalid(String),
}

/// Component HTML cache entry
#[derive(Debug, Clone)]
pub struct CachedComponent {
    pub component_id: String,
    pub current_html: String,
    pub last_updated: u64,
}

/// Event processing request for TypeScript callback
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventProcessingRequest {
    pub component_id: String,
    pub event_name: String,
    pub event_data: EventData,
}

/// Event processing response from TypeScript
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventProcessingResponse {
    pub success: bool,
    pub new_html: String,
    pub error: Option<String>,
}

/// Information about the DOM element that triggered the event
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventTarget {
    pub tag_name: String,
    pub attributes: HashMap<String, String>,
    pub value: Option<String>,
    pub checked: Option<bool>,
}

/// DOM patch operation for updating the client-side DOM.
///
/// Targets are element paths relative to the component root (the element
/// carrying `data-livets-id`): `""` is the root itself, `"0.3.1"` means
/// `root.children[0].children[3].children[1]`. Only element children count,
/// so text, whitespace and comment nodes never shift a path. Patches must be
/// applied in the order they are emitted; see `differ.rs` for the ordering
/// rule and the wire format produced by [`DomPatch::to_wire`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum DomPatch {
    /// `["t", target, text]`: set `textContent` (text is already entity-decoded).
    SetText { target: String, text: String },
    /// `["a", target, attr, value]`: set an attribute (value is entity-decoded).
    SetAttribute {
        target: String,
        attr: String,
        value: String,
    },
    /// `["r", target, attr]`: remove an attribute.
    RemoveAttribute { target: String, attr: String },
    /// `["h", target, html]`: replace the element's children with `html`.
    SetInnerHtml { target: String, html: String },
    /// `["e", target, html]`: replace the element itself (`outerHTML`).
    ReplaceElement { target: String, html: String },
    /// `["i", parent, index, html]`: insert `html` (one element) so that it
    /// becomes element child number `index` of `parent` (append when
    /// `index == parent.children.length`).
    InsertChild {
        parent: String,
        index: usize,
        html: String,
    },
    /// `["x", target]`: remove the element.
    RemoveElement { target: String },
    /// `["m", parent, from, to]`: move element child `from` of `parent` so
    /// that it ends up at element index `to`.
    MoveChild {
        parent: String,
        from: usize,
        to: usize,
    },
}

impl DomPatch {
    /// Encodes the patch as a protocol v2 JSON array `[op, target, ...args]`.
    pub fn to_wire(&self) -> serde_json::Value {
        use serde_json::json;
        match self {
            DomPatch::SetText { target, text } => json!(["t", target, text]),
            DomPatch::SetAttribute {
                target,
                attr,
                value,
            } => json!(["a", target, attr, value]),
            DomPatch::RemoveAttribute { target, attr } => json!(["r", target, attr]),
            DomPatch::SetInnerHtml { target, html } => json!(["h", target, html]),
            DomPatch::ReplaceElement { target, html } => json!(["e", target, html]),
            DomPatch::InsertChild {
                parent,
                index,
                html,
            } => json!(["i", parent, index, html]),
            DomPatch::RemoveElement { target } => json!(["x", target]),
            DomPatch::MoveChild { parent, from, to } => json!(["m", parent, from, to]),
        }
    }

    /// Encodes a list of patches as a protocol v2 JSON array of patch arrays.
    pub fn list_to_wire(patches: &[DomPatch]) -> serde_json::Value {
        serde_json::Value::Array(patches.iter().map(DomPatch::to_wire).collect())
    }
}

/// WebSocket message types
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WebSocketMessage {
    Patches {
        patches: Vec<DomPatch>,
    },
    Event {
        event: ClientEvent,
    },
    PubSub {
        channel: String,
        data: serde_json::Value,
    },
    Ping,
    Pong,
}

/// Error types for the LiveTS engine
#[derive(thiserror::Error, Debug)]
pub enum LiveTSError {
    #[error("Connection not found: {0}")]
    ConnectionNotFound(String),

    #[error("Component not found: {0}")]
    ComponentNotFound(String),

    #[error("WebSocket error: {0}")]
    WebSocketError(String),

    #[error("HTML parsing error: {0}")]
    HtmlParsingError(String),

    #[error("Serialization error: {0}")]
    SerializationError(String),

    #[error("Event routing error: {0}")]
    EventRoutingError(String),

    #[error("PubSub error: {0}")]
    PubSubError(String),

    #[error("Invalid input: {0}")]
    InvalidInput(String),
}

pub type Result<T> = std::result::Result<T, LiveTSError>;
