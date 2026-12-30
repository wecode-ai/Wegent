//! Prepare committed assignment intents; configuration failures belong to that run.

use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use anyhow::{Context, Result, bail};
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;

use super::super::project::{
    assignments, authority as grants, profile, queue,
    store::{self, Node},
};
use super::{
    authority,
    model::{COLUMNS, Execution},
    projection, state,
};

pub(super) async fn prepare(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
) -> Result<usize> {
    use wegent_project_coordination::loop_item_executions::queue_targets::PENDING;
    let rows: Vec<Execution> = lookup.mysql.fetch_all(format!(
        "SELECT {COLUMNS} FROM loop_item_executions WHERE status='queued' AND {PENDING} = 1 ORDER BY id"
    ), ()).await?;
    prepare_rows(lookup, auth_config, erp, issue_im_recipient, rows).await
}

pub(super) async fn prepare_one(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    row: Execution,
) -> Result<()> {
    prepare_rows(lookup, auth_config, erp, issue_im_recipient, vec![row]).await?;
    Ok(())
}

async fn prepare_rows(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    rows: Vec<Execution>,
) -> Result<usize> {
    let mut prepared = 0;
    for row in rows {
        if prepared >= 100 {
            break;
        }
        if !authority::authorized(lookup, &auth_config.jwt_key, &row).await? {
            tracing::info!(
                execution_id = row.id,
                item_id = row.loop_item_id,
                "Queued assignment authorization revoked"
            );
            authority::revoke(lookup.mysql, lookup.redis, issue_im_recipient, &row).await?;
            continue;
        }
        match plan(lookup, auth_config, erp, &row).await {
            Ok(None) => continue,
            Ok(Some(plan)) => {
                let messages=lookup.mysql.with_transaction(async|tx|{
                    // Preserve the Issue -> execution lock order used by claims.
                    let issue:Option<Node>=tx.fetch_optional(format!("SELECT {} FROM loop_items WHERE id=? AND resource_type='task' FOR UPDATE SKIP LOCKED",store::COLUMNS),(row.loop_item_id.as_str(),)).await?;
                    let Some(issue) = issue else { return Ok(projection::Effects::default()) };
                    let current:Option<Execution>=tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? AND status='queued' FOR UPDATE"),(row.id,)).await?;
                    let Some(current)=current.filter(|current|current.version==row.version&&current.assignment_pending())else{return Ok(projection::Effects::default());};
                    let authorized = authority::authorized_on(lookup, tx, &current, &issue)
                        .await
                        .map_err(|error| brz_mysql::MysqlError::InvalidQuery { reason: error.to_string() })?;
                    if !authorized {
                        return Ok(projection::Effects::default());
                    }
                    let valid = super::super::project::runner_recovery::revalidate_on(
                        &mut &mut *tx, &issue, &plan.payload["runtime_selection"], current.id,
                    ).await.map_err(|error| brz_mysql::MysqlError::InvalidQuery { reason: error.to_string() })?;
                    if !valid {
                        return Ok(projection::Effects::default());
                    }
                    let mut update=current;
                    if let Some(runtime)=plan.runtime_device.as_ref(){update.runtime_device_id=runtime.clone();}
                    let message=state::prepared_on(tx,lookup.mysql,&update,&plan.status,&plan.payload,plan.owner,plan.team,&plan.environment,&plan.device).await?;
                    Ok(message)
                }).await?;
                projection::publish(lookup.mysql, lookup.redis, issue_im_recipient, messages)
                    .await?;
            }
            Err(error) => {
                if authority::infrastructure(&error) {
                    return Err(error);
                }
                tracing::info!(
                    execution_id = row.id,
                    item_id = row.loop_item_id,
                    reason = preparation_reason(&error),
                    "Queued assignment configuration unavailable"
                );
                state::fail_preparation(
                    lookup.mysql,
                    lookup.redis,
                    issue_im_recipient,
                    &row,
                    &error.to_string(),
                )
                .await?;
            }
        }
        prepared += 1;
    }
    Ok(prepared)
}

fn preparation_reason(error: &anyhow::Error) -> &'static str {
    match error.to_string().split(':').next().unwrap_or_default() {
        "RUNNER_MODEL_REQUIRED" => "model_required",
        "RUNNER_MODEL_UNAVAILABLE" => "model_unavailable",
        "RUNNER_ENVIRONMENT_UNAVAILABLE" => "environment_unavailable",
        "RUNNER_POLICY_FIXED" => "fixed_policy",
        "RUNNER_MODEL_FIXED" => "fixed_model",
        "ISSUE_RUNNER_CONFLICT" => "issue_binding_conflict",
        "Original environment unavailable" => "missing_session_device",
        "The original execution configuration is unavailable" => "missing_session_profile",
        "Project Agent authorization changed" => "agent_authorization_changed",
        "Execution device not found" => "device_not_found",
        _ => "configuration_unavailable",
    }
}

struct Plan {
    owner: i64,
    team: i64,
    environment: String,
    device: String,
    status: String,
    payload: Value,
    runtime_device: Option<String>,
}

async fn plan(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    row: &Execution,
) -> Result<Option<Plan>> {
    let issue = store::get(lookup.mysql, "task", &row.loop_item_id)
        .await?
        .context("Issue unavailable")?;
    plan_for_issue(lookup, auth_config, erp, row, &issue).await
}

async fn plan_for_issue(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    row: &Execution,
    issue: &Node,
) -> Result<Option<Plan>> {
    let selection = row.selection();
    let request = &selection["assignment_request"];
    let agent = grants::agent(
        lookup.mysql,
        &row.cloud_project_id,
        &row.agent_id,
        row.assigner_user_id,
        true,
    )
    .await?;
    if agent.metadata.0["execution_mode"] == "manual_approval" && row.approval_status != "approved"
    {
        return Ok(Some(Plan {
            owner: row.executor_owner_user_id,
            team: row.team_id,
            environment: row.execution_environment.clone(),
            device: row.execution_device_id.clone(),
            status: "pending_approval".to_owned(),
            payload: row.intent(),
            runtime_device: None,
        }));
    }
    let mut context = row.context();
    let managed_source =
        super::managed::continuation(lookup.mysql, row, &request["continuation"]).await?;
    let managed_continuation = match managed_source {
        super::managed::Continuation::Waiting => return Ok(None),
        super::managed::Continuation::Native => false,
        super::managed::Continuation::Ready(task, owner) => {
            if let Some(task) = task {
                context["comment_continue_backend_task_id"] = json!(task);
            }
            context["runtime_subject_user_id"] = json!(owner);
            true
        }
    };
    let continuation = if managed_continuation || request["continuation"].is_null() {
        None
    } else {
        let Some(source) = continuation(
            lookup,
            auth_config,
            row,
            &request["continuation"],
            &mut context,
        )
        .await?
        else {
            return Ok(None);
        };
        Some(source)
    };
    let instruction = context["execution_prompt"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let mut plan = assignments::agent_admission(
        lookup,
        erp,
        issue,
        &agent,
        row.assigner_user_id,
        context,
        &instruction,
        continuation
            .as_ref()
            .map(|source| (source.environment_id.as_str(), &source.model)),
    )
    .await?;
    if let Some(source) = &continuation {
        plan.runtime_selection["resolved_environment_id"] = json!(source.environment_id);
        plan.owner = source.owner;
        plan.device_id.clone_from(&source.device);
        plan.environment = profile::environment(lookup.mysql, source.owner, &source.device).await?;
    } else if plan.device_id.is_empty()
        && !plan.runtime_selection["runner_routing"].is_object()
        && plan.environment != "wegent"
    {
        if let Some(device) = request["execution_device_id"]
            .as_str()
            .filter(|device| !device.is_empty())
        {
            plan.device_id = device.to_owned();
            plan.environment = profile::environment(lookup.mysql, plan.owner, device).await?;
        } else if let Some(environment) = request["environment"].as_str() {
            plan.environment = environment.to_owned();
        }
    }
    queue::prepare(lookup.mysql, issue, &mut plan).await?;
    if !plan.device_id.is_empty()
        && let Some(identity) = crate::device_identity::resolve_runtime_route_identity(
            lookup.mysql,
            plan.owner,
            &plan.device_id,
        )
        .await?
    {
        plan.device_id = identity.runtime_device_id;
    }
    if continuation.is_some()
        && plan.context["dispatch_role"] == "manager"
        && plan.context["dispatch_protocol_version"] != 2
    {
        plan.runtime_selection["group_runner_requirements"] =
            super::super::project::groups::runner_requirements(
                lookup,
                erp,
                &row.cloud_project_id,
                issue,
                &plan.context["collaboration_group"],
                row.assigner_user_id,
                &plan.context["runner_selection"],
                false,
                continuation
                    .as_ref()
                    .map(|source| source.environment_id.as_str()),
            )
            .await?;
    }
    let status = if plan.waiting_runtime {
        "waiting_runtime"
    } else {
        "queued"
    };
    let mut payload = queue::execution_intent(&plan.runtime_selection, &plan.context);
    let mut runtime_device = None;
    if let Some(mut source) = continuation {
        runtime_device = Some(source.device.clone());
        if source.compile_member_profile {
            source.request = profile::build(lookup.mysql, issue, row.id, &plan).await?;
        }
        wegent_project_coordination::project_execution::dispatch::store_profile(
            &mut payload,
            &continued_request(row.id, &source, &plan.context)?,
        );
    } else if !plan.device_id.is_empty() && plan.context["dispatch_protocol_version"] != 2 {
        let existing = row.intent()["runtime_request"].clone();
        let request = if existing.is_object() && !existing.as_object().unwrap().is_empty() {
            existing
        } else {
            profile::build(lookup.mysql, issue, row.id, &plan).await?
        };
        wegent_project_coordination::project_execution::dispatch::store_profile(
            &mut payload,
            &request,
        );
    }
    Ok(Some(Plan {
        owner: plan.owner,
        team: plan.execution_team_id(),
        environment: plan.environment,
        device: plan.device_id,
        status: status.to_owned(),
        payload,
        runtime_device,
    }))
}

struct Continuation {
    owner: i64,
    device: String,
    environment_id: String,
    model: Value,
    task: String,
    request: Value,
    compile_member_profile: bool,
}

async fn continuation(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    row: &Execution,
    source: &Value,
    context: &mut Value,
) -> Result<Option<Continuation>> {
    let mut source = source.clone();
    if let Some(id) = grants::integer(&source["execution_id"]).filter(|id| *id != 0) {
        let original: Execution = lookup
            .mysql
            .fetch_optional(
                format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
                (id,),
            )
            .await?
            .context("The original execution is unavailable")?;
        if original.cloud_project_id != row.cloud_project_id
            || original.loop_item_id != row.loop_item_id
        {
            bail!("The original session belongs to another Issue")
        }
        if original.runtime_device_id.is_empty()
            && matches!(
                original.status.as_str(),
                "queued" | "pending_approval" | "waiting_runtime"
            )
        {
            return Ok(None);
        }
        source["owner_user_id"] = json!(original.executor_owner_user_id);
        source["runtime_device_id"] = json!(original.runtime_device_id);
        source["runtime_request"] = original.intent()["runtime_request"].clone();
        source["runtime_selection"] = original.selection();
    }
    let owner = grants::integer(&source["owner_user_id"]).context("Original owner unavailable")?;
    let device = source["runtime_device_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .context("Original environment unavailable")?;
    let active = crate::device_identity::resolve_owned_device_alias(lookup.mysql, owner, device)
        .await?
        .context("Original environment unavailable")?;
    let binding = active.id.to_string();
    let request = &source["runtime_request"];
    let compile_member_profile = source["compile_member_profile"] == true
        && context["dispatch_kind"] == "collaboration_group"
        && context["dispatch_role"] == "member";
    if !compile_member_profile && request.as_object().is_none_or(serde_json::Map::is_empty) {
        bail!("The original execution configuration is unavailable")
    }
    context["runtime_subject_user_id"] = json!(owner);
    if context["dispatch_kind"] == "collaboration_group"
        && context["dispatch_protocol_version"] != 2
    {
        let id = grants::integer(&context["collaboration_dispatch_execution_id"])
            .context("The collaboration dispatch is unavailable")?;
        let dispatch: Execution = lookup
            .mysql
            .fetch_optional(
                format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
                (id,),
            )
            .await?
            .context("The collaboration dispatch is unavailable")?;
        if dispatch.selection()["executor_kind"] != "collaboration_group_dispatch"
            || dispatch.cloud_project_id != row.cloud_project_id
            || dispatch.loop_item_id != row.loop_item_id
            || dispatch.context()["dispatch_id"] != context["dispatch_id"]
        {
            bail!("The collaboration dispatch is unavailable")
        }
        if !authority::authorized(lookup, &auth_config.jwt_key, &dispatch).await? {
            bail!("The collaboration dispatch authorization was revoked")
        }
    }
    Ok(Some(Continuation {
        owner,
        device: device.to_owned(),
        environment_id: binding,
        model: source["runtime_selection"]["runner_routing"]["model"].clone(),
        task: source["runtime_task_id"]
            .as_str()
            .context("Original session identity unavailable")?
            .to_owned(),
        request: request.clone(),
        compile_member_profile,
    }))
}

fn continued_request(execution_id: i64, source: &Continuation, context: &Value) -> Result<Value> {
    let mut request = source.request.clone();
    // Preserve the materialized model/workspace identity of the original session.
    if context["comment_sha256"].is_null() {
        request["message"] = json!(
            context["comment_prompt"]
                .as_str()
                .filter(|value| !value.is_empty())
                .context("Comment message unavailable")?
        );
    }
    request["newSession"] = json!(false);
    request["deviceId"] = json!(source.device);
    request["taskId"] = json!(source.task);
    request["attachmentIds"] = json!([]);
    request["attachments"] = context.get("attachments").cloned().unwrap_or(json!([]));
    let mut origin = request["origin"].as_object().cloned().unwrap_or_default();
    if let Some(context) = context.as_object() {
        origin.extend(context.clone());
    }
    origin.insert("type".into(), json!("board_comment"));
    origin.insert("executionId".into(), json!(execution_id));
    request["origin"] = json!(origin);
    Ok(request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reply_reuses_the_original_session_and_configuration_with_fresh_comment_input() {
        let source = Continuation {
            owner: 7,
            environment_id: "17".into(),
            model: Value::Null,
            device: "original-device".into(),
            task: "original-task".into(),
            compile_member_profile: false,
            request: json!({"schemaVersion":2,"runtime":"codex","message":"old prompt","newSession":true,
                "modelSelection":{"modelName":"model-a"},"workspacePath":"/project","attachmentIds":[4],
                "origin":{"cloudProjectId":"9","type":"board_task"}}),
        };
        let context = json!({"comment_prompt":"new reply","attachments":[{"id":5}],"comment_trigger_message_id":"comment-1"});
        let request = continued_request(23, &source, &context).unwrap();
        assert_eq!(request["taskId"], "original-task");
        assert_eq!(request["deviceId"], "original-device");
        assert_eq!(request["newSession"], false);
        assert_eq!(request["message"], "new reply");
        assert_eq!(request["modelSelection"]["modelName"], "model-a");
        assert_eq!(request["workspacePath"], "/project");
        assert_eq!(request["attachmentIds"], json!([]));
        assert_eq!(request["attachments"], json!([{"id":5}]));
        assert_eq!(request["origin"]["cloudProjectId"], "9");
        assert_eq!(request["origin"]["executionId"], 23);
        assert_eq!(request["origin"]["type"], "board_comment");
    }
}
