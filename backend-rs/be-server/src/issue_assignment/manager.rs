// SPDX-License-Identifier: Apache-2.0

//! A signed device manager may hand off to another agent in the same Issue.
//! The group snapshot is trustworthy only after locking the Issue and rechecking grants.
use super::*;
use crate::background_jobs::{
    project::agents,
    robot::{authority, projection},
};
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use brz_mysql::MysqlService;
use brz_mysql::{MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::json;
use std::sync::Arc;
use wegent_project_coordination::{
    loop_item_executions::TransactionView,
    project_chat_message::Message,
    project_execution::{COLUMNS, Execution},
    project_group_access::{coordination_key, current_dispatch, member_id},
};

pub(crate) struct Manager {
    pub execution: i64,
    pub task: Option<i64>,
    pub batch: Option<i64>,
}

pub(super) struct Handoff {
    dispatch: Execution,
    root: Option<i64>,
}

fn denied() -> FastApiError {
    FastApiError::forbidden("Manager dispatch is no longer current")
}

fn choices(intent: &Value, id: &str, config: &Value) -> Option<Value> {
    let policy = &config["execution_policy"];
    if !policy.is_object() {
        return None;
    }
    let requested = &intent["origin_context"]["runner_selection"];
    let runtime = &intent["runtime_selection"];
    let route = &runtime["runner_routing"];
    let mut result = json!({});
    if let Some(recovery) = requested.get("recovery_from_environment_id") {
        result["recovery_from_environment_id"] = recovery.clone()
    }
    let resolved = runtime["resolved_environment_id"]
        .as_i64()
        .filter(|id| *id > 0)
        .map(|id| id.to_string())
        .or_else(|| {
            runtime["resolved_environment_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });
    let use_runtime = resolved.is_some() && route.as_object().is_some_and(|m| !m.is_empty());
    if policy["mode"] == "user_select" {
        let selected = &requested["execution_policy"];
        if use_runtime && (selected["mode"].is_null() || selected["mode"] == "user_select") {
            result["execution_policy"] = json!({"mode":"fixed","environment_id":resolved});
        } else if !selected.is_null() {
            result["execution_policy"] = selected.clone()
        }
    }
    if config["model_policy"]["mode"] == "user_select" {
        let member = &runtime["group_runner_requirements"][id];
        let route = if member.as_object().is_some_and(|m| !m.is_empty()) {
            member
        } else {
            route
        };
        if !requested["model"].is_null() {
            result["model"] = requested["model"].clone()
        } else if use_runtime
            && route["model"].is_object()
            && route["model"]["runtime"] == config["runtime"]
        {
            result["model"] = route["model"].clone();
        }
    }
    (result != json!({})).then_some(result)
}

/// Resolve device aliases once for both the resumed session and the signed reply.
pub(crate) async fn require_dispatch_devices(
    tx: &mut Tx,
    mysql: &MysqlService,
    dispatch: &Execution,
    devices: &[&str],
) -> Result<(), FastApiError> {
    if devices.iter().all(|id| *id == dispatch.runtime_device_id) {
        return Ok(());
    }
    let aliases = wegent_device_identity::owned_device_identity_ids(
        &TransactionView::new(tx, mysql),
        dispatch.executor_owner_user_id,
        &dispatch.runtime_device_id,
    )
    .await
    .map_err(assignment_write_error)?;
    if devices
        .iter()
        .any(|id| !aliases.iter().any(|alias| alias == *id))
    {
        return Err(denied());
    }
    Ok(())
}

impl Manager {
    #[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
    pub(super) async fn prepare(
        &self,
        tx: &mut Tx,
        lookup: ResourceLookup<'_>,
        erp: &Arc<dyn ErpProvider + Send + Sync>,
        user: i32,
        project: Option<i64>,
        issue: &str,
        input: &mut AssignmentInput,
    ) -> Result<Option<Handoff>, FastApiError> {
        let project = project.ok_or_else(denied)?.to_string();
        let source: Option<Execution> = tx
            .fetch_optional(
                format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
                (self.execution,),
            )
            .await
            .map_err(assignment_write_error)?;
        let Some(source) =
            source.filter(|v| v.cloud_project_id == project && v.loop_item_id == issue)
        else {
            return Ok(None);
        };
        let parent = source.context()["collaboration_dispatch_execution_id"].as_i64();
        let item = store::locked(tx, "task", issue)
            .await
            .map_err(assignment_write_error)?
            .filter(|v| v.cloud_project_id == project)
            .ok_or_else(denied)?;
        let dispatch: Execution = tx
            .fetch_optional::<_, _, Execution>(
                format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),
                (parent.unwrap_or(self.execution),),
            )
            .await
            .map_err(assignment_write_error)?
            .filter(|v| v.cloud_project_id == project && v.loop_item_id == issue)
            .ok_or_else(denied)?;
        let origin = dispatch.context();
        if origin["dispatch_protocol_version"] != 2 {
            return Ok(None);
        }
        if dispatch.selection()["executor_kind"] != "collaboration_group_dispatch"
            || !current_dispatch(&item.metadata.0, &origin)
            || !authority::authorized_on(lookup, tx, &dispatch, &item)
                .await
                .map_err(|_| FastApiError::internal())?
        {
            return Err(denied());
        }
        let dispatch_id = origin["dispatch_id"].as_str().ok_or_else(denied)?;
        let key = coordination_key("issue_coordination", &[&project, issue, dispatch_id]);
        let root: Option<Message> = tx
            .fetch_optional(
                "SELECT * FROM project_chat_messages WHERE message_id=? FOR UPDATE",
                (key,),
            )
            .await
            .map_err(assignment_write_error)?;
        if root.as_ref().is_some_and(|r| {
            let meta = &r.metadata.0;
            meta["pending_reply"].is_object()
                || (meta["manager_answer"].is_object()
                    && (meta["manager_answer"]["execution_id"] != self.execution
                        || meta["manager_reply_execution_id"] != self.execution
                        || !matches!(dispatch.status.as_str(), "claimed" | "running")
                        || matches!(item.status.as_str(), "completed" | "cancelled")))
        }) {
            return Err(denied());
        }
        if self.execution == dispatch.id {
            if dispatch.executor_owner_user_id != i64::from(user)
                || !matches!(dispatch.status.as_str(), "claimed" | "running")
                || root.as_ref().is_some_and(|r| {
                    r.status != "active" || !r.metadata.0["manager_reply_execution_id"].is_null()
                })
            {
                return Err(denied());
            }
        } else {
            Box::pin(self.require_reply(
                tx,
                lookup,
                &dispatch,
                &item,
                root.as_ref().ok_or_else(denied)?,
                i64::from(user),
            ))
            .await?;
        }
        if let Some(agent) = store::get_on(&mut &mut *tx, "chat_agent", &input.assignee_id)
            .await
            .map_err(assignment_write_error)?
            && agent.cloud_project_id == project
            && origin["collaboration_group"]["members"]
                .as_array()
                .is_some_and(|members| {
                    members.iter().any(|m| {
                        let id = member_id(m);
                        m["kind"] == "agent"
                            && !id.is_empty()
                            && (id == agent.id
                                || id
                                    == crate::json_compat::python_str(
                                        &agent.metadata.0["wegent_team_id"],
                                    ))
                    })
                })
        {
            let config = agents::compile(lookup, erp.as_ref(), &agent, i64::from(user))
                .await
                .map_err(|_| FastApiError::internal())?;
            input.runner_selection = choices(&dispatch.intent(), &agent.id, &config);
        }
        Ok(
            (parent.is_none() && dispatch.execution_environment != "wegent").then(|| Handoff {
                dispatch,
                root: root.map(|r| r.id),
            }),
        )
    }

    async fn authorized_reply(
        &self,
        tx: &mut Tx,
        lookup: ResourceLookup<'_>,
        dispatch: &Execution,
        issue: &store::Node,
        user: i64,
        device: &str,
    ) -> Result<(Execution, String), FastApiError> {
        use crate::socketio::device_pull_claim::{QUEUE_EXECUTION_COLUMNS, QueueExecutionRow};
        if self.task != Some(0) || dispatch.execution_environment == "wegent" {
            return Err(denied());
        }
        let queued: QueueExecutionRow = tx
            .fetch_optional(
                format!("SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),
                (self.execution,),
            )
            .await
            .map_err(assignment_write_error)?.ok_or_else(denied)?;
        let reply = queued.execution;
        let parent = dispatch.context();
        let origin = reply.context();
        let trigger = origin["comment_trigger_message_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(denied)?;
        if parent["dispatch_protocol_version"] != 2
            || reply.cloud_project_id != dispatch.cloud_project_id
            || reply.loop_item_id != dispatch.loop_item_id
            || parent["manager_agent_id"] != reply.agent_id
            || reply.executor_owner_user_id != dispatch.executor_owner_user_id
            || reply.assigner_user_id != user
            || reply.runtime_device_id.is_empty()
            || dispatch.runtime_device_id.is_empty()
            || origin["dispatch_role"] != "manager"
            || origin["collaboration_dispatch_execution_id"] != dispatch.id
            || origin["dispatch_id"] != parent["dispatch_id"]
            || origin["comment_user_id"] != user
            || reply.runtime_task_id.is_empty()
            || origin["comment_continue_task_id"] != reply.runtime_task_id
            || queued.execution_scope != format!("comment:{trigger}")
            || !authority::authorized_on(lookup, tx, &reply, issue)
                .await
                .map_err(|_| FastApiError::internal())?
        {
            return Err(denied());
        }
        require_dispatch_devices(
            tx,
            lookup.mysql,
            dispatch,
            &[device, &reply.runtime_device_id],
        )
        .await?;
        Ok((reply, trigger.to_owned()))
    }

    /// A signed comment continuation runs as the commenter, on the original
    /// manager's device. After completion only a separately signed event can
    /// reach the locked wait check in workflow admission.
    pub(crate) async fn decision_trigger(
        &self,
        tx: &mut Tx,
        board: &board::Board<'_>,
        dispatch: &Execution,
        issue: &store::Node,
        session: (&str, &str),
        decision: (&str, bool),
    ) -> Result<(i64, Option<String>), FastApiError> {
        let batch_id = self.batch.filter(|id| *id >= 0).ok_or_else(denied)?;
        let (device, runtime) = session;
        let user = i64::from(board.actor.id);
        let (reply, trigger) = self
            .authorized_reply(tx, board.lookup, dispatch, issue, user, device)
            .await?;
        let resumed_round = if batch_id > 0 {
            // A refreshed token names the exact finished investigation and reply.
            let parent = dispatch.context();
            let dispatch_id = parent["dispatch_id"].as_str().ok_or_else(denied)?;
            let key = coordination_key(
                "issue_coordination",
                &[
                    &dispatch.cloud_project_id,
                    &dispatch.loop_item_id,
                    dispatch_id,
                ],
            );
            let active:Option<(String,)> = tx.fetch_optional(
                "SELECT b.metadata->>'$.coordination_round_id' FROM project_chat_messages b
                 JOIN project_chat_messages r ON r.message_id=? AND r.message_type='coordination'
                 WHERE b.id=? AND b.project_id=? AND b.task_id=? AND b.agent_id=?
                 AND r.status='active' AND r.metadata->>'$.last_batch'=b.message_id
                 AND (r.metadata->'$.manager_answer.execution_id'=CAST(? AS SIGNED)
                      OR (r.metadata->'$.manager_answer' IS NULL
                          AND r.metadata->'$.pending_reply' IS NULL
                          AND b.metadata->'$.manager_reply_execution_id'=r.metadata->'$.manager_reply_execution_id'
                          AND b.metadata->'$.manager_reply_comment_id'=r.metadata->'$.manager_reply_comment_id'
                          AND b.metadata->'$.investigation_comment_id'=r.metadata->'$.investigation_comment_id'))
                 AND r.metadata->'$.manager_reply_execution_id'=CAST(? AS SIGNED)
                 AND (b.metadata->'$.manager_reply_execution_id'=CAST(? AS SIGNED)
                      OR (CAST(b.metadata->>'$.investigation_question_id' AS SIGNED)>0
                          AND b.metadata->'$.investigation_question_id'=r.metadata->'$.manager_answer.question.question_id'
                          AND (b.metadata->'$.manager_reply_comment_id' IS NULL OR b.metadata->'$.manager_reply_comment_id'=r.metadata->'$.manager_answer.comment_id')
                          AND CAST(r.metadata->>'$.manager_reply_comment_id' AS SIGNED)>CAST(b.metadata->>'$.investigation_question_id' AS SIGNED)
                          AND r.metadata->'$.manager_reply_comment_id'=r.metadata->'$.manager_answer.comment_id'))
                 AND b.metadata->>'$.dispatch_id'=? AND b.metadata->>'$.activity_type'='manager_assignment'
                 AND b.metadata->'$.investigation_execution_id' IS NOT NULL
                 AND b.metadata->>'$.manager_runtime_task_id'=? FOR UPDATE",
                (key,batch_id,dispatch.cloud_project_id.as_str(),dispatch.loop_item_id.as_str(),reply.agent_id.as_str(),reply.id,reply.id,reply.id,dispatch_id,runtime)
            ).await.map_err(assignment_write_error)?;
            let (round,) = active.ok_or_else(denied)?;
            if decision.1
                || round.is_empty()
                || decision.0
                    != crate::project_activity_comments::manager_round_turn(dispatch_id, &round)
                || !matches!(reply.status.as_str(), "running" | "claimed" | "completed")
            {
                return Err(denied());
            }
            Some(round)
        } else {
            if !valid_reply_turn(
                &reply.status,
                &reply.runtime_task_id,
                reply.id,
                runtime,
                decision,
            ) {
                return Err(denied());
            }
            None
        };
        let (id,): (i64,) = tx.fetch_optional(
            format!("SELECT id FROM project_chat_messages WHERE message_id=? AND project_id=? AND task_id=? AND sender_type='user' AND sender_id=? AND {} FOR UPDATE",store::LIVE),
            (trigger,dispatch.cloud_project_id.as_str(),dispatch.loop_item_id.as_str(),user.to_string()),
        ).await.map_err(assignment_write_error)?.ok_or_else(denied)?;
        Ok((id, resumed_round))
    }

    async fn require_reply(
        &self,
        tx: &mut Tx,
        lookup: ResourceLookup<'_>,
        dispatch: &Execution,
        issue: &store::Node,
        root: &Message,
        user: i64,
    ) -> Result<(), FastApiError> {
        let (reply, trigger) = self
            .authorized_reply(
                tx,
                lookup,
                dispatch,
                issue,
                user,
                &dispatch.runtime_device_id,
            )
            .await?;
        let active = &root.metadata.0["manager_reply_execution_id"];
        if let Some(id) = self.batch.filter(|n| *n != 0) {
            let row: Option<Message> = tx
                .fetch_optional(
                    "SELECT * FROM project_chat_messages WHERE id=? FOR UPDATE",
                    (id,),
                )
                .await
                .map_err(assignment_write_error)?;
            let batch = row.ok_or_else(denied)?;
            if root.status != "active"
                || *active != reply.id
                || root.metadata.0["last_batch"] != batch.message_id
                || !matches!(reply.status.as_str(), "running" | "claimed" | "completed")
                || batch.project_id != dispatch.cloud_project_id
                || batch.task_id != dispatch.loop_item_id
                || batch.agent_id != reply.agent_id
                || batch.metadata.0["dispatch_id"] != dispatch.context()["dispatch_id"]
                || (batch.metadata.0["manager_reply_execution_id"] != reply.id
                    && !crate::project_activity_comments::investigation_matches(
                        &root.metadata.0,
                        &batch.metadata.0,
                    ))
                || batch.metadata.0["coordination_round_id"].is_null()
            {
                return Err(denied());
            }
            return Ok(());
        }
        if !matches!(reply.status.as_str(), "running" | "claimed") {
            return Err(denied());
        }
        let trigger:Option<Message>=tx.fetch_optional(format!("SELECT * FROM project_chat_messages WHERE project_id=? AND task_id=? AND message_id=? AND sender_type='user' AND sender_id=? AND {}",store::LIVE),(dispatch.cloud_project_id.as_str(),dispatch.loop_item_id.as_str(),trigger,user.to_string())).await.map_err(assignment_write_error)?;
        let trigger = trigger.filter(|r| r.id > root.id).ok_or_else(denied)?;
        if *active == reply.id {
            return if root.status == "active"
                && root.metadata.0["manager_reply_comment_id"] == trigger.id
            {
                Ok(())
            } else {
                Err(denied())
            };
        }
        if trigger.id
            <= root.metadata.0["manager_reply_comment_id"]
                .as_i64()
                .unwrap_or_default()
        {
            return Err(denied());
        }
        if root.status != "active" {
            if root.status != "completed" {
                return Err(denied());
            }
            require_review_followup(tx, dispatch, issue, root.id, &root.metadata.0, trigger.id)
                .await?;
        }
        tx.execute(
            "UPDATE project_chat_messages SET status='active',\
             metadata=JSON_SET(JSON_REMOVE(metadata,'$.progress_decision','$.final_decision'),\
             '$.manager_reply_execution_id',?,'$.manager_reply_comment_id',?) WHERE id=?",
            (reply.id, trigger.id, root.id),
        )
        .await
        .map_err(assignment_write_error)?;
        Ok(())
    }
}

/// Only a newer, authenticated manager reply can follow a review handoff.
/// Both assignment and status decisions hold the Issue, dispatch and root locks.
pub(crate) async fn require_review_followup(
    tx: &mut Tx,
    dispatch: &Execution,
    issue: &store::Node,
    root_id: i64,
    root: &Value,
    trigger: i64,
) -> Result<(), FastApiError> {
    let decision = &root["final_decision"];
    let boundary = decision["comment_id"]
        .as_i64()
        .or_else(|| decision["review_after_id"].as_i64());
    if dispatch.status != "completed"
        || issue.status != "in_review"
        || decision["response"]["item"]["status"] != "in_review"
        || boundary.is_some_and(|id| trigger <= id)
    {
        return Err(denied());
    }
    let allowed: Option<(i64,)> = tx.fetch_optional(
        "SELECT id FROM loop_item_executions WHERE id=? AND termination_reason='manager_status_decision'
         AND (? OR EXISTS (SELECT 1 FROM project_chat_messages r JOIN project_chat_messages c ON c.id=?
                           WHERE r.id=? AND c.created_at>r.updated_at))",
        (dispatch.id, boundary.is_some(), trigger, root_id),
    ).await.map_err(assignment_write_error)?;
    allowed.map(|_| ()).ok_or_else(denied)
}

/// A wait is valid for exactly one discussion and the batch it observed.
pub(crate) fn current_comment_wait(root: &Value, execution: i64) -> bool {
    let wait = &root["comment_wait"];
    wait["execution"] == execution
        && execution > 0
        && wait["batch"] == root["last_batch"]
        && root["pending_reply"].is_null()
        && root["manager_answer"].is_null()
        && (root["manager_reply_execution_id"].is_null()
            || root["manager_reply_execution_id"] == execution)
}

fn valid_reply_turn(
    status: &str,
    task: &str,
    execution: i64,
    runtime: &str,
    decision: (&str, bool),
) -> bool {
    let (turn, signed_event) = decision;
    (matches!(status, "running" | "claimed") || (signed_event && status == "completed"))
        && task == runtime
        && turn == format!("{task}-execution-{execution}")
}

impl Handoff {
    pub(super) fn dispatch_id(&self) -> i64 {
        self.dispatch.id
    }

    pub(super) async fn complete(
        self,
        tx: &mut Tx,
        mysql: &MysqlService,
    ) -> MysqlResult<Option<projection::Effects>> {
        if let Some(id) = self.root {
            tx.execute(
                "UPDATE project_chat_messages SET status='completed' WHERE id=?",
                (id,),
            )
            .await?;
        }
        complete_manager_dispatch(tx, mysql, &self.dispatch, None)
            .await
            .map(Some)
    }
}

/// Settle only the locked dispatch version; a comment continuation owns
/// a separate execution and must finish through its normal Runtime events.
pub(crate) async fn complete_manager_dispatch(
    tx: &mut Tx,
    mysql: &MysqlService,
    row: &Execution,
    decision: Option<&str>,
) -> MysqlResult<projection::Effects> {
    let (reason, note) = match decision {
        Some(reason) => (
            "manager_status_decision",
            Some(reason.chars().take(500).collect::<String>()),
        ),
        None => ("manager_assignment", None),
    };
    let now = chrono::Utc::now().naive_utc();
    let changed = tx
            .execute(
                "UPDATE loop_item_executions SET status='completed',completed_at=?,\
             lease_expires_at='1970-01-01 00:00:01',observed_state='completed',\
             sync_state='in_sync',observed_at=?,error_message='',termination_reason=?,execution_note=COALESCE(?,execution_note),\
             version=version+1,updated_at=? WHERE id=? AND status=? AND version=?",
                (now, now, reason, note.as_deref(), now, row.id, row.status.as_str(), row.version),
            )
            .await?;
    if changed.rows_affected != 1 {
        return Err(MysqlError::InvalidQuery {
            reason: VERSION_CONFLICT.into(),
        });
    }
    projection::terminal_on(
        tx,
        mysql,
        row,
        "completed",
        "",
        note.as_deref().unwrap_or_default(),
        now,
        true,
    )
    .await
}

#[test]
fn manager_decision_requires_the_active_reply_execution_and_its_session() {
    for status in ["running", "claimed"] {
        assert!(valid_reply_turn(
            status,
            "manager",
            4,
            "manager",
            ("manager-execution-4", false)
        ));
    }
    for (status, runtime, turn) in [
        ("completed", "manager", "manager-execution-4"),
        ("cancelled", "manager", "manager-execution-4"),
        ("running", "another", "manager-execution-4"),
        ("running", "manager", "manager-execution-1"),
        ("running", "manager", "another-execution-4"),
    ] {
        assert!(!valid_reply_turn(
            status,
            "manager",
            4,
            runtime,
            (turn, false)
        ));
        assert_eq!(
            valid_reply_turn(status, "manager", 4, runtime, (turn, true)),
            status == "completed"
        );
    }
}

#[test]
fn manager_runner_inherits_only_allowed_fields() {
    let intent = json!({"runtime_selection":{"resolved_environment_id":17,"runner_routing":{"model":{"runtime":"claude","id":"model"}},"token":"secret"}});
    assert_eq!(
        choices(
            &intent,
            "member",
            &json!({"runtime":"claude","execution_policy":{"mode":"user_select"},"model_policy":{"mode":"user_select"}})
        ),
        Some(
            json!({"execution_policy":{"mode":"fixed","environment_id":"17"},"model":{"runtime":"claude","id":"model"}})
        )
    );
    assert!(
        choices(
            &intent,
            "member",
            &json!({"runtime":"claude","execution_policy":{"mode":"fixed"}})
        )
        .is_none()
    );
}
