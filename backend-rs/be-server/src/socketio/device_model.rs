// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Authorize a single inference on the gateway's existing transaction.
//! The device authenticates the connection, never the model's beneficiary.

pub(super) mod turn;
pub(super) use turn::turn;

use super::device_pull_claim::claim_error;
use anyhow::{Context, Result, ensure};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction, MysqlTransactionService};
use serde_json::Value;
use wegent_identity::runtime_model_auth::{DeviceExecution, DeviceModelBinding};
use wegent_project_coordination::{
    loop_item_executions::agent_offer,
    project_authority as authority,
    project_device_access::{DeviceAccess, personal_owner},
    project_execution::runtime_selection,
    project_group_access as groups, project_store as store,
};

#[derive(Clone, Copy)]
enum Purpose<'a> {
    ManagerOpen,
    Inference,
    Personal(&'a str),
}

pub(crate) fn check<'a>(
    tx: &'a mut MysqlTransactionService,
    binding: &'a DeviceModelBinding,
    redis: Option<&'a brz_redis::RedisService>,
    personal_task: Option<&'a str>,
) -> crate::llm_proxy::IssueGrantCheck<'a> {
    Box::pin(async move {
        let purpose = personal_task.map_or(Purpose::Inference, Purpose::Personal);
        if let Some(turn) = &binding.execution.turn {
            if personal_task.is_some() {
                return Ok(false);
            }
            let Some(redis) = redis else {
                return Ok(false);
            };
            if !turn::live(redis, &binding.execution, turn)
                .await
                .map_err(claim_error)?
            {
                return Ok(false);
            }
        }
        match require(tx, binding, purpose).await {
            Ok(()) => Ok(true),
            Err(error) if wegent_project_execution::authority::infrastructure(&error) => {
                Err(claim_error(error))
            }
            Err(_) => Ok(false),
        }
    })
}

#[derive(FromMysqlRow)]
struct Claim {
    assigner_user_id: i64,
    agent_id: String,
    team_id: i64,
    automatic: bool,
    status: String,
    execution_payload: Json<Value>,
}

async fn require(
    tx: &mut MysqlTransactionService,
    binding: &DeviceModelBinding,
    purpose: Purpose<'_>,
) -> Result<()> {
    let run = &binding.execution;
    let manual = matches!(purpose, Purpose::Personal(_));
    let opening = matches!(purpose, Purpose::ManagerOpen);
    // Unpack the single TEXT intent once. Keep prompts, profiles, replies and
    // the group snapshot on the server, including for legacy flat selections.
    let row:Claim = tx.fetch_optional(
        "SELECT assigner_user_id,COALESCE(agent_id,'') AS agent_id,COALESCE(team_id,0) AS team_id,
            COALESCE(automation_run_id,'')<>'' AS automatic,status,
            JSON_OBJECT(
                'model_claim',doc->'$.model_claim',
                'model_coordinator',doc->'$.model_coordinator',
                'origin_context',JSON_OBJECT(
                    'dispatch_kind',ctx->'$.dispatch_kind','dispatch_role',ctx->'$.dispatch_role',
                    'dispatch_id',ctx->'$.dispatch_id','dispatch_protocol_version',ctx->'$.dispatch_protocol_version',
                    'comment_continue_task_id',ctx->'$.comment_continue_task_id',
                    'collaboration_dispatch_execution_id',ctx->'$.collaboration_dispatch_execution_id',
                    'assignment_key',ctx->'$.assignment_key','run_id',ctx->'$.run_id',
                    'collaboration_group_id',ctx->'$.collaboration_group_id',
                    'collaboration_group',IF(JSON_TYPE(ctx->'$.collaboration_group')='OBJECT',
                        JSON_OBJECT('id',ctx->'$.collaboration_group.id'),ctx->'$.collaboration_group'),
                    'project_coordination',ctx->'$.project_coordination'),
                'runtime_selection',IF(JSON_TYPE(sel)='OBJECT',
                    JSON_OBJECT('executor_kind',sel->'$.executor_kind','runner_routing',sel->'$.runner_routing',
                        'group_runner_requirements',sel->'$.group_runner_requirements'),
                    JSON_OBJECT('executor_kind',doc->'$.executor_kind','runner_routing',doc->'$.runner_routing',
                        'group_runner_requirements',doc->'$.group_runner_requirements'))
            ) AS execution_payload
         FROM loop_item_executions JOIN JSON_TABLE(execution_payload,'$' COLUMNS(
             doc JSON PATH '$',ctx JSON PATH '$.origin_context',sel JSON PATH '$.runtime_selection'
         )) AS payload
         WHERE id=? AND executor_owner_user_id=?
            AND (JSON_CONTAINS_PATH(ctx,'one','$.project_coordination') IS NOT TRUE
                 OR JSON_TYPE(ctx->'$.project_coordination')='OBJECT')
            AND BINARY runtime_device_id=? AND BINARY runtime_task_id=?
            AND BINARY cloud_project_id=? AND BINARY loop_item_id=?
            AND (status IN ('running','claimed','completed') OR (status='failed' AND ?))
            AND (BINARY runtime_instance_id=? OR ?)",
        (run.id, run.owner, run.device.as_str(), run.task.as_str(),run.project.as_str(),run.issue.as_str(),manual,run.instance.as_str(),run.resume.is_some() || manual),
    ).await?.context("Inactive execution")?;
    let intent = &row.execution_payload.0;
    ensure!(intent["model_claim"] == run.claim);
    let context = &intent["origin_context"];
    let route = &runtime_selection(intent)["runner_routing"];
    let manager_reply = context["dispatch_protocol_version"] == 2
        && context["dispatch_role"] == "manager"
        && context["comment_continue_task_id"]
            .as_str()
            .is_some_and(|v| !v.is_empty());
    let actor = if manager_reply || route.is_object() || !context["project_coordination"].is_null()
    {
        row.assigner_user_id
    } else {
        run.owner
    };
    ensure!(actor == run.actor);
    // The original claim may open a manager turn or constrain a personal
    // follow-up. Only the live turn can authorize automatic manager inference.
    let manager = context["dispatch_role"] == "manager"
        || runtime_selection(intent)["executor_kind"] == "collaboration_group_dispatch";
    if matches!(purpose, Purpose::Inference) {
        ensure!(manager == run.turn.is_some());
    }
    let requested_task = match purpose {
        Purpose::Personal(task) => Some(task),
        _ => run.turn.as_ref().map(|turn| turn.task.as_str()),
    };
    if let Some(requested) = requested_task {
        ensure!(context["dispatch_kind"] == "collaboration_group");
        ensure!(manual || manager);
        let task = match &run.resume {
            Some(activity) => activity.task.clone(),
            None if manager && !manager_reply => format!("{}-manager-initial", run.task),
            None => run.task.clone(),
        };
        ensure!(requested == task);
    }
    if manual {
        // Direct conversations must still match the live assignment.
        ensure!(
            context["dispatch_protocol_version"] == 2
                || context["comment_continue_task_id"].is_string()
        );
    } else if let Some(activity) = &run.resume {
        let root = if manager_reply {
            authority::integer(&context["collaboration_dispatch_execution_id"])
                .context("Missing dispatch")?
        } else {
            run.id
        };
        if !resume_active(tx, run, &row.agent_id, root, activity).await? {
            ensure!(
                matches!(purpose, Purpose::Inference)
                    && turn::finishing(tx, run, root, context).await?
            );
        }
    } else {
        ensure!(
            matches!(row.status.as_str(), "claimed" | "running")
                || (!opening
                    && row.status == "completed"
                    && turn::finishing(tx, run, run.id, context).await?)
        );
    }
    let mut query = &mut *tx;
    let access =
        authority::execution_access_on(&mut query, &run.project, row.assigner_user_id).await?;
    let owner = (manual && run.owner != row.assigner_user_id).then_some(run.owner);
    let metadata = authority::execution_issue_metadata_on(
        &mut query,
        &access,
        &run.issue,
        row.assigner_user_id,
        owner,
    )
    .await?;
    if context["dispatch_kind"] == "collaboration_group"
        && (context["dispatch_protocol_version"] == 2
            || context["comment_continue_task_id"].is_string())
    {
        ensure!(groups::current_dispatch(&metadata, context));
        let group =
            authority::integer(&metadata["collaboration_group"]["id"]).context("Missing group")?;
        groups::require_group_grant_on(&mut query, &access, group).await?;
    }
    if let Some(coordination) = context.get("project_coordination").filter(|v| !v.is_null()) {
        let record = intent["model_coordinator"]
            .as_i64()
            .context("Missing coordination device")?;
        wegent_project_execution::binding::require_claimed_device_on(
            &mut query,
            &access.project,
            row.assigner_user_id,
            coordination,
            record,
        )
        .await?;
    }
    require_resources(tx, binding, &row, &access, route).await
}

async fn require_resources(
    tx: &mut MysqlTransactionService,
    binding: &DeviceModelBinding,
    row: &Claim,
    access: &authority::ProjectAccess,
    route: &Value,
) -> Result<()> {
    let run = &binding.execution;
    let mut query = &mut *tx;
    let agent = if row.agent_id.is_empty() {
        None
    } else {
        authority::agent_execution_on(
            &mut query,
            &run.project,
            access.workspace_id,
            &row.agent_id,
            row.assigner_user_id,
        )
        .await?
    };
    if let Some(agent) = &agent {
        ensure!(
            row.team_id == 0
                || authority::integer(&agent.metadata["wegent_team_id"]) == Some(row.team_id)
        );
    } else if row.team_id != 0 || !row.agent_id.is_empty() {
        let team = if row.agent_id.is_empty() {
            row.team_id
        } else {
            row.agent_id.parse()?
        };
        authority::team_execution_on(&mut query, &run.project, access.workspace_id, team).await?;
    }
    let offers = agent_offer::checked_on(&mut query, &run.project, &row.agent_id, route)
        .await?
        .context("Offer revoked")?;
    ensure!(offers.model.as_ref().map(|m| m.grant) == binding.project_model_grant);
    ensure!(offers.model_user(run.actor) == i64::from(binding.model_user_id));
    if let Some(model) = offers.model {
        ensure!(model.resource == binding.model_kind_id)
    }
    let runner: crate::device_identity::DeviceKindRow = tx
        .fetch_optional(
            "SELECT id AS kinds_id,name AS kinds_name,
        JSON_OBJECT('spec',JSON_OBJECT('deviceType',json->'$.spec.deviceType',
        'runtimeInstanceId',json->'$.spec.runtimeInstanceId','deviceId',json->'$.spec.deviceId',
        'appDeviceId',json->'$.spec.appDeviceId','workspaceOwnerId',json->'$.spec.workspaceOwnerId',
        'cloudConfig',JSON_OBJECT('deviceId',json->'$.spec.cloudConfig.deviceId'))) AS kinds_json FROM kinds
        WHERE id=? AND user_id=? AND kind='Device' AND is_active=TRUE",
            (run.runner, run.owner),
        )
        .await?
        .context("Runner unavailable")?;
    ensure!(
        runner.json["spec"]["runtimeInstanceId"] == run.instance
            && crate::device_identity::device_identity_ids(&runner).contains(&run.device)
    );
    if let Some(device) = offers.device {
        ensure!(device.resource == runner.id && i64::from(device.owner) == run.owner);
    } else {
        let mut query = &mut *tx;
        let intent = &row.execution_payload.0;
        let manual = DeviceAccess {
            actor: row.assigner_user_id,
            automatic: row.automatic || authority::truthy(&intent["origin_context"]["run_id"]),
            selection: runtime_selection(intent),
        };
        ensure!(
            manual.permits_owner(personal_owner(run.owner, &runner.json), runner.id)
                || authority::execution_device_on(
                    &mut query,
                    access,
                    &row.agent_id,
                    agent.as_ref(),
                    runner.id
                )
                .await?
        );
    }
    Ok(())
}

// A completed reply can supply a profile only for a registered active round.
// The original manager must still own the live root execution.
async fn resume_active(
    tx: &mut MysqlTransactionService,
    run: &DeviceExecution,
    agent: &str,
    root: i64,
    activity: &wegent_identity::runtime_model_auth::ManagerActivity,
) -> Result<bool> {
    let active: Option<(i64,)> = tx.fetch_optional(
        format!("SELECT id FROM project_chat_messages WHERE message_id=? AND project_id=? AND task_id=?
            AND agent_id=? AND runtime_task_id=? AND sender_type='agent' AND status IN ('pending','streaming') AND {}
            AND EXISTS (SELECT 1 FROM loop_item_executions e WHERE e.id=? AND e.loop_item_id=project_chat_messages.task_id
            AND e.cloud_project_id=project_chat_messages.project_id AND e.agent_id=project_chat_messages.agent_id
            AND e.status IN ('claimed','running') AND e.executor_owner_user_id=? AND BINARY e.runtime_device_id=?)",store::LIVE),
        (activity.message.as_str(), run.project.as_str(),run.issue.as_str(),agent,activity.task.as_str(),root,run.owner,run.device.as_str()),
    ).await?;
    Ok(active.is_some())
}
