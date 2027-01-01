//! Model-facing discovery guidance for the native Code Mode runtime.
//! Tool registration, ALL_TOOLS, execution, permissions and results remain native.
use crate::away_mode;
use serde_json::{
    value::{to_raw_value, RawValue},
    Value,
};
use std::borrow::Cow;

const DISCOVERY_INSTRUCTIONS: &str =
    include_str!("../../../../../shared/assets/codexDiscoveryInstructions.md");

pub(super) fn prepare<'a>(
    body: &'a [u8],
    discovery: bool,
    away: bool,
    model: Option<&str>,
) -> Result<Cow<'a, [u8]>, serde_json::Error> {
    #[derive(serde::Serialize)]
    struct Native<'a> {
        #[serde(flatten)]
        fields: away_mode::Fields<'a>,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Vec<Cow<'a, RawValue>>>,
    }
    let mut fields = away_mode::request_fields(body)?;
    let away = away
        && fields
            .get("tool_choice")
            .is_none_or(|v| v.get() != r#""none""#);
    let mut changed = away;
    let prompt;
    if away {
        let mut value = fields
            .remove("instructions")
            .map(|raw| serde_json::from_str(raw.get()))
            .transpose()?
            .unwrap_or_default();
        away_mode::append_instructions(&mut value);
        prompt = to_raw_value(&value)?;
        fields.insert("instructions".into(), &prompt);
    }
    let declarations;
    if let Some(raw) = fields.get_mut("tools") {
        let mut tools: Value = serde_json::from_str(raw.get())?;
        if let Some(tools) = tools.as_array_mut() {
            changed |= apply_declarations(tools, discovery, away);
        }
        declarations = to_raw_value(&tools)?;
        *raw = &declarations;
    }
    let input = if fields
        .get("input")
        .is_some_and(|v| v.get().starts_with('['))
    {
        Some(native_input(
            fields.remove("input").unwrap(),
            discovery,
            away,
            &mut changed,
        )?)
    } else {
        None
    };
    if !changed {
        return Ok(Cow::Borrowed(body));
    }
    let routed;
    if let Some(model) = model {
        routed = to_raw_value(model)?;
        fields.insert("model".into(), &routed);
    }
    serde_json::to_vec(&Native { fields, input }).map(Cow::Owned)
}

// Native history can contain large images and opaque provider state. Retain
// those items verbatim, decoding just the two kinds that declare tools.
fn native_input<'a>(
    input: &'a RawValue,
    discovery: bool,
    away: bool,
    changed: &mut bool,
) -> serde_json::Result<Vec<Cow<'a, RawValue>>> {
    #[derive(serde::Deserialize)]
    struct Item {
        r#type: Option<String>,
    }
    let items: Vec<&RawValue> = serde_json::from_str(input.get())?;
    let mut output = Vec::with_capacity(items.len());
    for raw in items {
        if raw.get().starts_with('{') {
            let item: Item = serde_json::from_str(raw.get())?;
            if declaration_kind(item.r#type.as_deref(), away) {
                let mut item: Value = serde_json::from_str(raw.get())?;
                if apply_item(&mut item, discovery, away, changed) {
                    output.push(Cow::Owned(to_raw_value(&item)?));
                }
                continue;
            }
        }
        output.push(Cow::Borrowed(raw));
    }
    Ok(output)
}

fn declaration_kind(kind: Option<&str>, away: bool) -> bool {
    kind == Some("additional_tools") || away && kind == Some("tool_search_output")
}

fn apply_item(item: &mut Value, discovery: bool, away: bool, changed: &mut bool) -> bool {
    let additional = item["type"] == "additional_tools";
    if let Some(tools) = item.get_mut("tools").and_then(Value::as_array_mut) {
        *changed |= apply_declarations(tools, discovery && additional, away);
        // Search results must stay paired with calls even when all tools are hidden.
        return !away || !additional || !tools.is_empty();
    }
    true
}

pub(super) fn apply(body: &mut Value, discovery: bool, away: bool) -> bool {
    // Tool-free auxiliary requests do not participate in the conversation.
    let away = away && body.is_object() && body["tool_choice"] != "none";
    let mut changed = away;
    if away {
        away_mode::append_instructions(&mut body["instructions"]);
    }
    if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
        changed |= apply_declarations(tools, discovery, away);
    }
    if let Some(input) = body.get_mut("input").and_then(Value::as_array_mut) {
        input.retain_mut(|item| {
            !declaration_kind(item["type"].as_str(), away)
                || apply_item(item, discovery, away, &mut changed)
        });
    }
    changed
}

fn apply_declarations(tools: &mut Vec<Value>, discovery: bool, away: bool) -> bool {
    let mut changed = false;
    tools.retain_mut(|tool| {
        if tool["type"] == "namespace" {
            let functions = tool["name"] == "functions";
            if !(functions || away && tool["name"] == "message_user") {
                return true;
            }
            if let Some(members) = tool.get_mut("tools").and_then(Value::as_array_mut) {
                changed |= apply_declarations(members, discovery && functions, away);
                return !away || !members.is_empty();
            }
        } else if away && away_mode::is_question(tool) {
            return false;
        } else if discovery
            && tool["type"] == "custom"
            && tool["name"] == "exec"
            && tool["description"].as_str() != Some(DISCOVERY_INSTRUCTIONS)
        {
            changed = true;
            tool["description"] = Value::String(DISCOVERY_INSTRUCTIONS.to_owned());
        }
        true
    });
    changed
}
