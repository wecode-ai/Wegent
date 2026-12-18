//! Portable, non-secret execution requirements used by the local queue.
use super::TaskRuntimeError;
use serde::Deserialize;
use serde_json::{json, Value};

pub fn bot_instructions(base: &str, bot: &Value) -> String {
    [
        Some(base),
        bot["system_prompt"].as_str(),
        bot["prompt"].as_str(),
    ]
    .into_iter()
    .flatten()
    .filter(|text| !text.trim().is_empty())
    .collect::<Vec<_>>()
    .join("\n\n")
}

pub fn lead_instructions(base: &str, mode: Option<&str>, bots: &Value) -> String {
    if mode == Some("pipeline") {
        // The stage compiler adds only the currently executing member's instructions.
        base.to_owned()
    } else {
        bot_instructions(base, &bots[0])
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum ExecutionPolicy {
    ProjectPool,
    Fixed { environment_id: String },
    UserSelect,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum ModelPolicy {
    Fixed { model: ModelIdentity },
    UserSelect,
}

#[derive(Debug, Deserialize, serde::Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct ModelIdentity {
    runtime: String,
    provider: String,
    model_id: String,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    cloud_model: Option<CloudModelReference>,
}

#[derive(Debug, Deserialize, serde::Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct CloudModelReference {
    name: String,
    #[serde(rename = "type")]
    model_type: String,
    namespace: String,
    resource_user_id: u64,
}

impl CloudModelReference {
    fn is_valid(&self) -> bool {
        !self.name.trim().is_empty()
            && !self.namespace.trim().is_empty()
            && matches!(self.model_type.as_str(), "public" | "user" | "group")
    }
}

/// Validate and normalize the identity of a cloud model without retaining execution options.
pub fn cloud_model_reference(value: &Value) -> Option<Value> {
    let reference = CloudModelReference::deserialize(value).ok()?;
    reference.is_valid().then(|| json!(reference))
}

impl super::LocalTaskStore {
    /// Only an explicit model selection on this Issue's latest execution may seed a new thread.
    pub fn comment_model(
        &self,
        task: &super::LoopItem,
        agent_id: &str,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        use rusqlite::{params, OptionalExtension};
        let (Some(id), Some(project), Some(device)) = (
            task.execution_id,
            task.cloud_project_id.as_deref(),
            task.metadata
                .pointer("/runner_binding/environment_id")
                .and_then(Value::as_str),
        ) else {
            return Ok(None);
        };
        if task.assignee_agent_id.as_deref() != Some(agent_id) || device.is_empty() {
            return Ok(None);
        }
        let model = self.connection()?.query_row(
            "SELECT json_extract(execution_payload, '$.runnerRouting.model')
             FROM loop_item_executions WHERE id=?1 AND cloud_project_id=?2 AND loop_item_id=?3
             AND agent_id=?4 AND runtime_device_id=?5 AND status IN ('running','completed')
             AND json_extract(execution_payload,'$.runnerRouting.model_source')='execution_selection'",
            params![id, project, task.id, agent_id, device],
            |row| row.get::<_, Option<String>>(0),
        ).optional()?.flatten();
        // Never return account settings or the execution payload to the renderer.
        Ok(model
            .and_then(|raw| serde_json::from_str::<ModelIdentity>(&raw).ok())
            .map(|identity| json!(identity)))
    }
}

fn invalid(message: &str) -> TaskRuntimeError {
    TaskRuntimeError::Invalid(message.to_owned())
}

/// Validate portable policy shape before resolving it against a specific runner catalog.
pub fn validate_policies(
    environment: Option<&Value>,
    model: Option<&Value>,
) -> Result<(), TaskRuntimeError> {
    let environment = environment.filter(|value| !value.is_null());
    let model = model.filter(|value| !value.is_null());
    if environment.is_none() && model.is_none() {
        return Ok(());
    }
    let environment: ExecutionPolicy =
        serde_json::from_value(environment.cloned().unwrap_or(Value::Null))
            .map_err(|_| invalid("RUNNER_CONFIGURATION_REQUIRED: select an environment policy"))?;
    let model: ModelPolicy = serde_json::from_value(model.cloned().unwrap_or(Value::Null))
        .map_err(|_| invalid("RUNNER_CONFIGURATION_REQUIRED: select a model policy"))?;
    let fixed_environment = matches!(&environment, ExecutionPolicy::Fixed { .. });
    if matches!(&environment, ExecutionPolicy::Fixed { environment_id } if environment_id.trim().is_empty())
    {
        return Err(invalid("RUNNER_ENVIRONMENT_REQUIRED: choose a runner"));
    }
    if let ModelPolicy::Fixed { model } = model {
        if (model.source.as_deref() == Some("native") || model.runtime == "acp")
            && !fixed_environment
        {
            return Err(invalid(
                "RUNNER_MODEL_UNAVAILABLE: local models require a fixed environment",
            ));
        }
        if !["codex", "claude_code", "acp"].contains(&model.runtime.as_str())
            || model.provider.trim().is_empty()
            || model.model_id.trim().is_empty()
        {
            return Err(invalid(
                "RUNNER_MODEL_REQUIRED: choose a stable model identity",
            ));
        }
        match (model.source.as_deref(), model.cloud_model.as_ref()) {
            (Some("cloud"), Some(reference)) if model.runtime != "acp" && reference.is_valid() => {}
            (None | Some("native"), None) => {}
            _ => return Err(invalid("RUNNER_MODEL_REQUIRED: invalid model source")),
        }
    }
    Ok(())
}

pub(crate) fn validate_claim(
    payload: &Value,
    catalog: Option<&Value>,
    device: &str,
) -> Result<(), TaskRuntimeError> {
    let Some(routing) = payload.get("runnerRouting") else {
        return Ok(());
    };
    if routing.get("environment_id").and_then(Value::as_str) != Some(device) {
        return Err(invalid(
            "ISSUE_RUNNER_CONFLICT: execution belongs to a different runner",
        ));
    }
    let model = routing
        .get("model")
        .ok_or_else(|| invalid("RUNNER_MODEL_REQUIRED"))?;
    if let Some(runtime) = payload
        .get("runtime")
        .or_else(|| payload.pointer("/runnerPolicy/runtime"))
        .and_then(Value::as_str)
    {
        if model["runtime"] != runtime {
            return Err(invalid(
                "RUNNER_RUNTIME_MISMATCH: the model does not support the agent runtime",
            ));
        }
    }
    let available = if model["source"] == "cloud" {
        if model["runtime"] == "acp" {
            return Err(invalid(
                "RUNNER_MODEL_UNAVAILABLE: ACP instances resolve models on the execution device",
            ));
        }
        catalog.is_some_and(|catalog| {
            catalog["runtimes"]
                .as_array()
                .is_some_and(|runtimes| runtimes.contains(&model["runtime"]))
                || catalog["models"].as_array().is_some_and(|models| {
                    models
                        .iter()
                        .any(|item| item["runtime"] == model["runtime"])
                })
        })
    } else {
        catalog
            .and_then(|c| c.get("models"))
            .and_then(Value::as_array)
            .is_some_and(|models| {
                models.iter().any(|candidate| {
                    ["runtime", "provider", "model_id"]
                        .iter()
                        .all(|key| candidate.get(key) == model.get(key))
                })
            })
    };
    if !available {
        return Err(invalid(
            "RUNNER_MODEL_UNAVAILABLE: runner no longer supports the selected model",
        ));
    }
    Ok(())
}

pub(crate) fn validate_model_runtime(
    policy: Option<&Value>,
    runtime: &str,
) -> Result<(), TaskRuntimeError> {
    if let Some(policy) = policy {
        if policy["mode"] == "fixed" && policy["model"]["runtime"] != runtime {
            return Err(invalid(
                "RUNNER_RUNTIME_MISMATCH: the model does not support the agent runtime",
            ));
        }
    }
    Ok(())
}

pub(crate) fn validate_automation(
    agent: &Value,
    selection: &Value,
) -> Result<(), TaskRuntimeError> {
    if agent["routing_configuration_required"] == true {
        return Err(invalid(
            "RUNNER_CONFIGURATION_REQUIRED: review the migrated agent policies",
        ));
    }
    if agent
        .get("execution_policy")
        .filter(|v| !v.is_null())
        .is_none()
    {
        return Ok(());
    }
    if agent["execution_policy"]["mode"] == "user_select"
        && !matches!(
            selection["execution_policy"]["mode"].as_str(),
            Some("fixed" | "project_pool")
        )
    {
        return Err(invalid(
            "AUTOMATION_RUNNER_REQUIRED: configure the environment before enabling automation",
        ));
    }
    if agent["model_policy"]["mode"] == "user_select" && !selection["model"].is_object() {
        return Err(invalid(
            "RUNNER_MODEL_REQUIRED: configure the automation model",
        ));
    }
    Ok(())
}

fn materialize_execution_request(
    payload: &mut Value,
    device: &str,
) -> Result<(), TaskRuntimeError> {
    if payload.get("executionRequest").is_none() && payload.get("execution_request").is_none() {
        // Automation compiles its native request on the environment, without a desktop session.
        let request = crate::protocol::ExecutionRequest {
            task_id: payload["taskId"].as_str().unwrap_or_default().to_owned(),
            subtask_id: uuid::Uuid::new_v4().to_string(),
            bot: payload["bot"].clone(),
            model_config: payload
                .get("modelConfig")
                .cloned()
                .unwrap_or_else(|| json!({})),
            system_prompt: payload["projectInstructions"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            prompt: payload["message"].clone(),
            new_session: true,
            device_id: Some(device.to_owned()),
            extra: serde_json::Map::from_iter([
                ("origin".into(), payload["origin"].clone()),
                ("team_ref".into(), payload["teamRef"].clone()),
                // Local Team members can retain numeric Bot IDs from their source Team.
                ("team_id".into(), json!(0)),
                (
                    "collaboration_model".into(),
                    payload["collaboration_model"].clone(),
                ),
                (
                    "additional_skills".into(),
                    payload["additionalSkills"].clone(),
                ),
                (
                    "project_plugin_ids".into(),
                    json!(payload["projectPlugins"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|plugin| plugin["id"].as_str())
                        .collect::<Vec<_>>()),
                ),
                ("preload_skills".into(), payload["additionalSkills"].clone()),
                (
                    "user_selected_skills".into(),
                    payload["additionalSkills"].clone(),
                ),
            ]),
            ..Default::default()
        };
        payload["executionRequest"] =
            serde_json::to_value(request).map_err(|_| invalid("Cannot compile runner request"))?;
    }
    Ok(())
}

pub fn resolve_pending(
    payload: &mut Value,
    catalog: Option<&Value>,
    device: &str,
) -> Result<(), TaskRuntimeError> {
    use serde_json::json;
    if payload.get("runnerRouting").is_none() {
        // A policy-free local member gets its device from the queue claim.
        let member_model = &payload["human_coordination_member"]["model_override"];
        if payload.get("runnerPolicy").is_none() && member_model.is_object() {
            payload["runnerPolicy"] = json!({
                "runtime": payload["runtime"],
                "execution_policy": {"mode":"fixed","environment_id":device},
                "model_policy": {"mode":"fixed","model":member_model}
            });
        }
        let Some(config) = payload.get("runnerPolicy") else {
            if payload["teamRef"].is_string()
                && payload["bot"]
                    .as_array()
                    .is_some_and(|bots| !bots.is_empty())
            {
                return materialize_execution_request(payload, device);
            }
            return Ok(());
        };
        let selection = payload.get("runnerSelection").unwrap_or(&Value::Null);
        let mut policy = &config["execution_policy"];
        if policy["mode"] == "user_select" {
            policy = &selection["execution_policy"];
        }
        match policy["mode"].as_str() {
            Some("fixed") if policy["environment_id"] == device => {}
            // Local projects and their queue are owned by this executor. Prepared
            // directory records are a cache, never runner authorization.
            Some("project_pool") => {}
            Some("fixed") => {
                return Err(invalid(
                    "RUNNER_ENVIRONMENT_UNAVAILABLE: runner is not authorized by this policy",
                ));
            }
            _ => return Err(invalid("RUNNER_SELECTION_REQUIRED: select an environment")),
        }
        let model = if config["model_policy"]["mode"] == "fixed" {
            &config["model_policy"]["model"]
        } else {
            &selection["model"]
        };
        if !model.is_object() {
            return Err(invalid("RUNNER_MODEL_REQUIRED: select a model"));
        }
        payload["runnerRouting"] = json!({
            "version":1,
            "execution_policy":policy,"model":model,"environment_id":device,
            "source":if config["execution_policy"]["mode"] == "user_select" {"execution_selection"} else {config["execution_policy"]["mode"].as_str().unwrap_or_default()},
            "model_source":if config["model_policy"]["mode"] == "fixed" {"agent_fixed"} else {"execution_selection"}
        });
    }
    if let Some(config) = payload.get("runnerPolicy") {
        let model = &payload["runnerRouting"]["model"];
        if (model["source"] == "native" || model["runtime"] == "acp")
            && (payload["runnerRouting"]["execution_policy"]["mode"] != "fixed"
                || config["execution_policy"]["mode"] == "project_pool")
        {
            return Err(invalid(
                "RUNNER_MODEL_UNAVAILABLE: local models require a fixed environment",
            ));
        }
        if config["model_policy"]["mode"] == "fixed" && config["model_policy"]["model"] != *model {
            return Err(invalid(
                "RUNNER_MODEL_FIXED: the execution does not satisfy the agent model policy",
            ));
        }
        if config["execution_policy"]["mode"] == "fixed"
            && config["execution_policy"]["environment_id"] != device
        {
            return Err(invalid(
                "ISSUE_RUNNER_CONFLICT: the agent requires another runner",
            ));
        }
    }
    validate_claim(payload, catalog, device)?;
    let routing = &payload["runnerRouting"];
    let model = &routing["model"];
    let model_config = if model["source"] == "cloud" {
        let reference = model["cloud_model"].clone();
        let model_config = payload
            .get("modelConfig")
            .or_else(|| payload.pointer("/executionRequest/model_config"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        payload["modelId"] = reference["name"].clone();
        payload["modelType"] = reference["type"].clone();
        payload["modelOptions"] = json!({
            "weworkCloudModelNamespace": reference["namespace"],
            "weworkCloudModelResourceUserId": reference["resource_user_id"].to_string(),
        });
        payload["runnerRouting"]["account_label"] = json!("cloud_gateway");
        model_config
    } else {
        let selected = catalog
            .and_then(|v| v["models"].as_array())
            .and_then(|models| {
                models.iter().find(|candidate| {
                    ["runtime", "provider", "model_id"]
                        .iter()
                        .all(|key| candidate.get(key) == model.get(key))
                })
            })
            .ok_or_else(|| invalid("RUNNER_MODEL_UNAVAILABLE"))?;
        let mut model_config =
            json!({"model_id":selected["local_model_id"],"model_provider":selected["provider"]});
        if model["runtime"] == "codex" {
            // Resolve device-owned provider authentication and protocol through the native adapter.
            model_config["runtime_config"] =
                json!({"codex":{"use_user_config":true,"configured":true}});
        }
        let (mut options, reasoning) = native_model_options(payload, selected);
        if selected["runtime"] == "acp" {
            let instance_id = selected["provider"].clone();
            options.insert("providerInstanceId".into(), instance_id.clone());
            payload["providerInstanceId"] = instance_id;
        }
        if !reasoning.is_empty() {
            model_config["reasoning"] = Value::Object(reasoning);
        }
        payload["modelId"] = selected["local_model_id"].clone();
        payload["modelType"] = json!("runtime");
        payload["modelOptions"] = Value::Object(options);
        payload["runnerRouting"]["account_label"] = selected["account_label"].clone();
        model_config
    };
    payload["modelConfig"] = model_config.clone();
    payload["modelSelection"] = json!({"modelName":payload["modelId"],"modelType":payload["modelType"],"options":payload["modelOptions"]});
    payload["runnerRouting"]["version"] = json!(1);
    materialize_execution_request(payload, device)?;
    for key in ["executionRequest", "execution_request"] {
        if let Some(request) = payload.get_mut(key).filter(|v| v.is_object()) {
            request["model_config"] = model_config.clone();
        }
    }
    if let Some(profiles) = payload
        .get_mut("memberRuntimeProfiles")
        .and_then(Value::as_array_mut)
    {
        for profile in profiles {
            if let Some(variants) = profile
                .get_mut("modelRuntimeProfiles")
                .and_then(Value::as_array_mut)
            {
                for variant in variants {
                    resolve_pending(&mut variant["runtimePayload"], catalog, device)?;
                }
            }
            resolve_pending(&mut profile["runtimePayload"], catalog, device)?;
        }
    }
    Ok(())
}

fn native_model_options(
    payload: &Value,
    selected: &Value,
) -> (
    serde_json::Map<String, Value>,
    serde_json::Map<String, Value>,
) {
    let mut options = serde_json::Map::new();
    for source in [
        payload.pointer("/modelSelection/options"),
        payload.get("modelOptions"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_object)
    {
        let mut source = source.clone();
        if let Some(effort) = source.remove("reasoningEffort") {
            source.entry("reasoning").or_insert(effort);
        }
        options.extend(source);
    }
    let mut reasoning = serde_json::Map::new();
    for source in [
        "/execution_request/model_config/reasoning",
        "/executionRequest/model_config/reasoning",
        "/modelConfig/reasoning",
    ]
    .into_iter()
    .filter_map(|path| payload.pointer(path).and_then(Value::as_object))
    {
        reasoning.extend(source.clone());
    }
    let effort = options
        .get("reasoning")
        .and_then(Value::as_str)
        .or_else(|| reasoning.get("effort").and_then(Value::as_str))
        .or_else(|| selected["default_reasoning_effort"].as_str())
        .map(str::to_owned);
    if let Some(effort) = effort {
        reasoning.insert("effort".into(), Value::String(effort.clone()));
        options.insert("reasoning".into(), Value::String(effort));
    }
    options.insert("runnerModelProvider".into(), selected["provider"].clone());
    (options, reasoning)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_policy_pairs_and_nonempty_fixed_environment() {
        assert!(validate_policies(
            Some(&json!({"mode":"fixed","environment_id":""})),
            Some(&json!({"mode":"user_select"}))
        )
        .is_err());
        assert!(validate_policies(Some(&json!({"mode":"project_pool"})), None).is_err());
        assert!(validate_policies(
            Some(&json!({"mode":"project_pool"})),
            Some(&json!({"mode":"user_select"}))
        )
        .is_ok());
    }

    #[test]
    fn deferred_native_execution_requires_an_explicit_fixed_runner() {
        let model =
            json!({"runtime":"codex","provider":"test","model_id":"chosen","source":"native"});
        let catalog = json!({"models":[{"runtime":"codex","provider":"test","model_id":"chosen","local_model_id":"upstream"}]});
        let mut payload = json!({"runnerPolicy":{"runtime":"codex","execution_policy":{"mode":"user_select"},"model_policy":{"mode":"user_select"}},"runnerSelection":{"execution_policy":{"mode":"fixed","environment_id":"runner-a"},"model":model}});
        resolve_pending(&mut payload, Some(&catalog), "runner-a").unwrap();
        assert_eq!(
            payload["runnerRouting"]["execution_policy"]["mode"],
            "fixed"
        );
        assert!(resolve_pending(&mut payload.clone(), Some(&catalog), "runner-b").is_err());
        let mut reused = payload.clone();
        reused["runnerPolicy"]["execution_policy"] = json!({"mode":"project_pool"});
        assert!(resolve_pending(&mut reused, Some(&catalog), "runner-a").is_err());
        let mut pooled = payload;
        pooled["runnerRouting"]["execution_policy"] = json!({"mode":"project_pool"});
        assert!(resolve_pending(&mut pooled, Some(&catalog), "runner-a").is_err());
    }

    #[test]
    fn local_team_with_numeric_bot_uses_managed_native_home() {
        let mut payload = json!({"teamRef":"local-team","bot":[{"id":42,"shell_type":"Codex"}]});
        resolve_pending(&mut payload, None, "runner-a").unwrap();
        let request = &payload["executionRequest"];
        assert_eq!(request["team_id"], 0);
        assert_eq!(request["team_ref"], "local-team");
        assert_eq!(request["bot"][0]["id"], 42);
    }

    #[test]
    fn model_identity_and_affinity_are_both_required() {
        let model = json!({"runtime":"codex","provider":"openai","model_id":"test"});
        let payload = json!({"runnerRouting":{"environment_id":"runner-a","model":model}});
        assert!(validate_claim(&payload, Some(&json!({"models":[model]})), "runner-a").is_ok());
        assert!(validate_claim(&payload, Some(&json!({"models":[model]})), "runner-b").is_err());
        assert!(validate_claim(
            &payload,
            Some(&json!({"models":[{"runtime":"codex","provider":"other","model_id":"test"}]})),
            "runner-a"
        )
        .is_err());
    }

    #[test]
    fn native_default_reasoning_reaches_the_request_and_persisted_selection() {
        let model = json!({"runtime":"codex","provider":"openai","model_id":"selected"});
        let catalog = json!({"models":[{
            "runtime":"codex","provider":"openai","model_id":"selected",
            "local_model_id":"upstream","account_label":"Account",
            "default_reasoning_effort":"low"
        }]});
        let mut payload = json!({
            "message":"Review", "runnerRouting":{"environment_id":"runner-a","model":model}
        });
        resolve_pending(&mut payload, Some(&catalog), "runner-a").unwrap();
        assert_eq!(
            payload["executionRequest"]["model_config"]["reasoning"]["effort"],
            "low"
        );
        assert_eq!(payload["modelSelection"]["options"]["reasoning"], "low");
        assert_eq!(payload["runnerRouting"]["model"], model);
        let before = payload.clone();
        resolve_pending(&mut payload, Some(&catalog), "runner-a").unwrap();
        assert_eq!(payload, before);
    }

    #[test]
    fn native_explicit_reasoning_precedes_catalog_default_and_is_idempotent() {
        let model = json!({"runtime":"codex","provider":"openai","model_id":"selected"});
        let catalog = json!({"models":[{
            "runtime":"codex","provider":"openai","model_id":"selected",
            "local_model_id":"upstream","default_reasoning_effort":"low"
        }]});
        for (input, expected) in [
            (
                json!({"modelOptions":{"reasoning":"high","speed":"fast"},"modelConfig":{"reasoning":{"effort":"medium"}}}),
                "high",
            ),
            (json!({"modelOptions":{"reasoningEffort":"high"}}), "high"),
            (
                json!({"modelOptions":{"reasoning":"medium","reasoningEffort":"high"}}),
                "medium",
            ),
            (
                json!({"modelSelection":{"options":{"reasoning":"high"}}}),
                "high",
            ),
            (
                json!({"modelSelection":{"options":{"reasoning":"high"}},"modelOptions":{"reasoningEffort":"medium"}}),
                "medium",
            ),
            (
                json!({"modelConfig":{"reasoning":{"effort":"high","summary":"detailed"}}}),
                "high",
            ),
            (
                json!({"executionRequest":{"model_config":{"reasoning":{"effort":"high"}}}}),
                "high",
            ),
            (
                json!({"execution_request":{"model_config":{"reasoning":{"effort":"high"}}}}),
                "high",
            ),
        ] {
            let mut payload = input.clone();
            payload["runnerRouting"] = json!({"environment_id":"runner-a","model":model});
            resolve_pending(&mut payload, Some(&catalog), "runner-a").unwrap();
            assert_eq!(payload["modelConfig"]["reasoning"]["effort"], expected);
            assert_eq!(payload["modelSelection"]["options"]["reasoning"], expected);
            assert!(payload["modelOptions"].get("reasoningEffort").is_none());
            for key in ["executionRequest", "execution_request"] {
                if let Some(request) = payload.get(key) {
                    assert_eq!(request["model_config"]["reasoning"]["effort"], expected);
                }
            }
            if input["modelOptions"]["speed"].is_string() {
                assert_eq!(payload["modelOptions"]["speed"], "fast");
            }
            if input["modelConfig"]["reasoning"]["summary"].is_string() {
                assert_eq!(payload["modelConfig"]["reasoning"]["summary"], "detailed");
            }
            let before = payload.clone();
            resolve_pending(&mut payload, Some(&catalog), "runner-a").unwrap();
            assert_eq!(payload, before);
        }
    }
}
