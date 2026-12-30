// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persist the same routing policy pair as the Agent editor.
use super::*;

fn merge(spec: &mut Value, body: &Value) -> Result<bool, FastApiError> {
    for field in ["execution_policy", "model_policy"] {
        if let Some(value) = body.get(field) {
            spec[field] = value.clone();
        }
    }
    if spec["execution_policy"].is_null() != spec["model_policy"].is_null() {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Environment and model policies must be configured together",
        ));
    }
    if spec["execution_policy"].is_null() {
        return Ok(false);
    }
    spec["modelRef"] = Value::Null;
    spec["routing_configuration_required"] = json!(false);
    Ok(true)
}

pub(super) async fn apply(
    validator: &dyn crate::BotPolicyValidator,
    editor: &SessionUser,
    bot: &BotRow,
    shell: Option<&OwnedKindRow>,
    body: &Value,
    spec: &mut Value,
) -> Result<bool, FastApiError> {
    let fields = ["execution_policy", "model_policy", "shell_name"];
    if !fields.iter().any(|field| body.get(*field).is_some()) || !merge(spec, body)? {
        return Ok(false);
    }
    let previous = &bot.json.0.to_value()["spec"];
    if bot.user_id != i64::from(editor.id)
        && ["execution_policy", "model_policy", "shellRef"]
            .iter()
            .all(|key| spec[*key] == previous[*key])
    {
        return Ok(true);
    }
    let shell_type = if let Some(row) = shell {
        let shell_spec = &row.json.0["spec"];
        shell_spec["shellType"]
            .as_str()
            .or_else(|| shell_spec["runtime"].as_str())
    } else if spec["shellRef"]["namespace"].as_str().unwrap_or("default") == "default" {
        spec["shellRef"]["name"].as_str()
    } else {
        None
    };
    let runtime = match shell_type {
        Some("Codex" | "codex") => "codex",
        Some("ClaudeCode" | "claude_code") => "claude_code",
        Some("ACP" | "acp") => "acp",
        Some(_) if shell.is_some() => "",
        _ => return Err(bad("Shell not found")),
    };
    validator.validate(editor, spec, runtime).await?;
    Ok(true)
}

#[cfg(test)]
pub(super) struct Unused;

#[cfg(test)]
impl crate::BotPolicyValidator for Unused {
    fn validate<'a>(
        &'a self,
        _: &'a crate::auth::UserRow,
        _: &'a mut Value,
        _: &'a str,
    ) -> crate::PolicyCheck<'a> {
        panic!("unrelated edit must not validate policies")
    }
}

#[test]
fn fixed_routing_replaces_deferred_policies_and_clears_legacy_reference() {
    let mut spec = json!({"modelRef":{"name":"previous"},"routing_configuration_required":true,
        "execution_policy":{"mode":"user_select"},"model_policy":{"mode":"user_select"}});
    let body = json!({"execution_policy":{"mode":"fixed","environment_id":"7"},
        "model_policy":{"mode":"fixed","model":{"runtime":"codex","provider":"provider","model_id":"model"}}});
    assert!(merge(&mut spec, &body).unwrap());
    assert_eq!(spec["execution_policy"], body["execution_policy"]);
    assert_eq!(spec["model_policy"], body["model_policy"]);
    assert_eq!(spec["routing_configuration_required"], false);
    assert!(spec["modelRef"].is_null());
    assert!(merge(&mut spec, &json!({"model_policy":null})).is_err());
}
