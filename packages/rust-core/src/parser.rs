//! Client→server WebSocket frame parsing (wire protocol v2)
//!
//! Every frame is a JSON array decoded with `serde_json`:
//! - `["e", componentId, eventName, value, checked, tagName, ref?, meta?]`
//!   (`meta` = `{key, ctrlKey?, shiftKey?, altKey?, metaKey?}`, only after a ref)
//! - `["j", componentId, joinToken]`
//! - `["h", componentId, eventName, payload]` (client hook event)
//! - `["p"]`
//! - `["l", componentId]`

use crate::types::*;
use serde_json::Value;

/// Parser for client→server frames
pub struct EventParser;

impl EventParser {
    pub fn new() -> Self {
        Self
    }

    /// Fast check whether a raw frame is a ping (`["p"]`)
    pub fn is_ping(&self, raw_message: &str) -> bool {
        raw_message.trim() == r#"["p"]"#
    }

    /// Parse a raw WebSocket text frame into a `ClientFrame`
    pub fn parse_frame(&self, raw_message: &str) -> Result<ClientFrame> {
        if self.is_ping(raw_message) {
            return Ok(ClientFrame::Ping);
        }

        let parts: Vec<Value> = serde_json::from_str(raw_message)
            .map_err(|e| LiveTSError::InvalidInput(format!("Frame is not a JSON array: {}", e)))?;

        let kind = parts
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| LiveTSError::InvalidInput("Frame is missing its kind".to_string()))?;

        match (kind, parts.len()) {
            ("p", 1) => Ok(ClientFrame::Ping),
            ("e", 6..=8) => Ok(ClientFrame::Event {
                component_id: non_empty_str(&parts[1], "componentId")?,
                event_name: non_empty_str(&parts[2], "eventName")?,
                value: str_field(&parts[3], "value")?,
                checked: parts[4].as_bool().ok_or_else(|| {
                    LiveTSError::InvalidInput("Field 'checked' must be a boolean".to_string())
                })?,
                tag_name: str_field(&parts[5], "tagName")?,
                event_ref: match parts.get(6) {
                    None => None,
                    Some(v) => Some(ref_field(v)?),
                },
                meta: match parts.get(7) {
                    None => None,
                    Some(v) => Some(meta_field(v)?),
                },
            }),
            ("j", 3) => Ok(ClientFrame::Join {
                component_id: non_empty_str(&parts[1], "componentId")?,
                token: str_field(&parts[2], "token")?,
            }),
            ("h", 4) => Ok(ClientFrame::Hook {
                component_id: non_empty_str(&parts[1], "componentId")?,
                event_name: non_empty_str(&parts[2], "eventName")?,
                payload: parts[3].clone(),
            }),
            ("l", 2) => Ok(ClientFrame::Leave {
                component_id: non_empty_str(&parts[1], "componentId")?,
            }),
            (kind, len) => Err(LiveTSError::InvalidInput(format!(
                "Unknown frame kind '{}' with {} elements",
                kind, len
            ))),
        }
    }
}

fn str_field(value: &Value, name: &str) -> Result<String> {
    value
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| LiveTSError::InvalidInput(format!("Field '{}' must be a string", name)))
}

/// Largest integer a JS number represents exactly (2^53 - 1).
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn ref_field(value: &Value) -> Result<u64> {
    value
        .as_u64()
        .filter(|r| *r <= MAX_SAFE_INTEGER)
        .ok_or_else(|| {
            LiveTSError::InvalidInput("Field 'ref' must be a non-negative safe integer".to_string())
        })
}

fn bool_or_false(obj: &serde_json::Map<String, Value>, name: &str) -> Result<bool> {
    match obj.get(name) {
        None => Ok(false),
        Some(v) => v.as_bool().ok_or_else(|| {
            LiveTSError::InvalidInput(format!("Field 'meta.{}' must be a boolean", name))
        }),
    }
}

/// Event details object (8th element). Unknown fields are ignored.
fn meta_field(value: &Value) -> Result<EventMeta> {
    let obj = value
        .as_object()
        .ok_or_else(|| LiveTSError::InvalidInput("Field 'meta' must be an object".to_string()))?;
    Ok(EventMeta {
        key: obj
            .get("key")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| {
                LiveTSError::InvalidInput("Field 'meta.key' must be a string".to_string())
            })?,
        ctrl_key: bool_or_false(obj, "ctrlKey")?,
        shift_key: bool_or_false(obj, "shiftKey")?,
        alt_key: bool_or_false(obj, "altKey")?,
        meta_key: bool_or_false(obj, "metaKey")?,
    })
}

fn non_empty_str(value: &Value, name: &str) -> Result<String> {
    let s = str_field(value, name)?;
    if s.is_empty() {
        return Err(LiveTSError::InvalidInput(format!(
            "Field '{}' cannot be empty",
            name
        )));
    }
    Ok(s)
}

impl Default for EventParser {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "3f2a6c1e-9d4b-4c8a-b1e2-7f6d5c4b3a21";

    #[test]
    fn test_parse_event_frame() {
        let parser = EventParser::new();
        let message = format!(r#"["e","{}","increment","",false,"button"]"#, ID);

        let result = parser.parse_frame(&message).unwrap();
        assert_eq!(
            result,
            ClientFrame::Event {
                component_id: ID.to_string(),
                event_name: "increment".to_string(),
                value: String::new(),
                checked: false,
                tag_name: "button".to_string(),
                event_ref: None,
                meta: None,
            }
        );
    }

    #[test]
    fn test_parse_event_frame_with_ref() {
        let parser = EventParser::new();
        let message = format!(r#"["e","{}","save","",false,"button",42]"#, ID);
        match parser.parse_frame(&message).unwrap() {
            ClientFrame::Event { event_ref, .. } => assert_eq!(event_ref, Some(42)),
            other => panic!("unexpected frame: {:?}", other),
        }
        let json = serde_json::to_value(parser.parse_frame(&message).unwrap()).unwrap();
        assert_eq!(json["ref"], serde_json::json!(42));
        // Without a ref the key is omitted entirely (old clients).
        let old = format!(r#"["e","{}","save","",false,"button"]"#, ID);
        let json = serde_json::to_value(parser.parse_frame(&old).unwrap()).unwrap();
        assert!(json.get("ref").is_none());
    }

    #[test]
    fn test_parse_event_frame_with_meta() {
        let parser = EventParser::new();
        let message = format!(
            r#"["e","{}","search","ab",false,"input",3,{{"key":"Enter","ctrlKey":true,"future":1}}]"#,
            ID
        );
        let frame = parser.parse_frame(&message).unwrap();
        match &frame {
            ClientFrame::Event {
                event_ref, meta, ..
            } => {
                assert_eq!(*event_ref, Some(3));
                assert_eq!(
                    meta.as_ref().unwrap(),
                    &EventMeta {
                        key: "Enter".to_string(),
                        ctrl_key: true,
                        ..Default::default()
                    }
                );
            }
            other => panic!("unexpected frame: {:?}", other),
        }
        let json = serde_json::to_value(frame).unwrap();
        assert_eq!(
            json["meta"],
            serde_json::json!({
                "key": "Enter",
                "ctrlKey": true,
                "shiftKey": false,
                "altKey": false,
                "metaKey": false
            })
        );
        // Without meta the key is omitted (clicks, old clients).
        let old = format!(r#"["e","{}","save","",false,"button",1]"#, ID);
        let json = serde_json::to_value(parser.parse_frame(&old).unwrap()).unwrap();
        assert!(json.get("meta").is_none());
    }

    #[test]
    fn test_parse_event_with_special_characters() {
        let parser = EventParser::new();
        let value = "a|b|c \"quoted\" back\\slash\nnew line æøå 🦀 \u{2028}";
        let frame = serde_json::json!(["e", ID, "input", value, true, "input"]).to_string();

        match parser.parse_frame(&frame).unwrap() {
            ClientFrame::Event {
                component_id,
                event_name,
                value: parsed,
                checked,
                tag_name,
                event_ref,
                meta,
            } => {
                assert_eq!(meta, None);
                assert_eq!(event_ref, None);
                assert_eq!(component_id, ID);
                assert_eq!(event_name, "input");
                assert_eq!(parsed, value);
                assert!(checked);
                assert_eq!(tag_name, "input");
            }
            other => panic!("unexpected frame: {:?}", other),
        }
    }

    #[test]
    fn test_parse_join_frame() {
        let parser = EventParser::new();
        let frame = format!(r#"["j","{}","tok|en"]"#, ID);
        assert_eq!(
            parser.parse_frame(&frame).unwrap(),
            ClientFrame::Join {
                component_id: ID.to_string(),
                token: "tok|en".to_string()
            }
        );
    }

    #[test]
    fn test_parse_hook_frame() {
        let parser = EventParser::new();
        let payload = serde_json::json!({"x": [1, 2.5, null], "s": "a|\"b\"", "ok": true});
        let frame = serde_json::json!(["h", ID, "point", payload]).to_string();
        assert_eq!(
            parser.parse_frame(&frame).unwrap(),
            ClientFrame::Hook {
                component_id: ID.to_string(),
                event_name: "point".to_string(),
                payload: payload.clone(),
            }
        );
        let json = serde_json::to_value(parser.parse_frame(&frame).unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "h",
                "componentId": ID,
                "eventName": "point",
                "payload": payload
            })
        );
        // Any JSON value is a valid payload, including null and scalars.
        for p in ["null", "1", "\"s\"", "[]"] {
            let frame = format!(r#"["h","{}","evt",{}]"#, ID, p);
            assert!(
                parser.parse_frame(&frame).is_ok(),
                "should accept {}",
                frame
            );
        }
    }

    #[test]
    fn test_parse_leave_frame() {
        let parser = EventParser::new();
        let frame = format!(r#"["l","{}"]"#, ID);
        let parsed = parser.parse_frame(&frame).unwrap();
        assert_eq!(
            parsed,
            ClientFrame::Leave {
                component_id: ID.to_string()
            }
        );
        assert_eq!(
            serde_json::to_value(parsed).unwrap(),
            serde_json::json!({ "kind": "l", "componentId": ID })
        );
    }

    #[test]
    fn test_ping_message() {
        let parser = EventParser::new();
        assert!(parser.is_ping(r#"["p"]"#));
        assert_eq!(parser.parse_frame(r#"["p"]"#).unwrap(), ClientFrame::Ping);
        assert_eq!(parser.parse_frame(r#"[ "p" ]"#).unwrap(), ClientFrame::Ping);
    }

    #[test]
    fn test_invalid_frames() {
        let parser = EventParser::new();
        let invalid = [
            "invalid message format",
            r#""p""#,
            r#""e|abc12345|increment||0|button""#,
            r#"{"type":"event","componentId":"x","eventName":"click"}"#,
            "[]",
            r#"["x"]"#,
            r#"["e","id","click","",false]"#,
            r#"["e","","click","",false,"button"]"#,
            r#"["e","id","","",false,"button"]"#,
            r#"["e","id","click",1,false,"button"]"#,
            r#"["e","id","click","","1","button"]"#,
            r#"["j","id"]"#,
            r#"["j","",""]"#,
            r#"["h","id","evt"]"#,
            r#"["h","","evt",1]"#,
            r#"["h","id","",1]"#,
            r#"["h","id",5,1]"#,
            r#"["h","id","evt",1,2]"#,
            r#"["l"]"#,
            r#"["l",""]"#,
            r#"["l",1]"#,
            r#"["l","id","extra"]"#,
            r#"["e","id","click","",false,"button",-1]"#,
            r#"["e","id","click","",false,"button",1.5]"#,
            r#"["e","id","click","",false,"button","1"]"#,
            r#"["e","id","click","",false,"button",null]"#,
            r#"["e","id","click","",false,"button",9007199254740992]"#,
            r#"["e","id","click","",false,"button",1,2]"#,
            r#"["e","id","click","",false,"button",1,{"key":"a"},3]"#,
            r#"["e","id","click","",false,"button",null,{"key":"a"}]"#,
            r#"["e","id","click","",false,"button",1,null]"#,
            r#"["e","id","click","",false,"button",1,"a"]"#,
            r#"["e","id","click","",false,"button",1,{}]"#,
            r#"["e","id","click","",false,"button",1,{"key":1}]"#,
            r#"["e","id","click","",false,"button",1,{"key":"a","ctrlKey":1}]"#,
        ];
        for frame in invalid {
            assert!(
                parser.parse_frame(frame).is_err(),
                "should reject {}",
                frame
            );
        }
    }

    #[test]
    fn test_parsed_frame_serialization_shape() {
        let parser = EventParser::new();
        let frame = format!(r#"["e","{}","toggle","on",true,"input"]"#, ID);
        let json = serde_json::to_value(parser.parse_frame(&frame).unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "e",
                "componentId": ID,
                "eventName": "toggle",
                "value": "on",
                "checked": true,
                "tagName": "input"
            })
        );
        let ping = serde_json::to_value(ClientFrame::Ping).unwrap();
        assert_eq!(ping, serde_json::json!({ "kind": "p" }));
    }
}
