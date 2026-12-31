// SPDX-License-Identifier: Apache-2.0

//! Refresh credentials only through the original registered device connection.
//! The assignment-status publication must already have bound the resumed activity.
mod event;
use super::{
    device_pull::{PullCommand, pull_command},
    device_pull_claim::{ClaimPreparation, QUEUE_EXECUTION_COLUMNS, resolve_claim_runner_on},
    device_pull_payload::compile_request,
    session::SessionSnapshot,
};
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::{background_jobs::robot::authority, project_activity_comments::manager_resume_id};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlResult, MysqlTransaction, MysqlTransactionService};
use brz_redis::RedisService;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_project_coordination::{
    loop_item_executions::{TransactionView, manager_round_finished},
    project_execution::{Execution, runtime_selection},
    project_group_access::{coordination_key, current_dispatch_id},
    project_store as store,
};

#[derive(Clone, Deserialize)]
struct Round {
    project_id: String,
    loop_item_id: String,
    dispatch_id: String,
    #[serde(default)]
    round_id: String,
    #[serde(default)]
    event_turn: Option<String>,
    #[serde(default)]
    arm_comment: bool,
    runtime_task_id: String,
    dispatch_task_id: String,
}

impl Round {
    fn execution(&self) -> Option<i64> {
        let id = self
            .dispatch_task_id
            .strip_prefix("codex-queue-")?
            .parse::<i64>()
            .ok()?;
        (id > 0 && self.dispatch_task_id == format!("codex-queue-{id}")).then_some(id)
    }

    fn current(&self, root: &Value, batch: &Value, activity: &Value) -> bool {
        root["last_batch"]
            == coordination_key(
                "manager_assignment",
                &[
                    &self.project_id,
                    &self.loop_item_id,
                    &self.dispatch_id,
                    &self.round_id,
                ],
            )
            && (if batch["investigation_execution_id"].is_null(){
                !root["pending_reply"].is_object() && root["manager_reply_execution_id"]==batch["manager_reply_execution_id"]
            }else{crate::project_activity_comments::investigation_matches(root,batch)})
            && (batch["manager_reply_execution_id"].is_null()
                || batch["manager_reply_execution_id"]
                    .as_i64()
                    .is_some_and(|id| id > 0))
            && batch["activity_type"] == "manager_assignment"
            // Protocol v2 refresh requires server-tracked work for every assignment.
            && batch["dispatch_assignments"].as_array().is_some_and(|entries| {
                !entries.is_empty()
                    && entries.iter().all(|entry| {
                        if batch["investigation_execution_id"].is_null() {
                            entry["execution_id"].is_i64() || entry["human_assignment_id"].is_string()
                        } else {
                            entry["execution_id"].is_i64() && entry["read_only"] == true
                        }
                    })
            })
            && activity["activity_type"] == "manager_execution"
            && [batch, activity].iter().all(|m| {
                m["dispatch_id"] == self.dispatch_id
                    && m["coordination_round_id"] == self.round_id
                    && m["manager_runtime_task_id"] == self.runtime_task_id
            })
    }
}

struct Grant {
    runner: i64,
    row: Execution,
    batch: i64,
    reply: bool,
    dispatch_version: i64,
}

fn original_device(owner: i64, device: &str, cmd: &PullCommand<'_>, authorized: bool) -> bool {
    authorized
        && owner > 0
        && owner == cmd.owner_user_id
        && !device.is_empty()
        && device == cmd.runtime_device_id
}

async fn execution(
    tx: &mut MysqlTransactionService,
    id: i64,
    cmd: &PullCommand<'_>,
    r: &Round,
    lookup: ResourceLookup<'_>,
    issue: &store::Node,
) -> MysqlResult<Option<Execution>> {
    let sql = format!(
        "SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions WHERE id=? AND cloud_project_id=? \
         AND loop_item_id=? AND execution_environment=? AND executor_owner_user_id=? AND runtime_device_id=? FOR UPDATE"
    );
    let row: Option<Execution> = tx
        .fetch_optional(
            sql,
            (
                id,
                r.project_id.as_str(),
                r.loop_item_id.as_str(),
                cmd.environment,
                cmd.owner_user_id,
                cmd.runtime_device_id,
            ),
        )
        .await?;
    let Some(row) = row else { return Ok(None) };

    let authorized = authority::authorized_on(lookup, tx, &row, issue)
        .await
        .map_err(super::device_pull_claim::claim_error)?;
    Ok(original_device(
        row.executor_owner_user_id,
        &row.runtime_device_id,
        cmd,
        authorized,
    )
    .then_some(row))
}

async fn grant(
    lookup: ResourceLookup<'_>,
    cmd: &PullCommand<'_>,
    r: &Round,
) -> MysqlResult<Option<Grant>> {
    lookup
        .mysql
        .with_transaction(async |tx| {
            let Some(id) = r.execution() else {
                return Ok(None);
            };
            let Some(issue) = store::locked(tx, "task", &r.loop_item_id).await? else {
                return Ok(None);
            };
            if issue.cloud_project_id != r.project_id
                || (r.event_turn.is_some()
                    && matches!(issue.status.as_str(), "completed" | "cancelled"))
                || current_dispatch_id(&issue.metadata.0).as_ref() != Some(&r.dispatch_id)
            {
                return Ok(None);
            }
            let Some(dispatch) = execution(tx, id, cmd, r, lookup, &issue).await? else {
                return Ok(None);
            };
            let intent = dispatch.intent();
            let ctx = &intent["origin_context"];
            if ctx["dispatch_protocol_version"] != 2
                || ctx["dispatch_role"] != "manager"
                || dispatch.runtime_task_id != r.dispatch_task_id
                || ctx["dispatch_id"] != r.dispatch_id
                || runtime_selection(&intent)["executor_kind"] != "collaboration_group_dispatch"
                || ctx["manager_agent_id"] != dispatch.agent_id
                || !matches!(dispatch.status.as_str(), "running" | "claimed")
            {
                return Ok(None);
            }
            let Some((batch, reply)) =
                registered(lookup.mysql, tx, r, &dispatch.agent_id, ctx).await?
            else {
                return Ok(None);
            };
            if r.arm_comment && (reply.is_none() || batch != 0) {
                return Ok(None);
            }
            let dispatch_version = dispatch.version;
            let row = if let Some(reply_id) = reply {
                let Some(row) = execution(tx, reply_id, cmd, r, lookup, &issue).await? else {
                    return Ok(None);
                };
                let origin = row.context();
                if r.event_turn.is_some() && (batch != 0
                    || origin["comment_user_id"] != row.assigner_user_id
                    || origin["comment_continue_task_id"] != r.runtime_task_id
                    || (r.arm_comment && !matches!(row.status.as_str(), "claimed" | "running"))) {
                    return Ok(None);
                }
                if row.agent_id != dispatch.agent_id
                    || origin["collaboration_dispatch_execution_id"] != id
                    || origin["dispatch_id"] != r.dispatch_id
                    || origin["dispatch_role"] != "manager"
                    || row.runtime_task_id != r.runtime_task_id
                    || !matches!(row.status.as_str(), "running" | "claimed" | "completed")
                {
                    return Ok(None);
                }
                row
            } else {
                dispatch
            };
            let Some(runner) = resolve_claim_runner_on(
                &mut &mut *tx,
                &row,
                cmd.owner_user_id,
                cmd.execution_target_id,
            )
            .await?
            else {
                return Ok(None);
            };
            if runner.json["spec"]["runtimeInstanceId"] != cmd.runtime_instance_id
                || !crate::device_identity::device_identity_ids(&runner)
                    .contains(&row.execution_device_id)
            {
                return Ok(None);
            }
            if r.arm_comment {
                tx.execute("UPDATE project_chat_messages SET metadata=JSON_SET(metadata,'$.comment_wait.armed',CAST('true' AS JSON))
                    WHERE message_id=? AND message_type='coordination' AND status='active'",
                    (coordination_key("issue_coordination", &[&r.project_id,&r.loop_item_id,&r.dispatch_id]),)).await?;
            }
            Ok(Some(Grant {
                runner: runner.id,
                row,
                batch,
                reply: reply.is_some(),
                dispatch_version,
            }))
        })
        .await
}

async fn registered(
    mysql: &MysqlService,
    tx: &mut MysqlTransactionService,
    r: &Round,
    agent: &str,
    origin: &Value,
) -> MysqlResult<Option<(i64, Option<i64>)>> {
    let group = &origin["collaboration_group"];
    let project = r.project_id.as_str();
    let issue = r.loop_item_id.as_str();
    let root_id = coordination_key("issue_coordination", &[project, issue, &r.dispatch_id]);

    let root: Option<(Json<Value>,)> = tx.fetch_optional(
        format!("SELECT metadata FROM project_chat_messages WHERE message_id=? AND message_type='coordination' AND status='active' AND {} FOR UPDATE",store::LIVE),
        (root_id,),
    ).await?;
    let Some((Json(root),)) = root else {
        return Ok(None);
    };
    if root["project_id"] != project
        || root["issue_id"] != issue
        || !group.is_object()
        || !wegent_project_coordination::project_execution::dispatch::matches_group(
            group,
            &root["group"],
        )
    {
        return Ok(None);
    }
    if let Some(turn) = r.event_turn.as_deref() {
        if let Some(id) = event::comment(r, &root, turn) {
            return Ok(Some((0, Some(id))));
        }
        let wait = &root["comment_wait"];
        if r.arm_comment || (wait["armed"] == true && wait["batch"] == root["last_batch"]) {
            return Ok(None);
        }
    }
    if r.event_turn.is_some() && root["last_batch"].is_null() {
        return Ok(event::initial(r, &root).then_some((0, None)));
    }
    let Some(mid) = root["last_batch"].as_str() else {
        return Ok(None);
    };
    let message = format!(
        "SELECT id,metadata FROM project_chat_messages WHERE message_id=? AND project_id=? AND task_id=? AND agent_id=? AND sender_type='agent' AND {}",
        store::LIVE
    );
    let batch: Option<(i64, Json<Value>)> = tx
        .fetch_optional(
            format!("{message} FOR UPDATE"),
            (mid, project, issue, agent),
        )
        .await?;
    let Some((id, Json(batch))) = batch else {
        return Ok(None);
    };
    let mut scoped;
    let r = if let Some(turn) = &r.event_turn {
        let Some(round) = batch["coordination_round_id"].as_str() else {
            return Ok(None);
        };
        if !event::current(r, &root, turn, round) {
            return Ok(None);
        }
        scoped = r.clone();
        scoped.round_id = round.to_owned();
        &scoped
    } else {
        r
    };
    let resume = manager_resume_id(&r.dispatch_id, &r.round_id);
    let activity: Option<(i64, Json<Value>)> = tx
        .fetch_optional(
            format!(
                "{message} AND runtime_task_id=? AND status IN ('pending','streaming') FOR UPDATE"
            ),
            (resume, project, issue, agent, r.runtime_task_id.as_str()),
        )
        .await?;
    let Some((_, Json(activity))) = activity else {
        return Ok(None);
    };
    if !r.current(&root, &batch, &activity) {
        return Ok(None);
    }
    let finished = manager_round_finished(
        &TransactionView::new(tx, mysql),
        project,
        issue,
        &batch,
        origin,
    )
    .await?;
    Ok(finished.then_some((id, root["manager_reply_execution_id"].as_i64())))
}

pub(super) async fn online(
    optional_redis: Option<&RedisService>,
    cmd: &PullCommand<'_>,
    socket: &str,
) -> Result<(), Value> {
    let Some(redis) = optional_redis else {
        return Err(json!({"success":false,"code":"profiles_unavailable"}));
    };
    let state = crate::device_online_state::read_online_state_with(
        redis,
        cmd.owner_user_id,
        cmd.runtime_device_id,
    )
    .await
    .map_err(|_| json!({"success":false,"code":"profiles_unavailable"}))?;
    if state.is_some_and(|s| s["socket_id"] == socket) {
        Ok(())
    } else {
        Err(json!({"success":false,"code":"permission_denied"}))
    }
}

pub(super) async fn refresh(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    session: &SessionSnapshot,
    socket: &str,
    data: &Value,
) -> Value {
    let denied = json!({"success":false,"code":"permission_denied"});
    let Ok(mut cmd) = pull_command(session, data) else {
        return denied;
    };
    let Ok(r) = serde_json::from_value::<Round>(data["params"].clone()) else {
        return denied;
    };
    if r.event_turn.is_some() != r.round_id.is_empty()
        || (r.arm_comment && r.event_turn.is_none())
        || data["device_id"] != cmd.runtime_device_id
    {
        return denied;
    }
    if let Err(error) = online(lookup.redis, &cmd, socket).await {
        return error;
    }
    let first = match grant(lookup, &cmd, &r).await {
        Ok(Some(grant)) => grant,
        Ok(None) => return denied,
        Err(_) => return json!({"success":false,"code":"profiles_unavailable"}),
    };
    if r.arm_comment {
        return json!({"armed":true});
    }
    if r.event_turn.is_some() {
        return event::callback(lookup, auth_config, &cmd, socket, &first).await;
    }
    cmd.device_model_auth = data["params"]["device_model_auth"] == true;
    cmd.resume_activity = Some(wegent_identity::runtime_model_auth::ManagerActivity {
        message: manager_resume_id(&r.dispatch_id, &r.round_id),
        task: r.runtime_task_id.clone(),
    });
    let mut prepared =
        ClaimPreparation::profile_template(first.row.runtime_task_id.clone(), first.row.id);
    prepared.intent = first.row.intent();
    prepared.runner = Some(first.runner);
    // Compile outside the Issue lock, then fence the response against a concurrent reassignment.
    let Ok(payload) = compile_request(
        lookup,
        auth_config,
        erp.as_ref(),
        &cmd,
        &first.row,
        &mut prepared,
    )
    .await
    else {
        return json!({"success":false,"code":"profiles_unavailable"});
    };
    let last = match grant(lookup, &cmd, &r).await {
        Ok(Some(grant)) => grant,
        Ok(None) => return denied,
        Err(_) => return json!({"success":false,"code":"profiles_unavailable"}),
    };
    if first.runner != last.runner
        || first.row.id != last.row.id
        || first.batch != last.batch
        || first.dispatch_version != last.dispatch_version
        || first.row.version != last.row.version
    {
        return denied;
    }
    if let Err(error) = online(lookup.redis, &cmd, socket).await {
        return error;
    }
    let (manager, members) = if first.reply {
        (
            &payload,
            &payload["runtimeHandle"]["collaborationMemberRuntimeProfiles"],
        )
    } else {
        (
            &payload["managerRuntimeRequest"],
            &payload["memberRuntimeProfiles"],
        )
    };
    let request = &manager["executionRequest"];
    if !request["model_config"].is_object() || !members.is_array() {
        return denied;
    }
    let mut token = request["auth_token"].clone();
    if first.reply {
        use crate::responses::create::tokens;
        let Some(name) = request["user_name"].as_str() else {
            return denied;
        };
        if request["user_id"] != first.row.assigner_user_id {
            return denied;
        }
        let claims = tokens::scoped_task_claims(
            0,
            first.batch,
            first.row.assigner_user_id,
            name,
            Some(first.row.id),
            true,
        );
        let Ok(signed) = tokens::sign(auth_config, &claims, "manager reply") else {
            return denied;
        };
        token = json!(signed);
    }
    if !token.as_str().is_some_and(|s| !s.is_empty()) {
        return denied;
    }
    json!({"manager_callback_token":token,"manager_runtime_auth_token":request["runtime_auth_token"],"manager_model_config":request["model_config"],
        "manager_model_selection":manager["modelSelection"],"member_runtime_profiles":members})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wrong_device_owner_or_revoked_execution_cannot_refresh() {
        let mut state = super::super::session::DeviceSessionState::default();
        state.device_id = Some("device".into());
        state.runtime_instance_id = Some("runtime".into());
        state.execution_target_id = Some("123".into());
        state.registered = true;
        let session = SessionSnapshot {
            user_id: 7,
            user_name: "owner".into(),
            auth_type: "api_key",
            client_ip: None,
            device: state,
        };
        let cmd = pull_command(&session, &Value::Null).unwrap();
        assert!(original_device(7, "device", &cmd, true));
        assert!(!original_device(8, "device", &cmd, true));
        assert!(!original_device(7, "other", &cmd, true));
        assert!(!original_device(7, "device", &cmd, false));
    }

    #[test]
    fn only_the_registered_current_round_can_refresh() {
        let r = Round {
            project_id: "7".into(),
            loop_item_id: "P-1".into(),
            dispatch_id: "dispatch".into(),
            event_turn: None,
            arm_comment: false,
            round_id: "1".into(),
            runtime_task_id: "codex-queue-10-manager-initial".into(),
            dispatch_task_id: "codex-queue-10".into(),
        };
        let root = json!({"last_batch":coordination_key("manager_assignment",&["7","P-1","dispatch","1"])});
        let batch = json!({
            "activity_type":"manager_assignment","dispatch_id":"dispatch",
            "coordination_round_id":"1","manager_runtime_task_id":r.runtime_task_id,
            "dispatch_assignments":[{"execution_id":12},{"human_assignment_id":"human"}]
        });
        let mut activity = batch.clone();
        activity["activity_type"] = json!("manager_execution");
        assert!(r.current(&root, &batch, &activity));
        let mut waiting = root.clone();
        waiting["pending_reply"] = json!({"question_id": 18});
        assert!(!r.current(&waiting, &batch, &activity));
        let mut investigation = batch.clone();
        investigation["investigation_execution_id"] = json!(20);
        investigation["investigation_question_id"] = json!(18);
        investigation["dispatch_assignments"] = json!([{"execution_id":21,"read_only":true}]);
        assert!(r.current(&waiting, &investigation, &activity));
        let mut answered = root.clone();
        answered["manager_reply_execution_id"] = json!(19);
        assert!(!r.current(&answered, &batch, &activity));
        answered["manager_reply_comment_id"] = json!(22);
        answered["manager_answer"] =
            json!({"execution_id":19,"comment_id":22,"question":{"question_id":18}});
        assert!(r.current(&answered, &investigation, &activity));
        answered["manager_answer"]["question"]["question_id"] = json!(17);
        assert!(!r.current(&answered, &investigation, &activity));
        let mut delegated = batch.clone();
        delegated["manager_answer_execution_id"] = json!(19);
        assert!(r.current(&root, &delegated, &activity));
        let mut untracked = batch.clone();
        untracked["dispatch_assignments"][1] = json!({"status":"completed"});
        assert!(!r.current(&root, &untracked, &activity));
        assert!(!r.current(&json!({"last_batch":"later"}), &batch, &activity));
        let mut invalid = batch.clone();
        invalid["manager_reply_execution_id"] = json!("invalid");
        let mut malformed = root.clone();
        malformed["manager_reply_execution_id"] = json!("invalid");
        assert!(!r.current(&malformed, &invalid, &activity));
        for key in [
            "dispatch_id",
            "coordination_round_id",
            "manager_runtime_task_id",
        ] {
            let mut forged = activity.clone();
            forged[key] = json!("other");
            assert!(!r.current(&root, &batch, &forged));
        }
    }
}
