// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::{
    background_jobs::{
        project::{notifications, store},
        robot,
    },
    http_compat::FastApiError as Error,
    issue_assignment::board::Board,
};
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService as Tx};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::transaction_outcome::{Completion, run};
use wegent_project_coordination::{
    loop_item_executions::{TransactionView, manager_round_outcomes},
    project_group_access::{coordination_key, current_dispatch_id, member_id},
};
mod plan;

struct Manager {
    agent: String,
    name: String,
    dispatch: String,
    group: Value,
    execution: i64,
    intent: Value,
    turn: String,
    first: String,
    live: bool,
}
fn invalid(msg: &str) -> Error {
    Error::detail(StatusCode::UNPROCESSABLE_ENTITY, msg.to_owned())
}
fn internal<T>(_: T) -> Error {
    Error::internal()
}
fn denied() -> Error {
    Error::forbidden("Issue dispatch is no longer current")
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(super) async fn execute(
    state: &AppState,
    user: &UserRow,
    c: &Context,
    name: &str,
    a: &Value,
) -> ToolResult<Value> {
    let scope = c
        .board_scope
        .as_ref()
        .ok_or("Authenticated Task is not a Wegent board execution")?;
    let id = c.project_id("")?;
    let key = scope["item_id"].as_str().ok_or(NOT_FOUND)?;
    let permission = access(state, id, user.id).await?;
    if name == "get_current_context" {
        let mut out = scope.clone();
        let project = store::get(&state.mysql, "project", &id.to_string())
            .await
            .map_err(unavailable)?
            .ok_or(NOT_FOUND)?;
        let meta = project.meta();
        out["space"] = json!({"id":project.id,"name":if project.title.is_empty(){project.name}else{project.title},"description":project.description,"project_key":project.project_key,"version":project.version,"membership_mode":meta["membership_mode"].as_str().unwrap_or("inherit"),"task_provider":permission.project.task_provider(),"tags":meta.get("tags").cloned().unwrap_or(json!([]))});
        out["space_ref"] = json!({"project_store":"backend","space_id":id.to_string()});
        out["item"] = reads::get_item(state, user, c, id, key).await?;
        return Ok(out);
    }
    if scope["dispatch_role"] != "manager" || !has_permission(&permission.role, "Developer") {
        return Err("Authenticated Task is not a dispatch manager");
    }
    let board = Board {
        state,
        actor: user,
        project: id,
    };
    let (response, wake, pending) = run(
        &state.mysql,
        async |tx| Box::pin(admit(tx, &board, c, name, a, key)).await,
        Error::internal,
    )
    .await
    .map_err(|_| "Manager operation rejected")?;
    for notice in pending {
        notifications::deliver(state, notice).await;
    }
    for id in wake {
        robot::wake_after_enqueue(state, id).await;
    }
    Ok(response)
}

type Admission = Completion<(Value, Vec<i64>, Vec<notifications::Pending>)>;
async fn admit(
    tx: &mut Tx,
    board: &Board<'_>,
    c: &Context,
    name: &str,
    a: &Value,
    key: &str,
) -> Result<Admission, Error> {
    let (state, user, id) = (board.state, board.actor, board.project);
    let issue = store::locked(tx, "task", key)
        .await
        .map_err(internal)?
        .filter(|v| v.cloud_project_id == id.to_string())
        .ok_or_else(denied)?;
    board.project(tx, true).await?;
    let manager = authorize(tx, state, user, c, &issue).await?;
    let root_id = coordination_key(
        "issue_coordination",
        &[&issue.cloud_project_id, key, &manager.dispatch],
    );
    let row:Option<(String,Json<Value>)>=tx.fetch_optional("SELECT status,metadata FROM project_chat_messages WHERE message_id=? AND message_type='coordination' FOR UPDATE",(root_id.as_str(),)).await.map_err(internal)?;
    let (status,Json(mut root))=row.unwrap_or_else(||("active".into(),Json(json!({"group":manager.group,"round":1,"protocol":2,"issue_id":key,"project_id":issue.cloud_project_id,"assignment_key":issue.metadata.0["collaboration_group_assignment_key"]}))));
    if root["group"] != manager.group || !root["manager_reply_execution_id"].is_null() {
        return Err(denied());
    }
    let mut wake = Vec::new();
    let mut pending = Vec::new();
    let mut next = "active";
    let result = if name == "submit_workflow_plan" {
        let plan = plan::normalize(&a["plan"])?;
        let round = plan["round_id"]
            .as_str()
            .ok_or_else(|| invalid("Missing round"))?;
        let mid = coordination_key(
            "manager_assignment",
            &[&issue.cloud_project_id, key, &manager.dispatch, round],
        );
        let mut input = json!([user.id, manager.agent, plan["items"]]);
        input.sort_all_objects();
        let digest = hash(crate::json_compat::python_json_compact(&input));
        let previous:Option<(Json<Value>,)>=tx.fetch_optional("SELECT metadata FROM project_chat_messages WHERE message_id=? AND project_id=? AND task_id=? FOR UPDATE",(mid.as_str(),issue.cloud_project_id.as_str(),key)).await.map_err(internal)?;
        if let Some((Json(prior),)) = previous {
            manager.receipt(&prior, &digest, "request_digest")?;
            return Ok(Completion::Rollback((
                prior["submission_result"].clone(),
                wake,
                pending,
            )));
        }
        manager.open(tx, state, &issue, &root, &status).await?;
        if manager.intent["origin_context"]["dispatch_protocol_version"] != 2 {
            let old:Option<(Json<Value>,)>=tx.fetch_optional("SELECT metadata FROM project_chat_messages WHERE project_id=? AND task_id=? AND sender_id=? AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.activity_type'))='manager_assignment' AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.dispatch_id'))=? AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.coordination_round_id'))=? LIMIT 1",(issue.cloud_project_id.as_str(),key,manager.agent.as_str(),manager.dispatch.as_str(),round)).await.map_err(internal)?;
            if let Some((Json(meta),)) = old {
                let human: Vec<_> = meta["dispatch_assignments"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|v| v["assignee_type"] == "human")
                    .collect();
                return Ok(Completion::Rollback((
                    json!({"dispatch_id":manager.dispatch,"round_id":round,"human_assignments":human}),
                    wake,
                    pending,
                )));
            }
        }
        let (result, assignments, notices) =
            Box::pin(plan::submit(tx, state, user, &issue, &manager, &plan, &mid)).await?;
        pending = notices;
        wake.extend(
            assignments
                .iter()
                .filter_map(|v| v["execution_id"].as_i64()),
        );
        let frontend = state.oidc_config.frontend_url.trim_end_matches('/');
        let task_id = c.task_id.ok_or_else(denied)?;
        let execution_url = format!("{frontend}/chat?taskId={task_id}");
        let data = json!({"execution_url":execution_url,"request_digest":digest,"submission_result":result,"dispatch_role":"manager","activity_type":"manager_assignment","dispatch_id":manager.dispatch,"manager_runtime_task_id":manager.turn,"coordination_round_id":round,"dispatch_assignments":assignments,"backend_task_id":task_id});
        manager.message(tx, &issue, &mid, &mid, "", data).await?;
        root["round"] = json!(root["round"].as_u64().unwrap_or(1) + 1);
        root["last_batch"] = json!(mid);
        root["last_manager_run"] = json!(manager.turn);
        root["last_manager_turn"] = json!(manager.first);
        result
    } else {
        let comment = a["comment"].as_str().unwrap_or("").trim();
        let target = &a["target_status"];
        let digest = hash(crate::json_compat::python_json_compact(&json!([
            user.id,
            "agent",
            manager.agent,
            null,
            a["idempotency_key"],
            target,
            a["reason"],
            comment
        ])));
        let prior = &root["final_decision"];
        if !prior.is_null() {
            manager.receipt(prior, &digest, "digest")?;
            return Ok(Completion::Rollback((
                json!(board.read(tx, key).await?),
                wake,
                pending,
            )));
        }
        manager.open(tx, state, &issue, &root, &status).await?;
        let item = if *target == issue.status {
            board.read(tx, key).await?
        } else {
            let schema = crate::issue_write_schema::LoopNodeSchema::load(tx)
                .await
                .map_err(internal)?;
            board
                .update(
                    tx,
                    key,
                    issue.version,
                    &json!({"status":target}),
                    Some(&schema),
                )
                .await?
        };
        let mut comment_id = None;
        if !comment.is_empty() {
            let client = hash(format!(
                "manager-decision:{}:{}",
                manager.dispatch,
                a["idempotency_key"].as_str().unwrap_or_default()
            ));
            let data = json!({"dispatch_role":"manager","activity_type":"manager_status_comment","dispatch_id":manager.dispatch,"target_status":target,"reason":a["reason"],"manager_runtime_task_id":manager.turn});
            let inserted = manager
                .message(tx, &issue, &store::new_uuid(), &client, comment, data)
                .await?;
            comment_id = Some(inserted);
        }
        next = "completed";
        root["final_decision"] = json!({"digest":digest,"manager_runtime_task_id":manager.turn,"comment_id":comment_id,"response":{"item":item,"comment":null}});
        json!(item)
    };
    let activity = hash(format!("message\0{root_id}"));
    tx.execute("INSERT INTO project_chat_messages(message_id,runtime_activity_key,message_type,status,content,metadata) VALUES(?,?,'coordination',?,'',?) ON DUPLICATE KEY UPDATE status=VALUES(status),metadata=VALUES(metadata)",(root_id,activity,next,Json(root))).await.map_err(internal)?;
    Ok(Completion::Commit((result, wake, pending)))
}

async fn authorize(
    mut tx: &mut Tx,
    state: &AppState,
    user: &UserRow,
    c: &Context,
    issue: &store::Node,
) -> Result<Manager, Error> {
    let dispatch = c.labels["dispatchId"]
        .as_str()
        .ok_or_else(denied)?
        .to_owned();
    if current_dispatch_id(&issue.metadata.0).as_ref() != Some(&dispatch) {
        return Err(denied());
    }
    let task = c.task_id.ok_or_else(denied)?;
    let assistant = c.subtask_id.ok_or_else(denied)?;
    let sql = format!(
        "SELECT {} FROM loop_item_executions WHERE loop_item_id=? AND cloud_project_id=? AND JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,'{{}}'),'$.origin_context.dispatch_id'))=? AND JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,'{{}}'),'$.runtime_selection.executor_kind'))='collaboration_group_dispatch' ORDER BY id DESC LIMIT 1 FOR UPDATE",
        robot::model::COLUMNS
    );
    let row: robot::model::Execution = tx
        .fetch_optional(
            sql,
            (
                issue.id.as_str(),
                issue.cloud_project_id.as_str(),
                dispatch.as_str(),
            ),
        )
        .await
        .map_err(internal)?
        .ok_or_else(denied)?;
    let o = row.context();
    let group = o["collaboration_group"].clone();
    let execution_id = row.id.to_string();
    if row.executor_owner_user_id != i64::from(user.id)
        || row.execution_environment != "wegent"
        || row.runtime_task_id != task.to_string()
        || c.labels["projectRobotExecutionId"] != execution_id
        || row.agent_id != o["manager_agent_id"]
        || o["manager_agent_id"] != c.labels["managerAgentId"]
        || group["leader"]["kind"] != "agent"
        || !robot::authority::authorized_on(state, &mut tx, &row, Some(issue))
            .await
            .map_err(internal)?
    {
        return Err(denied());
    }
    let agent = crate::background_jobs::project::authority::agent_on(
        &mut tx,
        &issue.cloud_project_id,
        &row.agent_id,
        user.id.into(),
        true,
    )
    .await
    .map_err(|_| denied())?;
    let leader = member_id(&group["leader"]);
    if leader != agent.id
        && wegent_project_coordination::project_group_access::resolve_agent_on(
            &mut tx,
            &issue.cloud_project_id,
            &leader,
        )
        .await
        .map_err(|_| denied())?
        .id != agent.id
    {
        return Err(denied());
    }
    let tables = state.task_store.table_templates();
    let (Json(labels),):(Json<Value>,)=tx.route(crate::task_routing::ByTaskId(task as u64)).fetch_optional(format!("SELECT JSON_EXTRACT(json,'$.metadata.labels') FROM {} WHERE id=? AND user_id=? AND kind='Task' AND is_active!=0 FOR UPDATE",tables.tasks),(task,user.id)).await.map_err(internal)?.ok_or_else(denied)?;
    if labels["projectRobotExecutionId"] != execution_id {
        return Err(denied());
    }
    let (status,):(String,)=tx.route(crate::task_routing::ByTaskId(task as u64)).fetch_optional(format!("SELECT status FROM {} WHERE id=? AND task_id=? AND user_id=? AND role='ASSISTANT' FOR UPDATE",tables.subtasks),(assistant,task,user.id)).await.map_err(internal)?.ok_or_else(denied)?;
    let first = labels["projectAutomationSubtaskId"]
        .as_str()
        .ok_or_else(denied)?
        .to_owned();
    let turn = assistant.to_string();
    let live = labels["projectAutomationManagerSubtaskId"]
        .as_str()
        .unwrap_or(&first)
        == turn
        && matches!(status.as_str(), "PENDING" | "RUNNING")
        && matches!(row.status.as_str(), "claimed" | "running");
    Ok(Manager {
        agent: agent.id,
        name: if agent.title.is_empty() {
            agent.name
        } else {
            agent.title
        },
        group,
        execution: row.id,
        intent: row.intent(),
        dispatch,
        turn,
        first,
        live,
    })
}
impl Manager {
    fn receipt(&self, previous: &Value, digest: &str, field: &str) -> Result<(), Error> {
        if (!self.live && previous["manager_runtime_task_id"] != self.turn)
            || previous[field] != digest
        {
            return Err(invalid("Manager receipt conflict"));
        }
        Ok(())
    }
    async fn open(
        &self,
        tx: &mut Tx,
        state: &AppState,
        issue: &store::Node,
        root: &Value,
        status: &str,
    ) -> Result<(), Error> {
        if !self.live
            || status != "active"
            || root["last_manager_turn"] == self.first
            || root["last_manager_run"] == self.turn
        {
            return Err(invalid("Manager turn is closed"));
        }
        if let Some(batch) = root["last_batch"].as_str()
            && manager_round_outcomes(
                &TransactionView::new(tx, &state.mysql),
                &issue.cloud_project_id,
                &issue.id,
                batch,
            )
            .await
            .map_err(internal)?
            .0
        {
            return Err(invalid("Assigned work is still pending"));
        }
        Ok(())
    }
    async fn message(
        &self,
        tx: &mut Tx,
        issue: &store::Node,
        id: &str,
        client: &str,
        content: &str,
        data: Value,
    ) -> Result<u64, Error> {
        let result = tx.execute("INSERT INTO project_chat_messages(message_id,client_message_id,project_id,task_id,sender_type,sender_id,sender_name,message_type,content,metadata,agent_id,runtime_task_id,runtime_activity_key,status) VALUES(?,?,?,?,'agent',?,?,'text',?,?,?,?,?,'completed')",(id,client,issue.cloud_project_id.as_str(),issue.id.as_str(),self.agent.as_str(),self.name.as_str(),content,Json(data),self.agent.as_str(),self.turn.as_str(),hash(format!("message\0{id}")))).await.map_err(internal)?;
        Ok(result.last_insert_id)
    }
}

#[test]
fn closed_turn_can_only_replay_its_original_receipt() {
    let manager = Manager {
        agent: "agent".into(),
        name: "manager".into(),
        dispatch: "dispatch".into(),
        group: json!({}),
        execution: 1,
        intent: json!({}),
        turn: "8".into(),
        first: "2".into(),
        live: false,
    };
    let value = json!({"manager_runtime_task_id":"8","digest":"original"});
    assert!(manager.receipt(&value, "original", "digest").is_ok());
    assert!(manager.receipt(&value, "other", "digest").is_err());
    assert!(
        manager
            .receipt(
                &json!({"manager_runtime_task_id":"7","digest":"original"}),
                "original",
                "digest"
            )
            .is_err()
    );
}
