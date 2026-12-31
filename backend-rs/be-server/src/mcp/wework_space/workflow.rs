// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::background_jobs::robot::QueueContext;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::task_store::TaskStore;
use crate::user_reader::UserByIdReader;
use crate::{
    background_jobs::{
        project::{notifications, store},
        robot,
    },
    http_compat::FastApiError as Error,
    issue_assignment::board::Board,
    project_activity_comments::{CommentBody, manager_resume_id, manager_round_turn},
};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction, MysqlTransactionService as Tx};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{Completion, run, run_with_options};
use wegent_project_coordination::{
    loop_item_executions::{TransactionView, manager_round_finished},
    project_chat_message::{
        InsertMessage, insert_message_on, message_activity_key, shared_message_payload,
    },
    project_group_access::{
        coordination_key, current_dispatch_id, manager_reply_decision_id, member_id,
    },
};
mod plan;
mod reply;
mod routes;
enum Source<'a> {
    Managed(&'a Context),
    Http(&'a routes::Command),
}

struct Manager {
    agent: String,
    name: String,
    dispatch: String,
    group: Value,
    execution: i64,
    device: Option<Box<DeviceManager>>,
    intent: Value,
    turn: String,
    first: String,
    has_device_turn: bool,
    live: bool,
}

struct DeviceManager {
    conversation_device: String,
    dispatch: robot::model::Execution,
    signed_dispatch: bool,
    reply: Option<DecisionReply>,
}

struct DecisionReply {
    execution: i64,
    comment: i64,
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

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn execute(
    projects: &wegent_project_coordination::ProjectState,
    scan: &QueueScan,
    task_store: &Arc<dyn TaskStore>,
    frontend_url: &str,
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
    let permission = access(&projects.mysql, id, user.id).await?;
    if name == "get_current_context" {
        let mut out = scope.clone();
        let project = store::get(&projects.mysql, "project", &id.to_string())
            .await
            .map_err(unavailable)?
            .ok_or(NOT_FOUND)?;
        let meta = project.meta();
        out["space"] = json!({"id":project.id,"name":if project.title.is_empty(){project.name}else{project.title},"description":project.description,"project_key":project.project_key,"version":project.version,"membership_mode":meta["membership_mode"].as_str().unwrap_or("inherit"),"task_provider":permission.project.task_provider(),"tags":meta.get("tags").cloned().unwrap_or(json!([]))});
        out["space_ref"] = json!({"project_store":"backend","space_id":id.to_string()});
        out["item"] = reads::get_item(projects, scan, user, c, id, key).await?;
        return Ok(out);
    }
    if scope["dispatch_role"] != "manager" || !has_permission(&permission.role, "Developer") {
        return Err("Authenticated Task is not a dispatch manager");
    }
    let resources = AdmissionResources {
        user_reader: &projects.user_reader,
        task_store,
        auth: &scan.queue.auth,
        erp: &scan.queue.erp,
        frontend_url,
        attachment_http: &projects.attachment_http,
    };
    let board = Board {
        lookup: scan.queue.resource_lookup(),
        actor: user,
        project: id,
    };
    let (response, effects) = run_with_options(
        &projects.mysql,
        store::automation_write_options(),
        async |tx| {
            Box::pin(admit(
                tx,
                &board,
                &resources,
                Source::Managed(c),
                name,
                a,
                key,
            ))
            .await
        },
        Error::internal,
    )
    .await
    .map_err(|_| "Manager operation rejected")?;
    effects.publish(&scan.queue, id).await;
    Ok(response)
}

#[derive(Default)]
struct Effects {
    wake: Vec<i64>,
    pending: Vec<notifications::Pending>,
    publish: Vec<String>,
    completed: Vec<wegent_project_coordination::project_chat_message::Message>,
}
impl Effects {
    async fn publish(self, queue: &QueueContext, project: i64) {
        use crate::project_activity_comments::{publish_created_message, publish_project_message};
        let redis = queue.socketio_redis.as_ref().or(queue.redis.as_ref());
        for message in self.completed {
            publish_created_message(redis, &shared_message_payload(&message.view())).await;
        }
        let project = project.to_string();
        for id in self.publish {
            publish_project_message(
                &queue.mysql,
                queue.redis.as_ref(),
                queue.socketio_redis.as_ref(),
                &project,
                &id,
            )
            .await;
        }
        for notice in self.pending {
            notifications::deliver(
                &queue.mysql,
                queue.redis.as_ref(),
                queue.recipient.as_deref(),
                notice,
            )
            .await;
        }
        for id in self.wake {
            robot::wake_after_enqueue(queue, id).await;
        }
    }
}
struct AdmissionResources<'a> {
    user_reader: &'a Arc<dyn UserByIdReader>,
    task_store: &'a Arc<dyn TaskStore>,
    auth: &'a AuthConfig,
    erp: &'a Arc<dyn ErpProvider + Send + Sync>,
    frontend_url: &'a str,
    attachment_http: &'a brz_http::Client,
}

type Admission = Completion<(Value, Effects)>;
async fn admit(
    tx: &mut Tx,
    board: &Board<'_>,
    resources: &AdmissionResources<'_>,
    source: Source<'_>,
    name: &str,
    a: &Value,
    key: &str,
) -> Result<Admission, Error> {
    let (lookup, user, id) = (board.lookup, board.actor, board.project);
    // The Issue row serializes its manager decisions and batch receipts. Both
    // entry points use READ COMMITTED so missing receipt and execution keys
    // cannot take conflicting gap locks across otherwise unrelated Issues.
    let issue = store::locked(tx, "task", key)
        .await
        .map_err(internal)?
        .filter(|v| v.cloud_project_id == id.to_string())
        .ok_or_else(denied)?;
    let (project, role) = board.manager_project(tx).await?;
    let comment_event = matches!(&source, Source::Http(cmd) if cmd.comment_event);
    let (mut manager, task_id) = match source {
        Source::Managed(c) => (
            authorize(tx, lookup, resources.task_store, user, c, &issue).await?,
            c.task_id,
        ),
        Source::Http(command) => (
            routes::authorize_http(tx, board, resources.user_reader, &issue, command).await?,
            None,
        ),
    };
    let root_id = coordination_key(
        "issue_coordination",
        &[&issue.cloud_project_id, key, &manager.dispatch],
    );
    let row:Option<(i64,String,Json<Value>)>=tx.fetch_optional("SELECT id,status,metadata FROM project_chat_messages WHERE message_id=? AND message_type='coordination' FOR UPDATE",(root_id.as_str(),)).await.map_err(internal)?;
    let row_missing = row.is_none();
    let (root_row,mut status,Json(mut root))=row.unwrap_or_else(||(0,"active".into(),Json(json!({"group":manager.group,"round":1,"protocol":2,"issue_id":key,"project_id":issue.cloud_project_id,"assignment_key":issue.metadata.0["collaboration_group_assignment_key"]}))));
    if manager.human() {
        let snapshot = &root["group"];
        if row_missing
            || member_id(snapshot) != member_id(&manager.group)
            || snapshot["leader"]["kind"] != "human"
            || member_id(&snapshot["leader"]) != manager.agent
        {
            return Err(denied());
        }
        manager.group = snapshot.clone();
    }
    let submitting = name == "submit_workflow_plan";
    let plan = submitting
        .then(|| plan::normalize(&a["plan"]))
        .transpose()?;
    let investigation = plan.as_ref().is_some_and(|v| v["investigation"] == true);
    if investigation
        && (manager.reply().is_none()
            || manager.intent["origin_context"]["dispatch_protocol_version"] != 2)
    {
        return Err(invalid(
            "Investigation requires a signed device manager reply",
        ));
    }
    if (!investigation && root["pending_reply"].is_object())
        || (row_missing && manager.group.get("snapshot_sha256").is_some())
        || !wegent_project_coordination::project_execution::dispatch::matches_group(
            &manager.group,
            &root["group"],
        )
    {
        return Err(denied());
    }
    manager.group = root["group"].clone();
    if comment_event {
        let reply = manager.reply().ok_or_else(denied)?;
        if name != "update_issue_status"
            || status != "active"
            || !manager.device.as_ref().is_some_and(|d| d.active(&issue))
            || root["comment_wait"]["armed"] != true
            || !crate::issue_assignment::current_comment_wait(&root, reply.execution)
        {
            return Err(denied());
        }
    }
    if let Some(reply) = manager.reply() {
        let device = manager.device.as_ref().ok_or_else(denied)?;
        if row_missing || (submitting && (status != "active" || !device.active(&issue))) {
            return Err(denied());
        }
        // A handoff closes the dispatch, not the Issue. Validate the newer
        // signed reply before replacing its receipt in this same transaction.
        if status == "completed" && root["manager_reply_execution_id"] != reply.execution {
            if name != "update_issue_status" || a["target_status"] != "completed" {
                return Err(denied());
            }
            crate::issue_assignment::require_review_followup(
                tx,
                &device.dispatch,
                &issue,
                root_row,
                &root,
                reply.comment,
            )
            .await?;
            status = "active".into();
            if let Some(fields) = root.as_object_mut() {
                fields.remove("final_decision");
            }
        }
        if !submitting {
            reply.claim(&mut root, root_row, &status)?;
        }
    } else if !root["manager_reply_execution_id"].is_null()
        || (status == "active"
            && root["manager_reply_comment_id"].is_i64()
            && !manager
                .device
                .as_ref()
                .is_some_and(|d| d.signed_dispatch && d.active(&issue)))
    {
        return Err(denied());
    }
    let mut effects = Effects::default();
    let mut next = "active";
    let result = if let Some(plan) = plan {
        let round = plan["round_id"]
            .as_str()
            .ok_or_else(|| invalid("Missing round"))?;
        let mid = coordination_key(
            "manager_assignment",
            &[&issue.cloud_project_id, key, &manager.dispatch, round],
        );
        let mut input = json!([user.id, manager.agent, plan["items"]]);
        if manager.human() && !manager.intent["origin_context"]["runner_selection"].is_null() {
            input
                .as_array_mut()
                .unwrap()
                .push(manager.intent["origin_context"]["runner_selection"].clone());
        }
        input.sort_all_objects();
        let digest = hash(crate::json_compat::python_json_compact(&input));
        let previous:Option<(Json<Value>,)>=tx.fetch_optional("SELECT metadata FROM project_chat_messages WHERE message_id=? AND project_id=? AND task_id=? FOR UPDATE",(mid.as_str(),issue.cloud_project_id.as_str(),key)).await.map_err(internal)?;
        if let Some(reply) = manager.reply() {
            if investigation {
                reply.admit_investigation(
                    &mut root,
                    root_row,
                    &mid,
                    previous.as_ref().map(|(Json(v),)| v),
                )?;
            } else {
                reply.admit_plan(
                    &mut root,
                    root_row,
                    &status,
                    &mid,
                    previous.as_ref().map(|(Json(v),)| v),
                )?;
            }
        }
        if let Some((Json(prior),)) = previous {
            manager.receipt(&prior, &digest, "request_digest")?;
            return Ok(Completion::Rollback((
                prior["submission_result"].clone(),
                effects,
            )));
        }
        let previous_batch = manager
            .open(
                tx,
                lookup.mysql,
                &issue.cloud_project_id,
                &issue.id,
                &root,
                &status,
            )
            .await?;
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
                    effects,
                )));
            }
        }
        let (result, assignments, notices) = Box::pin(plan::submit(
            tx,
            lookup,
            resources.erp,
            user,
            &issue,
            &manager,
            &plan,
            &mid,
        ))
        .await?;
        effects.pending = notices;
        effects.wake.extend(
            assignments
                .iter()
                .filter_map(|v| v["execution_id"].as_i64()),
        );
        let frontend = resources.frontend_url.trim_end_matches('/');
        let execution_url = task_id.map(|task_id| format!("{frontend}/chat?taskId={task_id}"));
        let mut data = json!({"execution_url":execution_url,"request_digest":digest,"submission_result":result,"dispatch_role":"manager","activity_type":"manager_assignment","dispatch_id":manager.dispatch,"manager_runtime_task_id":manager.turn,"coordination_round_id":round,"dispatch_assignments":assignments,"backend_task_id":task_id});
        if let Some(reply) = manager.reply() {
            if investigation {
                data["investigation_execution_id"] = json!(reply.execution);
                data["investigation_comment_id"] = json!(reply.comment);
                data["investigation_question_id"] = root
                    .get("pending_reply")
                    .filter(|q| q.is_object())
                    .unwrap_or(&root["manager_answer"]["question"])["question_id"]
                    .clone();
                data["manager_reply_execution_id"] = root["manager_reply_execution_id"].clone();
                if !root["pending_reply"].is_object() {
                    data["manager_reply_comment_id"] = root["manager_reply_comment_id"].clone();
                }
            } else {
                reply.hand_back(&mut root, &mut data);
            }
        }
        manager.message(tx, &issue, &mid, &mid, "", data).await?;
        if let Some(batch) = previous_batch
            && let Some(planning) =
                finish_planning(tx, &issue.cloud_project_id, &issue.id, batch).await?
        {
            effects.publish.push(planning);
        }
        effects.publish.push(mid.clone());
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
            if manager.human() { "human" } else { "agent" },
            manager.agent,
            if manager.human() {
                a["round_id"].clone()
            } else {
                Value::Null
            },
            a["idempotency_key"],
            target,
            a["reason"],
            comment
        ])));
        let progress = manager.reply().is_some() && target == "in_progress" && status == "active";
        let receipt = if progress {
            "progress_decision"
        } else {
            "final_decision"
        };
        let prior = &root[receipt];
        if !prior.is_null() {
            manager.receipt(prior, &digest, "digest")?;
            return Ok(Completion::Rollback((
                json!(board.read(tx, resources.user_reader, key).await?),
                effects,
            )));
        }
        let public = manager.decision_comment(comment)?;
        let previous_batch = manager
            .open(
                tx,
                lookup.mysql,
                &issue.cloud_project_id,
                &issue.id,
                &root,
                &status,
            )
            .await?;
        let item = if *target == issue.status {
            board.read(tx, resources.user_reader, key).await?
        } else {
            board
                .manager_status(
                    tx,
                    resources.user_reader,
                    key,
                    issue.version,
                    target.as_str().ok_or_else(|| invalid("Invalid status"))?,
                )
                .await?
        };
        if !progress
            && let Some(device) = &manager.device
            && !device.dispatch.terminal()
        {
            let completed = Box::pin(crate::issue_assignment::complete_manager_dispatch(
                tx,
                lookup.mysql,
                &device.dispatch,
                a["reason"].as_str(),
            ))
            .await
            .map_err(internal)?;
            effects.completed = completed.messages;
            effects.pending.extend(completed.notices);
        }
        let mut comment_id = None;
        if !comment.is_empty() {
            let client = hash(format!(
                "manager-decision:{}:{}",
                manager.dispatch,
                a["idempotency_key"].as_str().unwrap_or_default()
            ));
            let mut data = json!({"dispatch_role":"manager","activity_type":"manager_status_comment","dispatch_id":manager.dispatch,"target_status":target,"reason":a["reason"],"manager_runtime_task_id":manager.turn});
            public.record_digest(&mut data);
            let message_id = match manager.reply() {
                Some(reply) => manager_reply_decision_id(
                    &issue.cloud_project_id,
                    key,
                    &manager.dispatch,
                    reply.execution,
                    receipt,
                ),
                None => store::new_uuid(),
            };
            let inserted = manager
                .message(tx, &issue, &message_id, &client, &public.text, data)
                .await?;
            comment_id = Some(inserted);
            effects.publish.push(message_id);
        }
        if !progress
            && let Some(batch) = previous_batch
            && let Some(planning) =
                finish_planning(tx, &issue.cloud_project_id, &issue.id, batch).await?
        {
            effects.publish.insert(0, planning);
        }
        if !progress {
            next = "completed";
            if let Some(fields) = root.as_object_mut() {
                fields.remove("manager_answer");
            }
        }
        root[receipt] = json!({"digest":digest,"manager_runtime_task_id":manager.turn,"comment_id":comment_id,"response":{"item":item,"comment":null}});
        if target == "in_review" && comment_id.is_none() {
            // Message timestamps have second precision. Keep the Issue's exact
            // message boundary even when the decision has no public comment.
            let last: Option<(i64,)> = tx.fetch_optional(
                "SELECT id FROM project_chat_messages WHERE task_id=? ORDER BY id DESC LIMIT 1 FOR UPDATE",
                (key,),
            ).await.map_err(internal)?;
            root[receipt]["review_after_id"] = json!(last.map_or(root_row, |(id,)| id));
        }
        json!(item)
    };
    let activity = message_activity_key(&root_id);
    tx.execute("INSERT INTO project_chat_messages(project_id,sender_type,sender_id,sender_name,message_id,runtime_activity_key,message_type,status,content,metadata) VALUES('','','','',?,?,'coordination',?,'',?) ON DUPLICATE KEY UPDATE status=VALUES(status),metadata=VALUES(metadata),updated_at=CURRENT_TIMESTAMP",(root_id,activity,next,Json(root))).await.map_err(internal)?;
    // Confirm GitLab last, while the Issue lock still serializes decisions.
    // A retry can adopt the same label if the provider succeeded but commit failed.
    if name == "update_issue_status" && project.task_provider() == "gitlab" {
        let ctx = brz_http_server::Context::current();
        let http = resources.attachment_http.with_context(&ctx);
        let group = member_id(&manager.group);
        let transition = wegent_project_coordination::loop_item_pages::GitLabManagerStatus {
            item: key,
            group: &group,
            previous: &issue.status,
            target: a["target_status"]
                .as_str()
                .ok_or_else(|| invalid("Invalid status"))?,
        };
        tokio::time::timeout(
            std::time::Duration::from_secs(8),
            Box::pin(transition.sync(
                &http,
                &resources.auth.jwt_key,
                &TransactionView::new(tx, lookup.mysql),
                &project,
                role,
                user.id,
            )),
        )
        .await
        .map_err(|_| {
            Error::detail(
                brz_http_server::StatusCode::GATEWAY_TIMEOUT,
                "GitLab status confirmation timed out",
            )
        })??;
    }
    Ok(Completion::Commit((result, effects)))
}

struct Batch {
    id: i64,
    agent: String,
    metadata: Value,
}

struct Planning {
    agent: String,
    dispatch: String,
    round: String,
    runtime_task: String,
}

impl Batch {
    fn planning(&self) -> Option<Planning> {
        let field = |key: &str| {
            self.metadata[key]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        if self.agent.is_empty() {
            return None;
        }
        Some(Planning {
            agent: self.agent.clone(),
            dispatch: field("dispatch_id")?,
            round: field("coordination_round_id")?,
            runtime_task: field("manager_runtime_task_id")?,
        })
    }
}

async fn load_batch(
    tx: &mut Tx,
    project_id: &str,
    issue_id: &str,
    batch_id: &str,
) -> Result<Batch, Error> {
    let batch: Option<(i64, String, Json<Value>)> = tx
        .fetch_optional(
            "SELECT id, agent_id, metadata FROM project_chat_messages \
             WHERE message_id=? AND project_id=? AND task_id=? LIMIT 1 FOR UPDATE",
            (batch_id, project_id, issue_id),
        )
        .await
        .map_err(internal)?;
    let (id, agent, Json(metadata)) =
        batch.ok_or_else(|| invalid("Assigned work is still pending"))?;
    Ok(Batch {
        id,
        agent,
        metadata,
    })
}

/// Close the pending planning card for the round that just handed off work.
async fn finish_planning(
    tx: &mut Tx,
    project_id: &str,
    issue_id: &str,
    planning: Planning,
) -> Result<Option<String>, Error> {
    let Planning {
        agent,
        dispatch,
        round,
        runtime_task,
    } = &planning;
    let (dispatch, round) = (dispatch.as_str(), round.as_str());
    let resume_id = manager_resume_id(dispatch, round);
    let row: Option<(String, Json<Value>)> = tx
        .fetch_optional(
            "SELECT status,metadata FROM project_chat_messages \
             WHERE message_id=? AND project_id=? AND task_id=? AND sender_type='agent' \
             AND agent_id=? AND runtime_task_id=? AND status IN ('pending','streaming') \
             AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) \
             FOR UPDATE",
            (
                resume_id.as_str(),
                project_id,
                issue_id,
                agent.as_str(),
                runtime_task.as_str(),
            ),
        )
        .await
        .map_err(internal)?;
    let Some((_, Json(activity))) = row else {
        return Ok(None);
    };
    if activity["activity_type"] != "manager_execution"
        || activity["dispatch_id"] != dispatch
        || activity["coordination_round_id"] != round
    {
        return Ok(None);
    }
    let activity = complete_planning_metadata(activity, dispatch, round);
    tx.execute(
        "UPDATE project_chat_messages SET status='completed', metadata=? \
         WHERE message_id=? AND project_id=? AND task_id=?",
        (Json(activity), resume_id.as_str(), project_id, issue_id),
    )
    .await
    .map_err(internal)?;
    Ok(Some(resume_id))
}

fn complete_planning_metadata(mut activity: Value, dispatch: &str, round: &str) -> Value {
    activity["run_status"] = json!("succeeded");
    activity["runtime_turn_id"] = json!(manager_round_turn(dispatch, round));
    activity["activity_at"] =
        json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, false));
    activity
}

async fn authorize(
    mut tx: &mut Tx,
    lookup: ResourceLookup<'_>,
    task_store: &Arc<dyn TaskStore>,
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
    let (row, _) = dispatch_execution(tx, issue, &dispatch, None).await?;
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
        || !robot::authority::authorized_on(lookup, tx, &row, issue)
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
    let tables = task_store.table_templates();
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
        device: None,
        intent: row.intent(),
        dispatch,
        turn,
        first,
        has_device_turn: false,
        live,
    })
}
impl Manager {
    fn decision_comment<'a>(&self, comment: &'a str) -> Result<CommentBody<'a>, Error> {
        // A decision is intentionally public. Preserve it whenever it fits,
        // and never silently shorten a human decision or a directed reply.
        let automatic = !self.human()
            && self.reply().is_none()
            && self.intent["origin_context"]["comment_trigger_message_id"].is_null();
        CommentBody::decision(comment, automatic)
    }

    fn reply(&self) -> Option<&DecisionReply> {
        self.device.as_ref()?.reply.as_ref()
    }
    fn human(&self) -> bool {
        self.execution == 0
    }
    fn receipt(&self, previous: &Value, digest: &str, field: &str) -> Result<(), Error> {
        if (!self.live && previous["manager_runtime_task_id"] != self.turn)
            || previous[field] != digest
        {
            return Err(invalid("Manager receipt conflict"));
        }
        Ok(())
    }
    fn follows_batch(&self, batch: &Batch, root: &Value) -> bool {
        let meta = &batch.metadata;
        batch.agent == self.agent
            && meta["dispatch_id"] == self.dispatch
            && meta["activity_type"] == "manager_assignment"
            && meta["coordination_round_id"].as_str().is_some_and(|round| {
                !round.is_empty()
                    && match self.reply() {
                        Some(reply) => {
                            reply.comment > batch.id
                                || (crate::project_activity_comments::investigation_matches(
                                    root, meta,
                                ) && root["manager_reply_execution_id"] == reply.execution
                                    && (self.first == manager_round_turn(&self.dispatch, round)
                                        || (root["manager_answer"]["execution_id"]
                                            == reply.execution
                                            && root["manager_answer"]["comment_id"]
                                                == reply.comment)))
                        }
                        None => self.first == manager_round_turn(&self.dispatch, round),
                    }
            })
    }

    async fn open(
        &self,
        tx: &mut Tx,
        mysql: &MysqlService,
        project: &str,
        issue: &str,
        root: &Value,
        status: &str,
    ) -> Result<Option<Planning>, Error> {
        if !self.live
            || status != "active"
            || (self.human() && root["round"].as_u64().unwrap_or(1).to_string() != self.turn)
            || root["last_manager_turn"] == self.first
            || (root["last_manager_run"] == self.turn
                && (!self.has_device_turn || !root["last_batch"].is_string()))
        {
            return Err(invalid("Manager turn is closed"));
        }
        let Some(id) = root["last_batch"].as_str() else {
            return Ok(None);
        };
        let batch = load_batch(tx, project, issue, id).await?;
        if (self.has_device_turn && !self.follows_batch(&batch, root))
            || (!self.has_device_turn && !batch.metadata["manager_answer_execution_id"].is_null())
        {
            return Err(Error::detail(
                StatusCode::CONFLICT,
                "Manager turn does not follow the current round",
            ));
        }
        if !manager_round_finished(
            &TransactionView::new(tx, mysql),
            project,
            issue,
            &batch.metadata,
            &self.intent["origin_context"],
        )
        .await
        .map_err(internal)?
        {
            return Err(invalid("Assigned work is still pending"));
        }
        Ok(batch.planning())
    }
    async fn message(
        &self,
        tx: &mut Tx,
        issue: &store::Node,
        id: &str,
        client: &str,
        content: &str,
        data: Value,
    ) -> Result<i64, Error> {
        // The device claim already bound this conversation. Each assignment and
        // status comment references it without taking over the execution key.
        let device = self
            .device
            .as_ref()
            .map_or("", |d| d.conversation_device.as_str());
        insert_message_on(
            tx,
            &InsertMessage {
                message_id: id,
                client_message_id: client,
                project_id: &issue.cloud_project_id,
                task_id: &issue.id,
                sender_type: if self.human() { "user" } else { "agent" },
                sender_id: &self.agent,
                sender_name: &self.name,
                message_type: "text",
                content,
                metadata: data,
                trigger_message_id: "",
                reply_to_message_id: "",
                thread_root_message_id: "",
                agent_id: if self.human() { "" } else { &self.agent },
                runtime_device_id: device,
                runtime_task_id: if self.human() { "" } else { &self.turn },
                runtime_activity_key: "",
                status: "completed",
            },
        )
        .await
        .map_err(internal)
    }
}

async fn dispatch_execution(
    tx: &mut Tx,
    issue: &store::Node,
    dispatch: &str,
    signed_manager: Option<i64>,
) -> Result<(robot::model::Execution, bool), Error> {
    // A later execution for this dispatch supersedes a signed manager. Keep it
    // visible even if its lease has expired, and lock the latest row only.
    let scope = signed_manager
        .map(|id| format!("id >= {id} AND "))
        .unwrap_or_default();
    let sql = format!(
        "SELECT {}, COALESCE(lease_expires_at>UTC_TIMESTAMP(6), FALSE) AS lease_current FROM loop_item_executions WHERE {scope}loop_item_id=? AND cloud_project_id=? AND JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,'{{}}'),'$.origin_context.dispatch_id'))=? AND JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,'{{}}'),'$.runtime_selection.executor_kind'))='collaboration_group_dispatch' ORDER BY id DESC LIMIT 1 FOR UPDATE",
        robot::model::COLUMNS
    );
    let row: MysqlRow = tx
        .fetch_optional(
            sql,
            (issue.id.as_str(), issue.cloud_project_id.as_str(), dispatch),
        )
        .await
        .map_err(internal)?
        .ok_or_else(denied)?;
    let current = row.get_required("lease_current").map_err(internal)?;
    Ok((
        robot::model::Execution::from_mysql_row(row).map_err(internal)?,
        current,
    ))
}

#[cfg(test)]
mod tests;
