// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::background_jobs::robot::QueueContext;
use crate::task_store::TaskStore;
use crate::user_reader::UserByIdReader;
use std::sync::Arc;
use wegent_identity::{
    auth::session_auth_error,
    flexible_auth::{TransactionFlexibleUser, flexible_user_in_transaction},
};
use wegent_project_coordination::project_group_access::{
    authorize_snapshot_on, authorized_definition_on,
};

mod activity;

pub(super) struct Command {
    dispatch: String,
    agent: Option<String>,
    runtime: Option<String>,
    turn: Option<String>,
    round: Option<String>,
    runner: Value,
    pub(super) comment_event: bool,
    execution: Option<crate::issue_assignment::Manager>,
    shared: Option<crate::background_jobs::project::runtime_rpc::SharedTask>,
}

fn signed_manager_dispatch(signed: Option<&crate::issue_assignment::Manager>, id: i64) -> bool {
    signed.is_some_and(|s| s.execution == id && s.task == Some(0) && s.batch == Some(0))
}

#[test]
fn only_the_bound_device_manager_can_use_the_dispatch_actor() {
    let mut signed = crate::issue_assignment::Manager {
        execution: 17,
        task: Some(0),
        batch: Some(0),
    };
    assert!(signed_manager_dispatch(Some(&signed), 17));
    assert!(!signed_manager_dispatch(None, 17));
    assert!(!signed_manager_dispatch(Some(&signed), 18));
    signed.task = Some(1);
    assert!(!signed_manager_dispatch(Some(&signed), 17));
    signed.task = Some(0);
    signed.batch = Some(1);
    assert!(!signed_manager_dispatch(Some(&signed), 17));
}

fn normalize(body: &mut Value) -> Result<(), Error> {
    let map = body
        .as_object_mut()
        .ok_or_else(|| invalid("Invalid request"))?;
    for (key, alias) in [
        ("loop_item_id", "loopItemId"),
        ("dispatch_id", "dispatchId"),
        ("round_id", "roundId"),
        ("manager_agent_id", "managerAgentId"),
        ("manager_runtime_task_id", "managerRuntimeTaskId"),
        ("manager_turn_id", "managerTurnId"),
        ("runner_selection", "runnerSelection"),
        ("target_status", "targetStatus"),
        ("idempotency_key", "idempotencyKey"),
        ("runtime_device_id", "runtimeDeviceId"),
        ("runtime_task_id", "runtimeTaskId"),
        ("assignment_id", "assignmentId"),
        ("refresh_runtime_profiles", "refreshRuntimeProfiles"),
    ] {
        if let Some(value) = map.remove(alias) {
            map.insert(key.into(), value);
        }
    }
    Ok(())
}
fn field<'a>(body: &'a Value, key: &str, max: usize) -> Result<&'a str, Error> {
    body[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= max)
        .ok_or_else(|| invalid(&format!("Invalid {key}")))
}
fn optional(body: &Value, key: &str, max: usize) -> Result<Option<String>, Error> {
    if body[key].is_null() {
        Ok(None)
    } else {
        field(body, key, max).map(|s| Some(s.to_owned()))
    }
}

async fn submit(
    queue: &QueueContext,
    resources: AdmissionResources<'_>,
    project: i64,
    principal: TransactionFlexibleUser,
    header: Option<&str>,
    mut body: Value,
    batch: bool,
) -> Result<Value, Error> {
    normalize(&mut body)?;
    let key = field(&body, "loop_item_id", 64)?.to_owned();
    let agent = optional(&body, "manager_agent_id", 128)?;
    let identity = authorization::identity(resources.auth, header);
    if agent.is_none() && !matches!(principal, TransactionFlexibleUser::Session(_)) {
        return Err(Error::forbidden(
            "Human coordination requires the leader's signed-in session",
        ));
    }
    if !body["runner_selection"].is_null() {
        wegent_project_coordination::cloud_projects::normalize_runner_selection(
            &mut body["runner_selection"],
            "runnerSelection",
        )?;
    }
    let command = Command {
        dispatch: field(&body, "dispatch_id", 255)?.into(),
        agent,
        runtime: optional(&body, "manager_runtime_task_id", 255)?,
        turn: optional(
            &body,
            "manager_turn_id",
            crate::project_activity_comments::MANAGER_TURN_LIMIT,
        )?,
        round: optional(&body, "round_id", 128)?,
        runner: body["runner_selection"].clone(),
        shared: identity
            .as_ref()
            .filter(|id| id.project_group_execution && id.task_id == 0 && id.subtask_id == 0)
            .and_then(|id| id.shared_task.clone()),
        comment_event: identity.as_ref().is_some_and(|v| v.manager_comment_event),
        execution: identity.as_ref().and_then(|v| {
            v.device_manager_execution_id
                .map(|execution| crate::issue_assignment::Manager {
                    execution,
                    task: Some(v.task_id),
                    batch: Some(v.subtask_id),
                })
        }),
    };
    let name = if batch {
        body["plan"] = json!({"round_id":command.round,"items":body["items"].take()});
        "submit_workflow_plan"
    } else {
        field(&body, "idempotency_key", 255)?;
        field(&body, "reason", 2000)?;
        if !matches!(
            body["target_status"].as_str(),
            Some("inbox" | "pending" | "in_progress" | "in_review" | "completed")
        ) || body
            .get("comment")
            .is_some_and(|c| c.as_str().is_none_or(|v| v.chars().count() > 100000))
        {
            return Err(invalid("Invalid decision"));
        }
        "update_issue_status"
    };
    let managed = if let Some(identity) = identity.as_ref().filter(|v| v.task_id > 0) {
        let mut context =
            authorization::resolve(&queue.mysql, resources.task_store, identity, true)
                .await
                .map_err(|_| denied())?;
        context.task_id = Some(identity.task_id);
        context.subtask_id = Some(identity.subtask_id);
        if context.labels["dispatchId"] != command.dispatch
            || context.labels["managerAgentId"].as_str() != command.agent.as_deref()
            || context
                .board_scope
                .as_ref()
                .is_none_or(|s| s["item_id"] != key || s["dispatch_role"] != "manager")
        {
            return Err(denied());
        }
        Some(context)
    } else {
        None
    };
    let (result, effects) = run_with_options(
        &queue.mysql,
        store::automation_write_options(),
        async move |tx| {
            let actor = flexible_user_in_transaction(tx, principal)
                .await
                .map_err(session_auth_error)?;
            if command.shared.is_some() && identity.as_ref().is_none_or(|id| id.user_id != actor.id)
            {
                return Err(denied());
            }
            let board = Board {
                lookup: queue.resource_lookup(),
                actor: &actor,
                project,
            };
            let source = managed
                .as_ref()
                .map(Source::Managed)
                .unwrap_or(Source::Http(&command));
            Box::pin(admit(tx, &board, &resources, source, name, &body, &key)).await
        },
        Error::internal,
    )
    .await?;
    effects.publish(queue, project).await;
    Ok(if batch {
        result
    } else {
        json!({"item":result,"comment":null})
    })
}

pub(super) async fn authorize_http(
    tx: &mut Tx,
    board: &Board<'_>,
    user_reader: &Arc<dyn UserByIdReader>,
    issue: &store::Node,
    cmd: &Command,
) -> Result<Manager, Error> {
    let user = board.actor;
    if current_dispatch_id(&issue.metadata.0).as_deref() != Some(&cmd.dispatch) {
        return Err(denied());
    }
    let dispatch = cmd.dispatch.clone();
    let Some(agent) = cmd.agent.as_ref() else {
        let group = issue.metadata.0["collaboration_group"].clone();
        let current = authorized_definition_on(
            &mut &mut *tx,
            &issue.cloud_project_id,
            &member_id(&group),
            user.id.into(),
        )
        .await
        .map_err(|_| denied())?;
        if current["leader"]["kind"] != "human"
            || member_id(&current["leader"]) != user.id.to_string()
        {
            return Err(denied());
        }
        if !board
            .read(tx, user_reader, &issue.id)
            .await?
            .can_view_detail
        {
            return Err(denied());
        }
        let turn = cmd.round.clone().ok_or_else(|| invalid("Missing round"))?;
        return Ok(Manager {
            agent: user.id.to_string(),
            name: user.user_name.clone(),
            dispatch,
            group,
            execution: 0,
            device: None,
            intent: json!({"origin_context":{"dispatch_protocol_version":2,"runner_selection":cmd.runner}}),
            first: turn.clone(),
            has_device_turn: false,
            turn,
            live: true,
        });
    };
    // A comment continuation signs its child execution and carries a turn.
    let signed_manager = cmd
        .shared
        .as_ref()
        .filter(|_| cmd.turn.is_none() && !cmd.comment_event)
        .map(|binding| binding.id);
    let (row, lease_current) = dispatch_execution(tx, issue, &dispatch, signed_manager).await?;
    let intent = row.intent();
    let context = &intent["origin_context"];
    let reply = cmd
        .execution
        .as_ref()
        .filter(|signed| signed.execution != row.id);
    let signed_dispatch = signed_manager_dispatch(cmd.execution.as_ref(), row.id);
    let principal_matches = match &cmd.shared {
        Some(binding) => {
            signed_dispatch
                && context["dispatch_protocol_version"] == 2
                && context["dispatch_role"] == "manager"
                && binding.current(&row, &intent, user.id)
                && lease_current
        }
        None => {
            let owner = row.executor_owner_user_id;
            owner == i64::from(user.id)
                && (!signed_dispatch
                    || crate::background_jobs::project::runtime_rpc::dispatch_actor(
                        &row, &intent, owner,
                    ) == owner)
        }
    };
    if row.agent_id != *agent
        || (reply.is_none() && !principal_matches)
        || row.execution_environment == "wegent"
        || context["manager_agent_id"] != *agent
        || !robot::authority::authorized_on(board.lookup, tx, &row, issue)
            .await
            .map_err(internal)?
    {
        return Err(denied());
    }
    let group = context["collaboration_group"].clone();
    // authorized_on has just checked this exact group and assigner. A v2
    // member checks the coordination root instead, so also check its snapshot.
    if !group.is_object() {
        return Err(denied());
    }
    if context["dispatch_protocol_version"] == 2 && context["dispatch_role"] == "member" {
        authorize_snapshot_on(
            &mut &mut *tx,
            &issue.cloud_project_id,
            &group,
            row.assigner_user_id,
        )
        .await
        .map_err(|_| denied())?;
    }
    let runtime = cmd.runtime.as_ref().ok_or_else(denied)?;
    // The dispatch holds the parent task. The executor runs its first
    // manager turn in the child conversation bound at claim time.
    if row.runtime_task_id.is_empty() || row.runtime_device_id.is_empty() || runtime.is_empty() {
        return Err(denied());
    }
    let conversation_device = if runtime == &row.conversation_id_for(&intent) {
        row.runtime_device_id.clone()
    } else {
        // A resumed turn can use a different alias of the same device. Keep the
        // device/task pair verified together by the assignment-status handler.
        let (device,): (String,) = tx.fetch_optional(
            format!("SELECT runtime_device_id FROM project_chat_messages \
                     WHERE project_id=? AND task_id=? AND agent_id=? AND runtime_task_id=? \
                     AND metadata->>'$.dispatch_id'=? AND metadata->>'$.activity_type'='manager_execution' \
                     AND status IN ('pending','streaming') AND {} ORDER BY id DESC LIMIT 1 FOR UPDATE", store::LIVE),
            (issue.cloud_project_id.as_str(), issue.id.as_str(), agent.as_str(), runtime.as_str(), dispatch.as_str()),
        ).await.map_err(internal)?.ok_or_else(denied)?;
        device
    };
    let reply = match reply {
        Some(signed) => Some(DecisionReply {
            execution: signed.execution,
            comment: Box::pin(signed.decision_trigger(
                tx,
                board,
                &row,
                issue,
                (&conversation_device, runtime),
                (cmd.turn.as_deref().ok_or_else(denied)?, cmd.comment_event),
            ))
            .await?
            .0,
        }),
        None => {
            crate::issue_assignment::require_dispatch_devices(
                tx,
                board.lookup.mysql,
                &row,
                &[&conversation_device],
            )
            .await?;
            None
        }
    };
    let member = store::get_on(&mut &mut *tx, "chat_agent", agent)
        .await
        .map_err(internal)?
        .filter(|node| node.cloud_project_id == issue.cloud_project_id && node.status == "active")
        .ok_or_else(denied)?;
    Ok(Manager {
        agent: agent.clone(),
        name: if member.title.is_empty() {
            member.name
        } else {
            member.title
        },
        dispatch,
        group,
        execution: row.id,
        intent,
        turn: runtime.clone(),
        first: cmd.turn.clone().unwrap_or_else(|| runtime.clone()),
        has_device_turn: cmd.turn.is_some(),
        live: matches!(row.status.as_str(), "claimed" | "running" | "completed"),
        device: Some(Box::new(DeviceManager {
            conversation_device,
            signed_dispatch,
            dispatch: row,
            reply,
        })),
    })
}
#[brz_http_server::post("/api/v1/cloud-projects/:project_id/executions/batch")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn submit_batch(
    #[inject(execution_queue)] queue: &QueueContext,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(oidc_config)] oidc_config: &crate::config::OidcConfig,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    project_id: i64,
    #[auth] user: TransactionFlexibleUser,
    #[header("authorization")] header: Option<&str>,
    body: Value,
) -> Result<Value, Error> {
    submit(
        queue,
        AdmissionResources {
            user_reader,
            task_store,
            auth: &queue.auth,
            erp: &queue.erp,
            frontend_url: &oidc_config.frontend_url,
            attachment_http,
        },
        project_id,
        user,
        header,
        body,
        true,
    )
    .await
}
#[brz_http_server::post("/api/v1/cloud-projects/:project_id/executions/manager-decision")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn submit_manager_decision(
    #[inject(execution_queue)] queue: &QueueContext,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(oidc_config)] oidc_config: &crate::config::OidcConfig,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    project_id: i64,
    #[auth] user: TransactionFlexibleUser,
    #[header("authorization")] header: Option<&str>,
    body: Value,
) -> Result<Value, Error> {
    submit(
        queue,
        AdmissionResources {
            user_reader,
            task_store,
            auth: &queue.auth,
            erp: &queue.erp,
            frontend_url: &oidc_config.frontend_url,
            attachment_http,
        },
        project_id,
        user,
        header,
        body,
        false,
    )
    .await
}
