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

fn validate_model_ref(value: &mut Value) -> Result<(), Issue> {
    let reference = value
        .as_object_mut()
        .ok_or_else(|| Issue::value("modelRef must be an object"))?;
    if let Some(extra) = reference
        .keys()
        .find(|key| !matches!(key.as_str(), "name" | "namespace"))
    {
        return Err(Issue::value(format!(
            "modelRef extra fields not permitted: {extra}"
        )));
    }
    let name = reference
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.chars().count() <= 256)
        .ok_or_else(|| Issue::value("modelRef.name must not be blank"))?
        .to_string();
    reference.insert("name".into(), Value::String(name));
    match reference.get("namespace") {
        None => {
            reference.insert("namespace".into(), Value::String("default".into()));
        }
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 256 {
                return Err(Issue::value("modelRef.namespace must not be blank"));
            }
            if trimmed != text {
                reference.insert("namespace".into(), Value::String(trimmed.to_string()));
            }
        }
        Some(_) => {
            return Err(Issue::value("modelRef.namespace must be a string"));
        }
    }
    Ok(())
}

fn knowledge_rerank(value: &mut Value) -> Result<(), Issue> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| Issue::value("knowledge_rerank must be an object"))?;
    if let Some(extra) = object
        .keys()
        .find(|key| !matches!(key.as_str(), "mode" | "modelRef"))
    {
        return Err(Issue::value(format!(
            "knowledge_rerank extra fields not permitted: {extra}"
        )));
    }
    let mode = match object.get("mode") {
        None => {
            object.insert("mode".into(), Value::String("inherit".into()));
            "inherit"
        }
        Some(value) => value
            .as_str()
            .ok_or_else(|| Issue::value("mode must be a string"))?,
    };
    if !matches!(mode, "inherit" | "disabled" | "override") {
        return Err(Issue::value("mode must be inherit, disabled or override"));
    }
    if mode == "override" {
        let reference = object
            .get_mut("modelRef")
            .ok_or_else(|| Issue::value("Override mode requires modelRef"))?;
        if reference.is_null() {
            return Err(Issue::value("Override mode requires modelRef"));
        }
        validate_model_ref(reference)?;
    } else {
        if let Some(reference) = object.get_mut("modelRef")
            && !reference.is_null()
        {
            validate_model_ref(reference)?;
        }
        object.remove("modelRef");
    }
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
        optional("knowledge_rerank", Check(knowledge_rerank)),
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
    #[test]
    fn knowledge_rerank_matches_python_validation_and_normalization() {
        let trimmed = decode(
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"mode":"override","modelRef":{"name":" rerank-a ","namespace":" default "}}}),
            true,
        )
        .unwrap();
        let policy = trimmed.knowledge_rerank.unwrap().unwrap();
        assert_eq!(policy.mode, "override");
        let reference = policy.model_ref.unwrap();
        assert_eq!(reference.name, "rerank-a");
        assert_eq!(reference.namespace, "default");

        let default_mode = decode(
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"modelRef":{"name":"x"}}}),
            true,
        )
        .unwrap();
        let policy = default_mode.knowledge_rerank.unwrap().unwrap();
        assert_eq!(policy.mode, "inherit");
        assert!(policy.model_ref.is_none());

        for invalid in [
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"mode":"override"}}),
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"mode":"override","modelRef":{"name":" "}}}),
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"mode":"override","modelRef":{"name":"x","namespace":" "}}}),
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"mode":"override","modelRef":{"name":"x","extra":1}}}),
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"mode":"broken"}}),
            json!({"name":"test","bots":[{"bot_id":1}],"knowledge_rerank":{"mode":"inherit","extra":1}}),
        ] {
            assert!(decode(invalid, true).is_err());
        }
    }
}
