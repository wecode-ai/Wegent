// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Source-compatible models for `app.schemas.quick_launch`.
//!
//! [`FunctionConfig`] mirrors `QuickLaunchFunctionConfig` exactly as pydantic
//! renders it: defaults are materialized, unknown keys are dropped, and a
//! non-empty `quick_phrases` list is migrated into `input_presets` whenever
//! `input_presets` is absent or empty. Validation follows the source model, so
//! a stored value that pydantic would reject yields `None`; callers decide
//! whether that becomes the admin route's `500` or the user route's skipped
//! item.

use serde::Serialize;
use serde_json::{Map, Value};
use wegent_python_compat::json_compat::{python_strip, python_truthy};

/// `MAX_QUICK_PHRASES`: `quick_phrases` migration keeps the first items.
pub const MAX_QUICK_PHRASES: usize = 6;
/// `MAX_INPUT_PRESETS`.
pub const MAX_INPUT_PRESETS: usize = 6;
/// `MAX_INPUT_PRESET_PROMPT_LENGTH`.
pub const MAX_INPUT_PRESET_PROMPT_LENGTH: usize = 2000;
/// `MAX_INPUT_PRESET_ATTACHMENTS`.
pub const MAX_INPUT_PRESET_ATTACHMENTS: usize = 10;

/// `QuickLaunchInputOptions`, serialized in pydantic field order.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PresetOptions {
    pub enable_deep_thinking: Option<bool>,
    pub enable_clarification: Option<bool>,
    pub force_override: Option<bool>,
    pub selected_skill_names: Vec<String>,
}

/// `QuickLaunchInputPreset`, serialized in pydantic field order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InputPreset {
    pub id: String,
    pub title: String,
    pub prompt: Option<String>,
    pub options: PresetOptions,
    pub source_attachment_ids: Vec<i64>,
}

/// `QuickLaunchFunctionConfig`, serialized in pydantic field order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FunctionConfig {
    pub input_presets: Vec<InputPreset>,
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub cover: Option<String>,
    pub team_id: i64,
    pub enabled: bool,
    pub order: i64,
}

/// `QuickLaunchFunctionConfig(**item)`: `None` is a pydantic validation error.
pub fn function_config_from_value(value: &Value) -> Option<FunctionConfig> {
    let object = value.as_object()?;
    // `id`/`title` declare `min_length=1` with no trim validator, so only the
    // raw string length is checked.
    let id = object.get("id")?.as_str()?.to_owned();
    let title = object.get("title")?.as_str()?.to_owned();
    if id.is_empty() || title.is_empty() {
        return None;
    }
    let team_id = coerce_int(object.get("team_id")?)?;
    let description = optional_string(object.get("description"))?;
    let icon = optional_string(object.get("icon"))?;
    let cover = optional_string(object.get("cover"))?;
    let enabled = match object.get("enabled") {
        None => true,
        Some(value) => coerce_bool(value)?,
    };
    let order = match object.get("order") {
        None => 0,
        Some(value) => coerce_int(value)?,
    };
    Some(FunctionConfig {
        input_presets: input_presets(object)?,
        id,
        title,
        description,
        icon,
        cover,
        team_id,
        enabled,
        order,
    })
}

/// `input_presets_from_phrases`: the migration constructor for `quick_phrases`
/// and, for favorite agents, the preset list derived from team phrases.
pub fn presets_from_phrases(phrases: &[String]) -> Vec<InputPreset> {
    phrases
        .iter()
        .enumerate()
        .map(|(index, phrase)| InputPreset {
            id: format!("preset_{}", index + 1),
            title: phrase.clone(),
            prompt: Some(phrase.clone()),
            options: PresetOptions::default(),
            source_attachment_ids: Vec::new(),
        })
        .collect()
}

/// `InputPresetMixin`: the model validator migrates `quick_phrases` only when
/// the raw `input_presets` value is falsy, then the field validator turns an
/// absent/null list into `[]` and rejects a non-list or an oversized list.
fn input_presets(object: &Map<String, Value>) -> Option<Vec<InputPreset>> {
    let presets = object.get("input_presets");
    if presets.is_some_and(python_truthy) {
        return preset_list(presets?);
    }
    let phrases = object.get("quick_phrases");
    if phrases.is_some_and(python_truthy) {
        return migrated_presets(phrases?);
    }
    match presets {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(value) => preset_list(value),
    }
}

/// `validate_input_presets` followed by each `QuickLaunchInputPreset`.
fn preset_list(value: &Value) -> Option<Vec<InputPreset>> {
    let items = value.as_array()?;
    if items.len() > MAX_INPUT_PRESETS {
        return None;
    }
    items.iter().map(input_preset_from_value).collect()
}

/// `input_presets_from_phrases(quick_phrases)`: normalize the phrases, then
/// construct each preset, which applies the prompt length validator.
fn migrated_presets(value: &Value) -> Option<Vec<InputPreset>> {
    let phrases = normalize_quick_phrases(value)?;
    phrases
        .iter()
        .enumerate()
        .map(|(index, phrase)| {
            if phrase.chars().count() > MAX_INPUT_PRESET_PROMPT_LENGTH {
                return None;
            }
            Some(InputPreset {
                id: format!("preset_{}", index + 1),
                title: phrase.clone(),
                prompt: Some(phrase.clone()),
                options: PresetOptions::default(),
                source_attachment_ids: Vec::new(),
            })
        })
        .collect()
}

/// `normalize_quick_phrases`: trim every string, drop empty entries, and keep
/// the first [`MAX_QUICK_PHRASES`] items. A non-string entry is an error.
fn normalize_quick_phrases(value: &Value) -> Option<Vec<String>> {
    let mut phrases = Vec::new();
    for item in value.as_array()? {
        let phrase = python_strip(item.as_str()?);
        if !phrase.is_empty() {
            phrases.push(phrase);
            if phrases.len() >= MAX_QUICK_PHRASES {
                break;
            }
        }
    }
    Some(phrases)
}

/// `QuickLaunchInputPreset(**item)`.
fn input_preset_from_value(value: &Value) -> Option<InputPreset> {
    let object = value.as_object()?;
    let id = required_trimmed(object.get("id")?)?;
    let title = required_trimmed(object.get("title")?)?;
    if id.is_empty() || title.is_empty() {
        return None;
    }
    let prompt = optional_prompt(object.get("prompt"))?;
    let options = match object.get("options") {
        None => PresetOptions::default(),
        // `options` is not optional in the source model, so an explicit null
        // fails validation.
        Some(Value::Null) => return None,
        Some(value) => preset_options(value)?,
    };
    let source_attachment_ids = attachment_ids(object.get("source_attachment_ids"))?;
    Some(InputPreset {
        id,
        title,
        prompt,
        options,
        source_attachment_ids,
    })
}

/// `trim_required_text` followed by `min_length=1`.
fn required_trimmed(value: &Value) -> Option<String> {
    let text = python_strip(value.as_str()?);
    (!text.is_empty()).then_some(text)
}

/// `normalize_prompt`: trim, bound the length, and turn an empty result into
/// `None`.
fn optional_prompt(value: Option<&Value>) -> Option<Option<String>> {
    match value {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(text)) => {
            let prompt = python_strip(text);
            if prompt.chars().count() > MAX_INPUT_PRESET_PROMPT_LENGTH {
                return None;
            }
            Some((!prompt.is_empty()).then_some(prompt))
        }
        Some(_) => None,
    }
}

/// `QuickLaunchInputOptions`.
fn preset_options(value: &Value) -> Option<PresetOptions> {
    let object = value.as_object()?;
    Some(PresetOptions {
        enable_deep_thinking: optional_bool(object.get("enable_deep_thinking"))?,
        enable_clarification: optional_bool(object.get("enable_clarification"))?,
        force_override: optional_bool(object.get("force_override"))?,
        selected_skill_names: skill_names(object.get("selected_skill_names"))?,
    })
}

fn optional_bool(value: Option<&Value>) -> Option<Option<bool>> {
    match value {
        None | Some(Value::Null) => Some(None),
        Some(value) => Some(Some(coerce_bool(value)?)),
    }
}

/// `selected_skill_names`: strings are trimmed, empty values dropped, and
/// duplicates removed in first-seen order.
fn skill_names(value: Option<&Value>) -> Option<Vec<String>> {
    let Some(value) = value else {
        return Some(Vec::new());
    };
    let Value::Array(items) = value else {
        if value.is_null() {
            return Some(Vec::new());
        }
        return None;
    };
    let mut names = Vec::new();
    for item in items {
        let name = python_strip(item.as_str()?);
        if !name.is_empty() && !names.iter().any(|seen| seen == &name) {
            names.push(name);
        }
    }
    Some(names)
}

/// `source_attachment_ids`: positive JSON integers only (bools rejected),
/// deduplicated in first-seen order, at most
/// [`MAX_INPUT_PRESET_ATTACHMENTS`] unique values.
fn attachment_ids(value: Option<&Value>) -> Option<Vec<i64>> {
    let Some(value) = value else {
        return Some(Vec::new());
    };
    let Value::Array(items) = value else {
        if value.is_null() {
            return Some(Vec::new());
        }
        return None;
    };
    let mut ids = Vec::new();
    for item in items {
        let id = item.as_i64()?;
        if id <= 0 {
            return None;
        }
        if !ids.contains(&id) {
            ids.push(id);
        }
        if ids.len() > MAX_INPUT_PRESET_ATTACHMENTS {
            return None;
        }
    }
    Some(ids)
}

/// `str | None` field: `null` stays `None`, a string is kept verbatim, and any
/// other JSON type fails validation.
fn optional_string(value: Option<&Value>) -> Option<Option<String>> {
    match value {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        Some(_) => None,
    }
}

/// Pydantic's lax `int` conversion for the unvalidated fields.
fn coerce_int(value: &Value) -> Option<i64> {
    match value {
        Value::Bool(value) => Some(i64::from(*value)),
        Value::Number(number) => number.as_i64().or_else(|| {
            let value = number.as_f64()?;
            (value.is_finite()
                && value.fract() == 0.0
                && value >= i64::MIN as f64
                && value <= i64::MAX as f64)
                .then_some(value as i64)
        }),
        Value::String(text) => python_strip(text).parse().ok(),
        _ => None,
    }
}

/// Pydantic's lax `bool` conversion for the unvalidated fields.
fn coerce_bool(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(value) => Some(*value),
        Value::Number(number) => match number.as_f64()? {
            0.0 => Some(false),
            1.0 => Some(true),
            _ => None,
        },
        Value::String(text) => match text.to_ascii_lowercase().as_str() {
            "0" | "false" | "f" | "n" | "no" | "off" => Some(false),
            "1" | "true" | "t" | "y" | "yes" | "on" => Some(true),
            _ => None,
        },
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(value: Value) -> FunctionConfig {
        function_config_from_value(&value).expect("valid function config")
    }

    #[test]
    fn defaults_and_unknown_keys_follow_the_source_model() {
        let config = config(json!({
            "id": "site-builder",
            "title": "Site builder",
            "team_id": 7,
            "description": null,
            "unknown": {"nested": true},
        }));
        assert_eq!(config.id, "site-builder");
        assert_eq!(config.title, "Site builder");
        assert_eq!(config.team_id, 7);
        assert_eq!(config.description, None);
        assert_eq!(config.icon, None);
        assert_eq!(config.cover, None);
        assert!(config.enabled);
        assert_eq!(config.order, 0);
        assert!(config.input_presets.is_empty());
    }

    #[test]
    fn required_fields_reject_missing_null_or_non_string_values() {
        assert!(function_config_from_value(&json!([])).is_none());
        assert!(function_config_from_value(&json!({"title": "t", "team_id": 1})).is_none());
        assert!(
            function_config_from_value(&json!({"id": "", "title": "t", "team_id": 1})).is_none()
        );
        assert!(
            function_config_from_value(&json!({"id": null, "title": "t", "team_id": 1})).is_none()
        );
        assert!(
            function_config_from_value(&json!({"id": 5, "title": "t", "team_id": 1})).is_none()
        );
        assert!(function_config_from_value(&json!({"id": "f", "title": "t"})).is_none());
        assert!(
            function_config_from_value(&json!({"id": "f", "title": "t", "team_id": null}))
                .is_none()
        );
        // `min_length=1` counts the raw string, so whitespace is accepted.
        assert_eq!(
            config(json!({"id": " ", "title": " ", "team_id": 1})).id,
            " "
        );
    }

    #[test]
    fn scalar_fields_keep_pydantic_defaults_and_null_semantics() {
        assert!(!config(json!({"id": "f", "title": "t", "team_id": 1, "enabled": false})).enabled);
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "enabled": null
            }))
            .is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "order": null
            }))
            .is_none()
        );
        assert_eq!(
            config(json!({"id": "f", "title": "t", "team_id": 1, "order": 3})).order,
            3
        );
        // Lax pydantic coercion accepts booleans, integral floats, and
        // numeric strings for the integer fields.
        assert_eq!(
            config(json!({"id": "f", "title": "t", "team_id": "7"})).team_id,
            7
        );
        assert_eq!(
            config(json!({"id": "f", "title": "t", "team_id": 1.0})).team_id,
            1
        );
        assert!(
            function_config_from_value(&json!({"id": "f", "title": "t", "team_id": 1.5})).is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "description": 5
            }))
            .is_none()
        );
    }

    #[test]
    fn quick_phrases_migrate_when_input_presets_is_absent_or_falsy() {
        // A `null` entry is rejected by the migration regardless of how
        // `input_presets` is written.
        for presets in [Value::Null, json!([])] {
            let raw = json!({
                "id": "f", "title": "t", "team_id": 1, "input_presets": presets,
                "quick_phrases": [" a ", "", "b", null],
            });
            assert!(function_config_from_value(&raw).is_none());
        }
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "quick_phrases": ["a", null],
            }))
            .is_none()
        );

        let migrated = config(json!({
            "id": "f", "title": "t", "team_id": 1, "input_presets": [],
            "quick_phrases": [" a ", "", "b"],
        }));
        assert_eq!(migrated.input_presets.len(), 2);
        assert_eq!(migrated.input_presets[0].id, "preset_1");
        assert_eq!(migrated.input_presets[0].title, "a");
        assert_eq!(migrated.input_presets[0].prompt.as_deref(), Some("a"));
        assert_eq!(migrated.input_presets[1].id, "preset_2");

        // An absent `input_presets` key migrates as well.
        let absent = config(json!({
            "id": "f", "title": "t", "team_id": 1, "quick_phrases": ["a"],
        }));
        assert_eq!(absent.input_presets.len(), 1);

        // Migration keeps the first six non-empty phrases.
        let phrases: Vec<&str> = vec!["a", "b", "c", "d", "e", "f", "g"];
        let truncated = config(json!({
            "id": "f", "title": "t", "team_id": 1, "quick_phrases": phrases,
        }));
        assert_eq!(truncated.input_presets.len(), MAX_QUICK_PHRASES);
        assert_eq!(truncated.input_presets[5].title, "f");
    }

    #[test]
    fn invalid_quick_phrases_are_rejected() {
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "quick_phrases": "not a list"
            }))
            .is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "quick_phrases": ["a", 7]
            }))
            .is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "quick_phrases": ["x".repeat(2001)]
            }))
            .is_none()
        );
        // A non-empty `input_presets` short-circuits the migration, so
        // `quick_phrases` is an ignored extra field.
        let config = config(json!({
            "id": "f", "title": "t", "team_id": 1, "quick_phrases": "ignored",
            "input_presets": [{"id": "p", "title": "T"}],
        }));
        assert_eq!(config.input_presets.len(), 1);
    }

    #[test]
    fn input_presets_validate_and_normalize_like_the_source() {
        let config = config(json!({
            "id": "f", "title": "t", "team_id": 1,
            "input_presets": [{
                "id": " p ",
                "title": " Title ",
                "prompt": "  hello  ",
                "unknown": 1,
                "options": {
                    "enable_deep_thinking": true,
                    "selected_skill_names": [" a ", "a", "", "b"],
                    "unknown": 1,
                },
                "source_attachment_ids": [3, 1, 3],
            }],
        }));
        let preset = &config.input_presets[0];
        assert_eq!(preset.id, "p");
        assert_eq!(preset.title, "Title");
        assert_eq!(preset.prompt.as_deref(), Some("hello"));
        assert_eq!(preset.options.enable_deep_thinking, Some(true));
        assert_eq!(preset.options.enable_clarification, None);
        assert_eq!(preset.options.selected_skill_names, ["a", "b"]);
        assert_eq!(preset.source_attachment_ids, [3, 1]);

        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1,
                "input_presets": [{"id": "", "title": "T"}],
            }))
            .is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1,
                "input_presets": [{"id": "p", "title": "T", "options": null}],
            }))
            .is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1,
                "input_presets": [{"id": "p", "title": "T", "prompt": "x".repeat(2001)}],
            }))
            .is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1,
                "input_presets": [{"id": "p", "title": "T", "source_attachment_ids": [true]}],
            }))
            .is_none()
        );
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1,
                "input_presets": [{"id": "p", "title": "T", "source_attachment_ids": [0]}],
            }))
            .is_none()
        );

        // Seven presets exceed `MAX_INPUT_PRESETS`.
        let presets: Vec<Value> = (0..7)
            .map(|index| json!({"id": format!("p{index}"), "title": "T"}))
            .collect();
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1, "input_presets": presets,
            }))
            .is_none()
        );
    }

    #[test]
    fn attachment_ids_bound_the_unique_values() {
        let ids: Vec<i64> = (1..=MAX_INPUT_PRESET_ATTACHMENTS as i64 + 1).collect();
        assert!(
            function_config_from_value(&json!({
                "id": "f", "title": "t", "team_id": 1,
                "input_presets": [{"id": "p", "title": "T", "source_attachment_ids": ids}],
            }))
            .is_none()
        );
        let ids: Vec<i64> = (1..=MAX_INPUT_PRESET_ATTACHMENTS as i64).collect();
        assert_eq!(
            config(json!({
                "id": "f", "title": "t", "team_id": 1,
                "input_presets": [{"id": "p", "title": "T", "source_attachment_ids": ids}],
            }))
            .input_presets[0]
                .source_attachment_ids
                .len(),
            MAX_INPUT_PRESET_ATTACHMENTS
        );
    }

    #[test]
    fn serialization_matches_the_pydantic_field_order() {
        let config = config(json!({
            "id": "f", "title": "T", "team_id": 1, "quick_phrases": ["a"],
        }));
        assert_eq!(
            serde_json::to_string(&config).expect("serializes"),
            "{\"input_presets\":[{\"id\":\"preset_1\",\"title\":\"a\",\"prompt\":\"a\",\
             \"options\":{\"enable_deep_thinking\":null,\"enable_clarification\":null,\
             \"force_override\":null,\"selected_skill_names\":[]},\
             \"source_attachment_ids\":[]}],\"id\":\"f\",\"title\":\"T\",\
             \"description\":null,\"icon\":null,\"cover\":null,\"team_id\":1,\
             \"enabled\":true,\"order\":0}"
        );
    }

    #[test]
    fn generated_presets_follow_the_phrase_order() {
        let presets = presets_from_phrases(&["a".to_owned(), "b".to_owned()]);
        assert_eq!(presets.len(), 2);
        assert_eq!(presets[1].id, "preset_2");
        assert_eq!(presets[1].title, "b");
        assert_eq!(presets[1].prompt.as_deref(), Some("b"));
    }
}
