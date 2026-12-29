// SPDX-License-Identifier: Apache-2.0

//! Validate the team input before permission checks or repository reads.
use super::{FastApiError, Update};
use serde_json::Value;
use wegent_http_compat::validation::{
    Field, Issue, Rule::*, defaulted, optional, required, validate,
};
use wegent_python_compat::json_compat::python_repr;

const SUMMARY: &[Field] = &[
    optional("agent_config", Dict),
    optional("agent_name", Text),
    optional("shell_type", Text),
];
const BOT: &[Field] = &[
    required("bot_id", Integer),
    optional("bot_prompt", Text),
    optional("role", Text),
    optional("requireConfirmation", Boolean),
    optional("contextPassing", Text),
    optional("bot", Model(SUMMARY)),
];
const LOCALIZED: &[Field] = &[optional("en", Text), optional("zh", Text)];
const PROMPT: &[Field] = &[
    optional("en", Text),
    optional("zh", Text),
    optional("mobile", Model(LOCALIZED)),
    optional("desktop", Model(LOCALIZED)),
];
const WORKFLOW: &[Field] = &[optional("mode", Text)];
const DISPLAY: &[Field] = &[optional("show_final_answer_only", Boolean)];
const MODE: &[Field] = &[
    defaulted(
        "allowedModelCategories",
        List(&Enum(&[
            "llm",
            "tts",
            "stt",
            "embedding",
            "rerank",
            "video",
            "image",
            "decision",
        ])),
    ),
    optional("hiddenVideoParams", List(&Text)),
];

fn phrases(value: &mut Value) -> Result<(), Issue> {
    if value.is_null() {
        *value = Value::Array(vec![]);
        return Ok(());
    }
    let items = value
        .as_array()
        .ok_or_else(|| Issue::value("quick_phrases must be a list"))?;
    let mut kept = vec![];
    for (i, item) in items.iter().enumerate() {
        let text = item
            .as_str()
            .ok_or_else(|| {
                Issue::value(format!(
                    "quick_phrases[{i}] must be a string, got {}",
                    python_repr(item)
                ))
            })?
            .trim();
        if !text.is_empty() {
            kept.push(Value::String(text.into()))
        }
    }
    if kept.len() > 6 {
        return Err(Issue::value("quick_phrases supports at most 6 items"));
    }
    if kept
        .iter()
        .any(|s| s.as_str().is_some_and(|s| s.chars().count() > 120))
    {
        return Err(Issue::value("quick phrase must be at most 120 characters"));
    }
    *value = Value::Array(kept);
    Ok(())
}

pub(super) fn decode(mut input: Value, create: bool) -> Result<Update, FastApiError> {
    let fields = [
        defaulted("quick_phrases", Check(phrases)),
        if create {
            required("name", Text)
        } else {
            optional("name", Text)
        },
        optional("displayName", Text),
        optional("description", Text),
        optional("collaboration_category", Short(64)),
        if create {
            required("bots", List(&Model(BOT)))
        } else {
            optional("bots", List(&Model(BOT)))
        },
        optional("workflow", Model(WORKFLOW)),
        optional("bind_mode", List(&Text)),
        optional("mode_spec", Model(MODE)),
        if create {
            defaulted("is_active", Boolean)
        } else {
            optional("is_active", Boolean)
        },
        optional("icon", Text),
        optional("display_config", Model(DISPLAY)),
        optional("inputPlaceholder", Model(PROMPT)),
        optional("requires_workspace", Boolean),
        if create {
            defaulted("namespace", Text)
        } else {
            optional("namespace", Text)
        },
    ];
    validate(&mut input, &fields)?;
    serde_json::from_value(input).map_err(super::internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn creation_collects_required_fields_in_declaration_order() {
        let body = decode(json!({}), true).err().unwrap().body_json();
        assert_eq!(body["error_code"], 422);
        assert_eq!(
            body["errors"],
            json!([
                {"type":"missing","loc":["body","name"],"msg":"Field required","input":{}},
                {"type":"missing","loc":["body","bots"],"msg":"Field required","input":{}}
            ])
        );
        assert!(decode(json!({}), false).is_ok());
    }
    #[test]
    fn creation_validates_members_and_nested_display_fields_before_writes() {
        let body=decode(json!({"name":"test","bots":[{},{"bot_id":1.5}], "inputPlaceholder":{"mobile":{"en":1}}}),true).err().unwrap().body_json();
        assert_eq!(
            body["errors"][0]["loc"],
            json!(["body", "bots", 0, "bot_id"])
        );
        assert_eq!(body["errors"][1]["type"], "int_from_float");
        assert_eq!(
            body["errors"][2]["loc"],
            json!(["body", "inputPlaceholder", "mobile", "en"])
        );
        let update = decode(
            json!({"name":"test","bots":[{"bot_id":"1_2.0","requireConfirmation":"yes"}]}),
            true,
        )
        .unwrap();
        assert_eq!(update.bots.unwrap().unwrap()[0].bot_id, 12);
    }
}
