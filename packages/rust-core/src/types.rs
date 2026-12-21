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

/// A decoded client→server WebSocket frame (wire protocol v2).
///
/// On the wire every frame is a JSON array:
/// - `["e", componentId, eventName, value, checked, tagName]`
/// - `["j", componentId, joinToken]`
/// - `["p"]`
///
/// This normalized form is what `LiveTSEngine::parse_client_frame` hands to
/// TypeScript (serialized as `{"kind": "e" | "j" | "p", ...}`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ClientFrame {
    #[serde(rename = "e", rename_all = "camelCase")]
    Event {
        component_id: String,
        event_name: String,
        value: String,
        checked: bool,
        tag_name: String,
    },
    #[serde(rename = "j", rename_all = "camelCase")]
    Join { component_id: String, token: String },
    #[serde(rename = "p")]
    Ping,
}

/// Component HTML cache entry
#[derive(Debug, Clone)]
pub struct CachedComponent {
    pub component_id: String,
    pub current_html: String,
    pub last_updated: u64,
}

/// Information about the DOM element that triggered the event
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EventTarget {
    pub tag_name: String,
    pub attributes: HashMap<String, String>,
    pub value: Option<String>,
    pub checked: Option<bool>,
}

/// DOM patch operation for updating the client-side DOM
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum DomPatch {
    ReplaceText {
        selector: String,
        content: String,
    },
    UpdateText {
        selector: String,
        text: String,
    },
    SetAttribute {
        selector: String,
        attr: String,
        value: String,
    },
    RemoveAttribute {
        selector: String,
        attr: String,
    },
    ReplaceElement {
        selector: String,
        html: String,
    },
    InsertElement {
        parent: String,
        position: InsertPosition,
        html: String,
    },
    RemoveElement {
        selector: String,
    },
    ReplaceInnerHtml {
        selector: String,
        html: String,
    },
}

/// Position for inserting new elements
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum InsertPosition {
    BeforeBegin,
    AfterBegin,
    BeforeEnd,
    AfterEnd,
}

impl InsertPosition {
    /// The `insertAdjacentHTML` position name used on the wire.
    pub fn as_wire(&self) -> &'static str {
        match self {
            InsertPosition::BeforeBegin => "beforebegin",
            InsertPosition::AfterBegin => "afterbegin",
            InsertPosition::BeforeEnd => "beforeend",
            InsertPosition::AfterEnd => "afterend",
        }
    }
}

/// Converts a selector produced by the differ to a wire-protocol target.
///
/// `[data-ts-sel="x"]` becomes `x`; anything else is passed through as-is.
/// The empty string targets the component root (`[data-livets-id=componentId]`).
pub fn selector_to_target(selector: &str) -> &str {
    selector
        .strip_prefix("[data-ts-sel=\"")
        .and_then(|s| s.strip_suffix("\"]"))
        .unwrap_or(selector)
}

impl DomPatch {
    /// Encodes the patch as a wire-protocol v2 array: `[op, target, ...args]`.
    ///
    /// Ops: `t` text, `a` set attribute, `r` remove attribute, `h` innerHTML,
    /// `e` replace element, `i` insertAdjacentHTML (args: position, html),
    /// `d` remove element.
    pub fn to_wire(&self) -> serde_json::Value {
        use serde_json::json;
        match self {
            DomPatch::ReplaceText { selector, content: text }
            | DomPatch::UpdateText { selector, text } => {
                json!(["t", selector_to_target(selector), text])
            }
            DomPatch::SetAttribute { selector, attr, value } => {
                json!(["a", selector_to_target(selector), attr, value])
            }
            DomPatch::RemoveAttribute { selector, attr } => {
                json!(["r", selector_to_target(selector), attr])
            }
            DomPatch::ReplaceInnerHtml { selector, html } => {
                json!(["h", selector_to_target(selector), html])
            }
            DomPatch::ReplaceElement { selector, html } => {
                json!(["e", selector_to_target(selector), html])
            }
            DomPatch::InsertElement { parent, position, html } => {
                json!(["i", selector_to_target(parent), position.as_wire(), html])
            }
            DomPatch::RemoveElement { selector } => json!(["d", selector_to_target(selector)]),
        }
    }
}

/// Builds a server→client patch frame: `["p", componentId, [patch, ...]]`.
pub fn patch_frame(component_id: &str, patches: &[DomPatch]) -> String {
    let wire: Vec<serde_json::Value> = patches.iter().map(DomPatch::to_wire).collect();
    serde_json::json!(["p", component_id, wire]).to_string()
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
