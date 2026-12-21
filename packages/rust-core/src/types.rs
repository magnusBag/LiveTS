//! Type definitions for the LiveTS core engine

use serde::{Deserialize, Serialize};

/// Unique identifier for a WebSocket connection
pub type ConnectionId = String;

/// Unique identifier for a component instance
pub type ComponentId = String;

/// A decoded client→server WebSocket frame (wire protocol v2).
///
/// On the wire every frame is a JSON array:
/// - `["e", componentId, eventName, value, checked, tagName, ref?, meta?]`
///   (`meta`, an object, is only valid after a `ref`; see [`EventMeta`])
/// - `["j", componentId, joinToken]`
/// - `["h", componentId, eventName, payload]` (client hook event; `payload`
///   is any JSON value)
/// - `["p"]`
/// - `["l", componentId]` (leave: the client navigated away from it)
///
/// This normalized form is what `LiveTSEngine::parse_client_frame` hands to
/// TypeScript (serialized as `{"kind": "e" | "j" | "h" | "p" | "l", ...}`).
/// Event details carried in the optional 8th element of an `e` frame.
///
/// On the wire it is a JSON object: `{"key": string, "ctrlKey"?: bool,
/// "shiftKey"?: bool, "altKey"?: bool, "metaKey"?: bool}`. Missing modifiers
/// are `false`; unknown fields are ignored so newer clients can add more.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EventMeta {
    pub key: String,
    pub ctrl_key: bool,
    pub shift_key: bool,
    pub alt_key: bool,
    pub meta_key: bool,
}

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
        /// Optional client event ref (7th element); the server acknowledges it
        /// with `["a", componentId, ref]` or as the 4th element of the patch frame.
        #[serde(rename = "ref", default, skip_serializing_if = "Option::is_none")]
        event_ref: Option<u64>,
        /// Optional event details (8th element), sent for keyboard events.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        meta: Option<EventMeta>,
    },
    #[serde(rename = "j", rename_all = "camelCase")]
    Join { component_id: String, token: String },
    #[serde(rename = "h", rename_all = "camelCase")]
    Hook {
        component_id: String,
        event_name: String,
        payload: serde_json::Value,
    },
    #[serde(rename = "p")]
    Ping,
    #[serde(rename = "l", rename_all = "camelCase")]
    Leave { component_id: String },
}

/// Component HTML cache entry
#[derive(Debug, Clone)]
pub struct CachedComponent {
    pub component_id: String,
    pub current_html: String,
    pub last_updated: u64,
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
}

/// Builds a server→client patch frame: `["p", componentId, [patch, ...]]`.
pub fn patch_frame(component_id: &str, patches: &[DomPatch]) -> String {
    let wire: Vec<serde_json::Value> = patches.iter().map(DomPatch::to_wire).collect();
    serde_json::json!(["p", component_id, wire]).to_string()
}

/// Error types for the LiveTS engine
#[derive(thiserror::Error, Debug)]
pub enum LiveTSError {
    #[error("Connection not found: {0}")]
    ConnectionNotFound(String),

    #[error("WebSocket error: {0}")]
    WebSocketError(String),

    #[error("HTML parsing error: {0}")]
    HtmlParsingError(String),

    #[error("Invalid input: {0}")]
    InvalidInput(String),
}

pub type Result<T> = std::result::Result<T, LiveTSError>;
