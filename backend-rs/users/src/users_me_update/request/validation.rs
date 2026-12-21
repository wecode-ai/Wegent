// SPDX-License-Identifier: Apache-2.0

//! UserUpdate validates only fields that were set. Keep dynamic provider keys.
use super::{FastApiError, Value};
use serde_json::json;
use wegent_http_compat::validation::{
    Field, Issue, Rule::*, defaulted, issues, optional, required,
};

const GIT: &[Field] = &[
    optional("id", Text),
    required("git_domain", Text),
    required("git_token", Text),
    required("type", Text),
    optional("user_name", Text),
    optional("git_id", Text),
    optional("git_login", Text),
    optional("git_email", Text),
    optional("auth_type", Text),
];
const PHRASE: &[Field] = &[
    required("id", Nonempty),
    required("title", Nonempty),
    required("content", Text),
    required("mode", Literal(&["normal", "plan", "goal"])),
    optional("attachmentPaths", List(&Text)),
    optional("createdAt", Float),
];
const WORK: &[&str] = &["current_workspace", "git_worktree"];
const PREFERENCES: &[Field] = &[
    optional("employee_id", Text),
    defaulted("send_key", Literal(&["enter", "cmd_enter"])),
    defaulted("follow_up_behavior", Literal(&["queue", "guide"])),
    defaulted("search_key", Literal(&["cmd_k", "cmd_f", "disabled"])),
    defaulted("memory_enabled", Boolean),
    optional("chat_status_items", List(&Text)),
    defaulted("tool_output_guard_enabled", Boolean),
    optional(
        "mcp_provider_keys",
        Model(&[
            optional("bailian", Text),
            optional("modelscope", Text),
            optional("mcp_router", Text),
        ]),
    ),
    optional(
        "quick_access",
        Model(&[
            optional("version", Integer),
            defaulted("teams", List(&Integer)),
        ]),
    ),
    optional(
        "composer_quick_phrases",
        List(&After(&Model(PHRASE), normalize_phrase)),
    ),
    optional("default_execution_target", Text),
    optional(
        "wework_new_chat_model_selection",
        Model(&[
            required("modelName", Text),
            optional(
                "modelType",
                Literal(&["public", "user", "group", "runtime"]),
            ),
            defaulted("options", Map(&Text)),
        ]),
    ),
    defaulted("wework_project_execution_mode", Literal(WORK)),
    defaulted(
        "wework_project_work_preferences",
        Map(&Model(&[
            defaulted("executionMode", Literal(WORK)),
            optional("worktreeBranch", Text),
        ])),
    ),
    defaulted(
        "runtime_configs",
        Map(&Model(&[defaulted("use_user_config", Boolean)])),
    ),
];

const UPDATE: &[Field] = &[
    optional("user_name", Text),
    optional("email", After(&Text, email)),
    optional("git_info", List(&Model(GIT))),
    optional("preferences", Model(PREFERENCES)),
    optional("password", Text),
];

fn email(value: &mut Value) -> Result<(), Issue> {
    let normalized =
        crate::email::normalize(value.as_str().unwrap_or_default()).map_err(|reason| {
            Issue::new(
                "value_error",
                format!("value is not a valid email address: {reason}"),
            )
            .context(json!({"reason":reason}))
        })?;
    *value = Value::String(normalized);
    Ok(())
}

fn normalize_phrase(value: &mut Value) -> Result<(), Issue> {
    for key in ["id", "title", "content"] {
        if let Some(Value::String(text)) = value.get_mut(key) {
            *text = text.trim().to_string()
        }
    }
    if value["id"] == "" || value["title"] == "" {
        return Err(Issue::value("Quick phrase id and title are required"));
    }
    if let Some(Value::Array(paths)) = value.get_mut("attachmentPaths") {
        paths.retain_mut(|v| {
            let Value::String(path) = v else { return false };
            *path = path.trim().to_string();
            !path.is_empty()
        });
    }
    if value["content"] == ""
        && value["attachmentPaths"]
            .as_array()
            .is_none_or(Vec::is_empty)
    {
        return Err(Issue::value(
            "Quick phrase content or attachments are required",
        ));
    }
    Ok(())
}

pub(super) fn check(body: &mut Value, private: &[Field]) -> Result<(), FastApiError> {
    let mut errors = issues(body, UPDATE, vec![json!("body")]);
    if let Some(preferences) = body.get_mut("preferences").filter(|v| v.is_object()) {
        errors.extend(issues(
            preferences,
            private,
            vec![json!("body"), json!("preferences")],
        ));
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(FastApiError::request_validation(errors))
    }
}

#[cfg(test)]
mod tests {
    use super::super::UserUpdate;
    use super::*;
    #[test]
    fn profile_validation_aggregates_email_git_and_nested_preference_errors() {
        let error=UserUpdate::decode(&json!({"email":"bad","git_info":[{"type":"gitlab"}],"preferences":{"send_key":"space","quick_access":{"teams":["bad"]},"runtime_configs":{"t":{"use_user_config":null}}}})).unwrap_err().body_json();
        assert_eq!(error["error_code"], 422);
        let errors = &error["errors"];
        assert_eq!(
            errors[0]["ctx"]["reason"],
            "An email address must have an @-sign."
        );
        assert_eq!(
            errors[1]["loc"],
            json!(["body", "git_info", 0, "git_domain"])
        );
        assert_eq!(
            errors[2]["loc"],
            json!(["body", "git_info", 0, "git_token"])
        );
        assert_eq!(errors[3]["type"], "literal_error");
        assert_eq!(
            errors[4]["loc"],
            json!(["body", "preferences", "quick_access", "teams", 0])
        );
        assert_eq!(errors[5]["type"], "bool_type");
    }
    #[test]
    fn normalize_email_and_preferences_without_inserting_omitted_defaults() {
        let update=UserUpdate::decode(&json!({"email":"Alice <Alice@EXAMPLE.COM>","preferences":{
            "memory_enabled":"yes","quick_access":{"teams":["1_0","5.0"]},
            "composer_quick_phrases":[{"id":" option ","title":" test ","content":"  ","mode":"normal","attachmentPaths":[""," a "]}]
        }})).unwrap();
        assert_eq!(update.email.as_deref(), Some("Alice@example.com"));
        let prefs = update.preferences.unwrap();
        assert_eq!(prefs["memory_enabled"], true);
        assert_eq!(prefs["quick_access"]["teams"], json!([10, 5]));
        assert_eq!(
            prefs["composer_quick_phrases"][0],
            json!({"id":"option","title":"test","content":"","mode":"normal","attachmentPaths":["a"]})
        );
        assert!(!prefs.contains_key("send_key"));
    }
    #[test]
    fn empty_phrase_needs_nonblank_content_or_attachment() {
        let update = UserUpdate::decode(
            &json!({"preferences":{"composer_quick_phrases":[{"id":"one","title":"two","content":"   ","mode":"plan","attachmentPaths":[" "]}]}}),
        );
        assert_eq!(
            update.unwrap_err().body_json()["errors"][0]["loc"],
            json!(["body", "preferences", "composer_quick_phrases", 0])
        );
    }
}
