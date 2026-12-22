// SPDX-License-Identifier: Apache-2.0

//! A signed device manager may hand off to another agent in the same Issue.
//! The group snapshot is trustworthy only after locking the Issue and rechecking grants.
use super::*;
use crate::background_jobs::{
    project::agents,
    robot::{authority, projection},
};
use brz_mysql::{MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::json;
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

impl Manager {
    pub(super) async fn prepare(
        &self,
        tx: &mut Tx,
        state: &AppState,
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
            || !authority::authorized_on(state, &mut &mut *tx, &dispatch, Some(&item))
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
                state,
                &dispatch,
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
            let config = agents::compile(state, &agent, i64::from(user))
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

    async fn require_reply(
        &self,
        tx: &mut Tx,
        state: &AppState,
        dispatch: &Execution,
        root: &Message,
        user: i64,
    ) -> Result<(), FastApiError> {
        if self.task != Some(0) || dispatch.execution_environment == "wegent" {
            return Err(denied());
        }
        let reply: Option<Execution> = tx
            .fetch_optional(
                format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),
                (self.execution,),
            )
            .await
            .map_err(assignment_write_error)?;
        let reply = reply.ok_or_else(denied)?;
        let origin = reply.context();
        let trigger = origin["comment_trigger_message_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(denied)?;
        let scope: Option<(String,)> = tx
            .fetch_optional(
                "SELECT execution_scope FROM loop_item_executions WHERE id=?",
                (reply.id,),
            )
            .await
            .map_err(assignment_write_error)?;
        if reply.cloud_project_id != dispatch.cloud_project_id
            || reply.loop_item_id != dispatch.loop_item_id
            || dispatch.context()["manager_agent_id"] != reply.agent_id
            || reply.executor_owner_user_id != dispatch.executor_owner_user_id
            || reply.assigner_user_id != user
            || reply.runtime_device_id.is_empty()
            || dispatch.runtime_device_id.is_empty()
            || origin["dispatch_role"] != "manager"
            || origin["collaboration_dispatch_execution_id"] != dispatch.id
            || origin["dispatch_id"] != dispatch.context()["dispatch_id"]
            || origin["comment_user_id"] != user
            || reply.runtime_task_id.is_empty()
            || origin["comment_continue_task_id"] != reply.runtime_task_id
            || scope != Some((format!("comment:{trigger}"),))
            || !authority::authorized_on(state, &mut &mut *tx, &reply, None)
                .await
                .map_err(|_| FastApiError::internal())?
        {
            return Err(denied());
        }
        if reply.runtime_device_id != dispatch.runtime_device_id
            && !wegent_device_identity::owned_device_identity_ids(
                &TransactionView::new(tx, &state.mysql),
                dispatch.executor_owner_user_id,
                &dispatch.runtime_device_id,
            )
            .await
            .map_err(assignment_write_error)?
            .contains(&reply.runtime_device_id)
        {
            return Err(denied());
        }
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
                || batch.metadata.0["dispatch_id"] != origin["dispatch_id"]
                || batch.metadata.0["manager_reply_execution_id"] != reply.id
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
            return if root.status == "active" {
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
            let decision = &root.metadata.0["final_decision"];
            let item = store::get_on(&mut &mut *tx, "task", &dispatch.loop_item_id)
                .await
                .map_err(assignment_write_error)?
                .ok_or_else(denied)?;
            let reason: Option<(String,)> = tx
                .fetch_optional(
                    "SELECT termination_reason FROM loop_item_executions WHERE id=?",
                    (dispatch.id,),
                )
                .await
                .map_err(assignment_write_error)?;
            if root.status != "completed"
                || dispatch.status != "completed"
                || reason != Some(("manager_status_decision".into(),))
                || item.status != "in_review"
                || decision["response"]["item"]["status"] != "in_review"
                || decision["comment_id"]
                    .as_i64()
                    .map_or(trigger.created_at <= root.updated_at, |id| trigger.id <= id)
            {
                return Err(denied());
            }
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

impl Handoff {
    pub(super) fn dispatch_id(&self) -> i64 {
        self.dispatch.id
    }

    pub(super) async fn complete(
        self,
        tx: &mut Tx,
        state: &AppState,
    ) -> MysqlResult<Option<projection::Effects>> {
        let row = self.dispatch;
        let now = chrono::Utc::now().naive_utc();
        let changed = tx
            .execute(
                "UPDATE loop_item_executions SET status='completed',completed_at=?,\
             lease_expires_at='1970-01-01 00:00:01',observed_state='completed',\
             sync_state='in_sync',observed_at=?,termination_reason='manager_assignment',\
             version=version+1,updated_at=? WHERE id=? AND status=? AND version=?",
                (now, now, now, row.id, row.status.as_str(), row.version),
            )
            .await?;
        if changed.rows_affected != 1 {
            return Err(MysqlError::InvalidQuery {
                reason: VERSION_CONFLICT.into(),
            });
        }
        if let Some(id) = self.root {
            tx.execute(
                "UPDATE project_chat_messages SET status='completed' WHERE id=?",
                (id,),
            )
            .await?;
        }
        projection::terminal_on(tx, state, &row, "completed", "", "", now, true)
            .await
            .map(Some)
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
