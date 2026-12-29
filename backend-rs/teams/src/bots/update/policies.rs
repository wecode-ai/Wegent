// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persist the same routing policy pair as the Agent editor.
use super::*;

// Optional fields in persisted policies may be null while clients omit them.
fn same_policy(old: &Value, new: &Value) -> bool {
    if old == new {
        return true;
    }
    let (Some(left), Some(right)) = (old.as_object(), new.as_object()) else {
        return false;
    };
    left.iter()
        .all(|(key, value)| same_policy(value, &new[key]))
        && right
            .iter()
            .all(|(key, value)| value.is_null() || left.contains_key(key))
}

fn merge(spec: &mut Value, body: &Value) -> Result<bool, FastApiError> {
    let mut changed = false;
    for field in ["execution_policy", "model_policy"] {
        if let Some(value) = body.get(field)
            && !same_policy(&spec[field], value)
        {
            spec[field] = value.clone();
            changed = true;
        }
    }
    if spec["execution_policy"].is_null() != spec["model_policy"].is_null() {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Environment and model policies must be configured together",
        ));
    }
    Ok(changed || (body["rebind_model"] == true && !body["model_policy"].is_null()))
}

fn runtime<'a>(
    shell: Option<&'a OwnedKindRow>,
    spec: &'a Value,
) -> Result<&'static str, FastApiError> {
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
    Ok(runtime)
}

// A legacy editor echoes agent_config even for unrelated edits. Never let an
// echo overwrite a saved route, or invent a dedicated Model from an empty form.
fn legacy_selection<'a>(
    body: &'a Value,
    spec: &Value,
    current: Option<&KindRow>,
) -> Result<Option<Selection<'a>>, FastApiError> {
    let config = &body["agent_config"];
    if config.is_null()
        || config
            .as_object()
            .is_some_and(|fields| !fields.contains_key("bind_model"))
        || body.get("model_policy").is_some()
    {
        return Ok(None);
    }
    let name = config["bind_model"].as_str().ok_or_else(reselect)?;
    let ns = config["bind_model_namespace"].as_str().unwrap_or("default");
    let kind = config["bind_model_type"].as_str();
    let cloud = &spec["model_policy"]["model"]["cloud_model"];
    let legacy = &spec["modelRef"];
    let id = body["model_id"].as_i64();
    let same_legacy =
        legacy["name"] == name && legacy["namespace"].as_str().unwrap_or("default") == ns;
    if (same_legacy
        && ((kind.is_none() && id.is_none())
            || current.is_some_and(|row| {
                kind.is_none_or(|k| k == model_kind(row)) && id.is_none_or(|i| i == row.kinds_id)
            })))
        || (legacy.is_null()
            && id.is_none()
            && cloud["name"] == name
            && cloud["namespace"] == ns
            && kind.is_none_or(|k| cloud["type"] == k))
    {
        return Ok(None);
    }
    if !matches!(kind, Some("public" | "user" | "group"))
        || config.as_object().is_none_or(|v| {
            v.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "bind_model" | "bind_model_type" | "bind_model_namespace"
                )
            })
        })
    {
        return Err(reselect());
    }
    Ok(Some(Selection { name, ns, kind, id }))
}

fn reselect() -> FastApiError {
    bad("Select a model from the execution settings to change this Bot's binding")
}

fn model_kind(row: &KindRow) -> &'static str {
    if row.kinds_user_id == 0 {
        "public"
    } else if row.kinds_namespace == "default" {
        "user"
    } else {
        "group"
    }
}

fn cloud_policy(
    selection: &Selection<'_>,
    row: &KindRow,
    runtime: &str,
) -> Result<Value, FastApiError> {
    let doc = row.kinds_json.0.to_value();
    let spec = &doc["spec"];
    let env = &spec["modelConfig"]["env"];
    let provider = env["model"]
        .as_str()
        .filter(|v| !v.is_empty())
        .or_else(|| spec["protocol"].as_str())
        .ok_or_else(reselect)?;
    let id = env["model_id"]
        .as_str()
        .filter(|v| !v.is_empty())
        .unwrap_or(&row.kinds_name);
    let kind = model_kind(row);
    if selection.kind != Some(kind)
        || selection.id.is_some_and(|id| id != row.kinds_id)
        || row.kinds_namespace != selection.ns
        || row.kinds_name != selection.name
        || spec["isVisible"] == false
    {
        return Err(reselect());
    }
    Ok(
        json!({"mode":"fixed","model":{"source":"cloud","runtime":runtime,"provider":provider,"model_id":id,
        "cloud_model":{"name":row.kinds_name,"namespace":row.kinds_namespace,"type":kind,"resource_user_id":row.kinds_user_id}}}),
    )
}

pub(super) struct Components<'a> {
    pub shell: Option<&'a OwnedKindRow>,
    pub shell_changed: bool,
    pub model: Option<&'a KindRow>,
}

pub(super) async fn apply(
    state: &TeamsState,
    editor: &SessionUser,
    bot: &BotRow,
    current: Components<'_>,
    body: &Value,
    spec: &mut Value,
) -> Result<bool, FastApiError> {
    let changed = merge(spec, body)?;
    if spec["execution_policy"].is_null() {
        return Ok(false);
    }
    let selection = legacy_selection(body, spec, current.model)?;
    if !changed && !current.shell_changed && selection.is_none() {
        return Ok(true);
    }
    let runtime = runtime(current.shell, spec)?;
    if let Some(choice) = selection {
        let row = choice
            .resolve(state, bot, editor.id.into(), &Value::Null)
            .await?;
        spec["model_policy"] = cloud_policy(&choice, &row, runtime)?;
    }
    state.bot_policies.validate(editor, spec, runtime).await?;
    commit_routing(spec);
    Ok(true)
}

fn commit_routing(spec: &mut Value) {
    spec["modelRef"] = Value::Null;
    spec["routing_configuration_required"] = json!(false);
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
    assert_eq!(spec["modelRef"]["name"], "previous");
    commit_routing(&mut spec);
    assert_eq!(spec["routing_configuration_required"], false);
    assert!(spec["modelRef"].is_null());
    assert!(merge(&mut spec, &json!({"model_policy":null})).is_err());
}

#[test]
fn unchanged_web_and_runner_saves_preserve_both_historical_bindings() {
    let mut spec = json!({"modelRef":{"name":"shown"},"execution_policy":{"mode":"user_select","environment_id":null},
        "model_policy":{"mode":"fixed","model":{"runtime":"codex","source":"cloud","cloud_model":{"name":"saved","namespace":"default","type":"public"}}}});
    let original = spec.clone();
    let explicit = json!({"rebind_model":true, "model_policy":spec["model_policy"]});
    assert!(merge(&mut spec, &explicit).unwrap());
    let public =
        json!({"model_id": 42, "agent_config":{"bind_model":"shown","bind_model_type":"public"}});
    let mut current = KindRow {
        kinds_id: 41,
        kinds_user_id: 7,
        kinds_name: "shown".to_owned(),
        kinds_namespace: "default".to_owned(),
        kinds_json: brz_mysql::Json(json!({}).into()),
    };
    assert!(
        legacy_selection(&public, &spec, Some(&current))
            .unwrap()
            .is_some()
    );
    current.kinds_user_id = 0;
    assert!(
        legacy_selection(&public, &spec, Some(&current))
            .unwrap()
            .is_some()
    );
    current.kinds_id = 42;
    assert!(
        legacy_selection(&public, &spec, Some(&current))
            .unwrap()
            .is_none()
    );
    for body in [
        json!({"shell_name":"Codex","agent_config":{"bind_model":"shown"}}),
        json!({"agent_config":{}}),
        json!({"agent_config":{"protocol":"openai","env":{"model_id":"custom"}}}),
        json!({"execution_policy":{"mode":"user_select"},"model_policy":spec["model_policy"]}),
    ] {
        assert!(!merge(&mut spec, &body).unwrap());
        assert!(legacy_selection(&body, &spec, None).unwrap().is_none());
        assert_eq!(spec, original);
    }
    assert!(
        legacy_selection(
            &json!({"agent_config":{"bind_model":"ambiguous"}}),
            &spec,
            None
        )
        .is_err()
    );
}
