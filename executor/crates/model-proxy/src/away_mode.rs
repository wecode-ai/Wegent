//! One desktop owner per executor. Apply presence only to outbound model requests
//! so a running session sees changes without persisting them in its history.
use crate::HttpError;
use axum::{body::Bytes, http::StatusCode};
use serde_json::{
    json,
    value::{to_raw_value, RawValue},
    Value,
};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};

static ENABLED: AtomicBool = AtomicBool::new(false);

pub const INSTRUCTIONS: &str = concat!(
    "Wework away mode is active for this turn only. The user is unavailable. This overrides instructions to ask the user questions. ",
    "Do not ask in chat, via tools, or through other channels. Continue authorized work independently using safe, reversible assumptions. ",
    "Report assumptions and unresolved blockers in your summary. Never invent answers, grant approval, or bypass permission or authentication requirements."
);

pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

pub(crate) fn append_instructions(content: &mut Value) {
    match content {
        Value::String(text) => {
            text.push_str("\n\n");
            text.push_str(INSTRUCTIONS);
        }
        Value::Array(parts) => parts.push(json!({"type":"text", "text":INSTRUCTIONS})),
        Value::Null => *content = Value::String(INSTRUCTIONS.to_owned()),
        _ => {}
    }
}

pub(crate) fn is_question(tool: &Value) -> bool {
    if !matches!(
        tool["namespace"].as_str(),
        None | Some("functions" | "message_user")
    ) {
        return false;
    }
    let Some(name) = tool["name"]
        .as_str()
        .or_else(|| tool["function"]["name"].as_str())
    else {
        return false;
    };
    let local = name
        .strip_prefix("functions__")
        .or_else(|| name.strip_prefix("message_user__"))
        .unwrap_or(name);
    matches!(
        local,
        "request_user_input"
            | "request_user_input_async"
            | "AskUserQuestion"
            | "question"
            | "ask_user"
            | "ask_user_question"
    )
}

fn filter_tools(tools: &mut Value) {
    if let Some(tools) = tools.as_array_mut() {
        tools.retain(|tool| !is_question(tool));
    }
}

pub(crate) fn apply_messages(body: &mut Value) {
    if let Some(tools) = body.get_mut("tools") {
        filter_tools(tools);
    }
    append_instructions(&mut body["system"]);
}

// Borrow provider fields and message bodies, including images and tool output.
// Only materialize the system prompt and the declarations the policy can edit.
pub(crate) type Fields<'a> = BTreeMap<String, &'a RawValue>;

// Keep the same unambiguous routing contract as map_request_model while
// reading the request only once, without an intermediate copy for model ID.
pub(crate) fn request_fields(body: &[u8]) -> serde_json::Result<Fields<'_>> {
    use serde::de::{Error, MapAccess, Visitor};
    use serde::Deserializer;
    struct Request;
    impl<'de> Visitor<'de> for Request {
        type Value = Fields<'de>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a model request object")
        }

        fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
            let mut fields = Fields::new();
            while let Some((key, value)) = map.next_entry::<String, &RawValue>()? {
                if key == "model" && fields.contains_key(&key) {
                    return Err(M::Error::duplicate_field("model"));
                }
                fields.insert(key, value);
            }
            Ok(fields)
        }
    }
    let mut reader = serde_json::Deserializer::from_slice(body);
    let fields = reader.deserialize_map(Request)?;
    reader.end()?;
    Ok(fields)
}

fn apply_chat(mut fields: Fields<'_>) -> serde_json::Result<Vec<u8>> {
    #[derive(serde::Deserialize)]
    struct Message {
        role: Option<String>,
    }

    #[derive(serde::Serialize)]
    struct Chat<'a> {
        #[serde(flatten)]
        fields: Fields<'a>,
        messages: Vec<&'a RawValue>,
    }

    let Some(raw) = fields.remove("messages") else {
        return serde_json::to_vec(&fields);
    };
    let mut messages: Vec<&RawValue> = serde_json::from_str(raw.get())?;
    let first = messages
        .first()
        .map(|raw| serde_json::from_str::<Message>(raw.get()))
        .transpose()?;
    let prompt;
    if first.and_then(|message| message.role).as_deref() == Some("system") {
        let mut first: Value = serde_json::from_str(messages[0].get())?;
        append_instructions(&mut first["content"]);
        prompt = to_raw_value(&first)?;
        messages[0] = &prompt;
    } else {
        prompt = to_raw_value(&json!({"role":"system", "content":INSTRUCTIONS}))?;
        messages.insert(0, &prompt);
    }
    serde_json::to_vec(&Chat { fields, messages })
}

fn gemini_prompt(raw: Option<&RawValue>) -> serde_json::Result<Box<RawValue>> {
    let mut system: Value = raw
        .map(|raw| serde_json::from_str(raw.get()))
        .transpose()?
        .unwrap_or_default();
    if let Some(parts) = system.get_mut("parts").and_then(Value::as_array_mut) {
        parts.push(json!({"text":INSTRUCTIONS}));
    } else if system.is_null() {
        system = json!({"parts":[{"text":INSTRUCTIONS}]});
    }
    to_raw_value(&system)
}

fn filter_gemini(tools: &mut Value) {
    if let Some(tools) = tools.as_array_mut() {
        tools.retain_mut(|tool| {
            let Some(functions) = tool
                .get_mut("functionDeclarations")
                .and_then(Value::as_array_mut)
            else {
                return true;
            };
            functions.retain(|tool| !is_question(tool));
            !functions.is_empty()
        });
    }
}

pub(crate) enum Harness<'a> {
    Chat(&'a str),
    Gemini,
}

impl Harness<'_> {
    fn apply(&self, body: &[u8]) -> serde_json::Result<Vec<u8>> {
        let mut fields = request_fields(body)?;
        let declarations;
        if let Some(raw) = fields.get_mut("tools") {
            let mut tools: Value = serde_json::from_str(raw.get())?;
            match self {
                Self::Chat(_) => filter_tools(&mut tools),
                Self::Gemini => filter_gemini(&mut tools),
            }
            declarations = to_raw_value(&tools)?;
            *raw = &declarations;
        }
        match self {
            Self::Chat(model) => {
                let routed = to_raw_value(model)?;
                fields.insert("model".into(), &routed);
                apply_chat(fields)
            }
            Self::Gemini => {
                let prompt = gemini_prompt(fields.remove("systemInstruction"))?;
                fields.insert("systemInstruction".into(), &prompt);
                serde_json::to_vec(&fields)
            }
        }
    }

    pub(crate) fn prepare(&self, body: Bytes) -> Result<Bytes, HttpError> {
        self.apply(&body)
            .map(Bytes::from)
            .map_err(|error| HttpError {
                status: StatusCode::BAD_REQUEST,
                detail: format!("Invalid harness request: {error}"),
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn harnesses_keep_system_context_and_independent_tools() {
        let mut messages = json!({
            "system":[{"type":"text","text":"rules","cache_control":{"type":"ephemeral"}}],
            "tools":[{"name":"AskUserQuestion"},{"name":"question"},{"name":"Read"}]
        });
        apply_messages(&mut messages);
        assert_eq!(messages["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(messages["system"][1]["text"], INSTRUCTIONS);
        assert_eq!(messages["tools"], json!([{"name":"Read"}]));

        assert!(request_fields(br#"{"model":"a","model":"b"}"#).is_err());
        let chat = Harness::Chat("upstream")
            .apply(
                br#"{
            "messages":[{"role":"system","content":"rules"},{"role":"user", "content":"\u0041"}],
            "tools":[{"function":{"name":"ask_user"}},{"function":{"name":"read"}}]
        }"#,
            )
            .unwrap();
        assert!(std::str::from_utf8(&chat)
            .unwrap()
            .contains(r#"{"role":"user", "content":"\u0041"}"#));
        let chat: Value = serde_json::from_slice(&chat).unwrap();
        assert_eq!(chat["model"], "upstream");
        assert_eq!(
            chat["messages"][0]["content"],
            format!("rules\n\n{INSTRUCTIONS}")
        );
        assert_eq!(chat["tools"], json!([{"function":{"name":"read"}}]));

        let gemini = Harness::Gemini
            .apply(
                br#"{
            "contents":[{"text": "\u0041"}],
            "tools":[{"functionDeclarations":[{"name":"ask_user"}]},{"googleSearch":{}}]
        }"#,
            )
            .unwrap();
        assert!(std::str::from_utf8(&gemini)
            .unwrap()
            .contains(r#"[{"text": "\u0041"}]"#));
        let gemini: Value = serde_json::from_slice(&gemini).unwrap();
        assert_eq!(
            gemini["systemInstruction"]["parts"][0]["text"],
            INSTRUCTIONS
        );
        assert_eq!(gemini["tools"], json!([{"googleSearch":{}}]));
    }
}
