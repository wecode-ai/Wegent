// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Validate a scheduled assignment without enqueueing an execution.
use super::{
    ApiResult, FastApiError, StatusCode, Value, internal_error, invalid, json, project_team,
    require_role, text,
};
use crate::{
    CloudModelDenial, ProjectState,
    auth::UserRow,
    board_snapshot::permissions::project_entity,
    loop_item_executions::{
        TransactionView, queue_targets,
        runner_annotation::device_candidates,
        runner_eligibility::{
            ChatAgentRow, require_project_team, supports_model, validate_team_execution_readiness,
        },
    },
};
use brz_mysql::{Mysql, MysqlTransactionService};
use std::collections::HashSet;
use wegent_capabilities::kind_store::{KindRecord, KindStore};

pub(super) fn failure(code: &str, message: &str) -> FastApiError {
    FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({"detail":{"error_code":code,"message":message}}),
    )
}

fn needs_configuration() -> FastApiError {
    failure(
        "RUNNER_CONFIGURATION_REQUIRED",
        "Review the migrated agent's environment and model policies",
    )
}

async fn kind(
    mysql: &impl Mysql,
    state: &ProjectState,
    owner: i64,
    kind: &str,
    reference: &Value,
) -> ApiResult<Option<KindRecord>> {
    let store = KindStore {
        mysql,
        redis: state.redis.as_ref(),
    };
    let namespace = text(&reference["namespace"]).unwrap_or("default");
    let name = text(&reference["name"]).unwrap_or_default();
    store
        .get_by_name_and_namespace(owner, kind, namespace, name)
        .await
        .map_err(|_| FastApiError::internal())
}

async fn compiled_config(
    mysql: &impl Mysql,
    state: &ProjectState,
    project: i64,
    user: i32,
    agent: &ChatAgentRow,
    local_runtime: Option<&str>,
) -> ApiResult<Value> {
    let mut config = agent.metadata();
    if config["routing_configuration_required"] == true {
        return Err(needs_configuration());
    }
    if let Some(runtime) = local_runtime {
        config["runtime"] = json!(runtime);
    }
    if config["runtime"] != "wegent" {
        return Ok(config);
    }
    let Some(team_id) = config["wegent_team_id"].as_i64() else {
        return Ok(config);
    };
    let workspace = project_entity(mysql, project)
        .await
        .map_err(internal_error)?
        .and_then(|p| p.workspace_id);
    let team = require_project_team(
        mysql,
        &project.to_string(),
        workspace,
        team_id,
        Some(&agent.id),
    )
    .await
    .map_err(internal_error)?
    .ok_or_else(|| invalid("Team is not available in this Project"))?;
    if !validate_team_execution_readiness(mysql, state.redis.as_ref(), &team, user)
        .await
        .map_err(internal_error)?
    {
        return Err(invalid("Wegent Team is not runnable"));
    }
    let spec = &team.json.0["spec"];
    if spec["collaborationModel"] != "solo"
        || spec["members"].as_array().is_none_or(|v| v.len() != 1)
    {
        return Ok(config);
    }
    let Some(bot) = kind(
        mysql,
        state,
        team.user_id,
        "Bot",
        &spec["members"][0]["botRef"],
    )
    .await?
    else {
        return Ok(config);
    };
    let bot = &bot.json.0["spec"];
    let Some(shell) = kind(mysql, state, team.user_id, "Shell", &bot["shellRef"]).await? else {
        return Ok(config);
    };
    let Some(runtime) = project_team::runtime(&shell.json.0["spec"]["shellType"]) else {
        return Ok(config);
    };
    let Some(ghost) = kind(mysql, state, team.user_id, "Ghost", &bot["ghostRef"]).await? else {
        return Ok(config);
    };
    if let Some(base) = ghost.json.0["spec"]
        .get("baseGhostRef")
        .filter(|v| v.is_object())
    {
        let owner = base["user_id"].as_i64().unwrap_or_default();
        if owner == team.user_id
            && base["name"] == bot["ghostRef"]["name"]
            && base["namespace"] == bot["ghostRef"]["namespace"]
        {
            return Err(invalid("Ghost cannot inherit itself"));
        }
        let parent = kind(mysql, state, owner, "Ghost", base)
            .await?
            .ok_or_else(|| invalid("Base Ghost is unavailable"))?;
        if !parent.json.0["spec"]["baseGhostRef"].is_null() {
            return Err(invalid("Nested Ghost inheritance is unsupported"));
        }
    }
    if bot["routing_configuration_required"] == true {
        return Err(needs_configuration());
    }
    config["runtime"] = json!(runtime);
    crate::cloud_projects::inherit_runner_policies(&mut config, bot);
    Ok(config)
}

fn execution_policy<'a>(
    config: &'a Value,
    selection: &'a Value,
    group: bool,
) -> ApiResult<&'a Value> {
    let policy = &config["execution_policy"];
    let selected = &selection["execution_policy"];
    if policy["mode"] == "user_select" {
        if !selected.is_object() || selected["mode"] == "user_select" {
            return Err(failure(
                "AUTOMATION_RUNNER_REQUIRED",
                "Configure the automation's runner policy before enabling it",
            ));
        }
        return Ok(selected);
    }
    if !group
        && selected.is_object()
        && (selected["mode"] != policy["mode"]
            || selected["environment_id"] != policy["environment_id"])
    {
        return Err(failure(
            "RUNNER_POLICY_FIXED",
            "The agent's runner policy is fixed",
        ));
    }
    Ok(policy)
}

fn select_model<'a>(config: &'a Value, selection: &'a Value, group: bool) -> ApiResult<&'a Value> {
    let fixed = config["model_policy"]["mode"] == "fixed";
    let selected = &selection["model"];
    let model = if fixed {
        &config["model_policy"]["model"]
    } else {
        selected
    };
    if fixed
        && !group
        && selected.is_object()
        && ["runtime", "provider", "model_id", "source", "cloud_model"]
            .iter()
            .any(|key| selected[*key] != model[*key])
    {
        return Err(failure("RUNNER_MODEL_FIXED", "The agent's model is fixed"));
    }
    if !model.is_object() {
        return Err(failure(
            "RUNNER_MODEL_REQUIRED",
            "Select a model before starting this execution",
        ));
    }
    if model["runtime"] != config["runtime"] {
        return Err(failure(
            "RUNNER_RUNTIME_MISMATCH",
            "The model does not support the agent's runtime",
        ));
    }
    Ok(model)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Role {
    Individual,
    Leader,
    Member,
}

pub(super) struct AgentSelection<'a> {
    pub agent: &'a ChatAgentRow,
    pub selection: &'a Value,
    pub role: Role,
    pub member_model: Option<&'a Value>,
    pub local_runtime: Option<&'a str>,
}

pub(super) async fn authorized_devices(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project: i64,
    user: &UserRow,
    AgentSelection {
        agent,
        selection,
        role,
        member_model,
        local_runtime,
    }: AgentSelection<'_>,
) -> ApiResult<Option<HashSet<i64>>> {
    let mysql = TransactionView::new(tx, &state.mysql);
    let mut config = compiled_config(&mysql, state, project, user.id, agent, local_runtime).await?;
    if let Some(model) = member_model {
        if !config["execution_policy"].is_object() {
            return Err(needs_configuration());
        }
        config["model_policy"] = json!({"mode":"fixed","model":model});
    }
    if !config["execution_policy"].is_object() {
        return Ok(None);
    }
    if !config["model_policy"].is_object() {
        return Err(failure(
            "RUNNER_CONFIGURATION_REQUIRED",
            "Review the agent execution environment and model configuration",
        ));
    }
    let group = role != Role::Individual;
    let policy = match execution_policy(&config, selection, group) {
        Ok(policy) => policy,
        Err(error) => {
            if error.body_json()["detail"]["error_code"] != "AUTOMATION_RUNNER_REQUIRED" {
                return Err(error);
            }
            let allowed = queue_targets::project_devices(&mysql, project, Some(&agent.id))
                .await
                .map_err(internal_error)?;
            return Err(with_choices(
                error,
                state,
                &mysql,
                project,
                user,
                &config,
                allowed.order(),
            )
            .await?);
        }
    };
    require_role(&mysql, project, user.id, "Developer")
        .await
        .map_err(|error| {
            if matches!(
                error.status(),
                StatusCode::NOT_FOUND | StatusCode::FORBIDDEN
            ) {
                failure(
                    "RUNNER_PROJECT_ACCESS_REVOKED",
                    "The triggering user no longer has permission to execute in the project",
                )
            } else {
                error
            }
        })?;
    let allowed = queue_targets::project_devices(&mysql, project, Some(&agent.id))
        .await
        .map_err(internal_error)?;
    let devices = device_candidates(&mysql, &allowed, policy, user.id, false)
        .await
        .map_err(internal_error)?;
    if devices.is_empty() {
        let evidence =
            queue_targets::log_denial(&mysql, project, user.id, &agent.id, policy, &allowed)
                .await
                .map_err(internal_error)?;
        let mut visible = queue_targets::project_devices(&mysql, project, None)
            .await
            .map_err(internal_error)?;
        if let Some(fixed) = policy["environment_id"]
            .as_str()
            .and_then(|id| id.parse::<i64>().ok())
            && !visible.contains(&fixed)
            && queue_targets::visible_environment(&mysql, user.id, fixed)
                .await
                .map_err(internal_error)?
        {
            visible.add(fixed);
        }
        return Err(denied(agent, policy, &allowed, &visible, evidence));
    }
    let model = match select_model(&config, selection, group) {
        Ok(model) => model,
        Err(error) => {
            if error.body_json()["detail"]["error_code"] != "RUNNER_MODEL_REQUIRED" {
                return Err(error);
            }
            return Err(with_choices(
                error,
                state,
                &mysql,
                project,
                user,
                &config,
                allowed.order(),
            )
            .await?);
        }
    };
    drop(mysql);
    if model["source"] == "cloud" {
        state
            .cloud_models
            .require_cloud_model_on(
                tx,
                user,
                model,
                member_model.is_none() && config["model_policy"]["mode"] == "fixed",
            )
            .await
            .map_err(|denied| match denied {
                CloudModelDenial::Denied => failure(
                    "RUNNER_MODEL_UNAVAILABLE",
                    "The selected cloud model is unavailable",
                ),
                CloudModelDenial::Internal(reason) => {
                    tracing::error!(%reason,"automation model catalog query failed");
                    FastApiError::internal()
                }
            })?;
    } else if (model["source"] == "native" || model["runtime"] == "acp")
        && policy["mode"] != "fixed"
    {
        return Err(failure(
            "RUNNER_MODEL_UNAVAILABLE",
            "Local models require a fixed environment",
        ));
    }
    let available: HashSet<_> = devices
        .iter()
        .filter(|device| supports_model(device, model))
        .map(|d| d.id)
        .collect();
    if available.is_empty() {
        return Err(failure(
            "RUNNER_MODEL_UNAVAILABLE",
            "No authorized environment supports the selected model; choose an environment or repair its model configuration",
        ));
    }
    // A member with a server-configured fixed device is pinned separately
    // at admission. Everyone sharing the leader’s route must still agree.
    if role == Role::Member && config["execution_policy"]["mode"] == "fixed" {
        return Ok(None);
    }
    Ok(Some(available))
}

async fn with_choices(
    error: FastApiError,
    state: &ProjectState,
    mysql: &TransactionView<'_>,
    project: i64,
    user: &UserRow,
    config: &Value,
    allowed: Vec<i64>,
) -> ApiResult<FastApiError> {
    let devices = queue_targets::project_devices(mysql, project, None)
        .await
        .map_err(internal_error)?;
    let (environments, cloud_models) = state
        .cloud_models
        .selection_options(
            mysql,
            user,
            &devices.order(),
            &allowed.into_iter().collect(),
        )
        .await?;
    let mut body = error.body_json();
    body["detail"]["runner_selection_request"] = json!({
        "runtime":config["runtime"],
        "execution_policy":config["execution_policy"],
        "model_policy":config["model_policy"],
        "environments":environments,"cloud_models":cloud_models,
        "cloud_only":config["execution_policy"]["mode"]=="project_pool","automatic":true
    });
    Ok(FastApiError::json_body(error.status(), body))
}

fn denied(
    agent: &ChatAgentRow,
    policy: &Value,
    allowed: &wegent_python_compat::py_set_order::SetOrder,
    visible: &wegent_python_compat::py_set_order::SetOrder,
    evidence: queue_targets::DenialEvidence,
) -> FastApiError {
    let mut body = failure(
        "RUNNER_ENVIRONMENT_UNAVAILABLE",
        "No execution environment is authorized for this selection",
    )
    .body_json();
    let fixed = policy["environment_id"]
        .as_str()
        .and_then(|id| id.parse::<i64>().ok());
    let devices: std::collections::HashMap<_, _> =
        evidence.devices.iter().map(|d| (d.id, d)).collect();
    let identity = |id: i64| {
        let name = devices
            .get(&id)
            .filter(|_| visible.contains(&id))
            .map(|d| text(&d.json.0["spec"]["displayName"]).unwrap_or(&d.name));
        json!({"id":id.to_string(),"name":name})
    };
    let reason = match fixed {
        None => "no_authorized_environment",
        Some(id) if !allowed.contains(&id) && evidence.workspace_devices.contains(&id) => {
            "project_authorization_missing"
        }
        Some(id) if !allowed.contains(&id) => "workspace_authorization_missing",
        Some(id)
            if !devices.get(&id).is_some_and(|d| {
                d.is_active == 1 && d.kind == "Device" && d.namespace == "default"
            }) =>
        {
            "environment_unavailable"
        }
        Some(_) => "policy_mismatch",
    };
    let mut authorized = allowed.order();
    authorized.sort_unstable();
    body["detail"]["routing_context"] = json!({
        "issue_id":"","agent_id":agent.id,"agent_name":agent.name,"reason":reason,
        "execution_policy":policy,"bound_environment":null,"policy_environment":fixed.map(identity),
        "authorized_environments":authorized.into_iter().map(identity).collect::<Vec<_>>()
    });
    FastApiError::json_body(StatusCode::UNPROCESSABLE_ENTITY, body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_python_compat::py_set_order::SetOrder;
    use wegent_resource_store::kind_rows::KindRow;
    #[test]
    fn environment_denials_hide_non_visible_device_names() {
        let agent = ChatAgentRow {
            id: "2".into(),
            cloud_project_id: "1".into(),
            status: "active".into(),
            created_by_user_id: Some(8),
            deleted_at: None,
            metadata: None,
            name: Some("agent".into()),
            title: None,
        };
        let device = KindRow {
            id: 10,
            user_id: 9,
            kind: "Device".into(),
            name: "private".into(),
            namespace: "default".into(),
            json: brz_mysql::Json(json!({"spec":{"displayName":"private device"}})),
            is_active: 1,
            created_at: None,
            updated_at: None,
        };
        let denial = denied(
            &agent,
            &json!({"mode":"fixed","environment_id":"10"}),
            &SetOrder::new(),
            &SetOrder::new(),
            queue_targets::DenialEvidence {
                devices: vec![device],
                workspace_devices: HashSet::from([10]),
            },
        );
        let body = denial.body_json();
        let context = &body["detail"]["routing_context"];
        assert_eq!(context["reason"], "project_authorization_missing");
        assert_eq!(
            context["policy_environment"],
            json!({"id":"10","name":null})
        );
        assert!(!body.to_string().contains("private"));
    }
}
