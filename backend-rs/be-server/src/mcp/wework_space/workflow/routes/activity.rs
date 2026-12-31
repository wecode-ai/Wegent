// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use crate::{
    issue_assignment::repository,
    socketio::{device_pull::resume_profiles, device_pull_claim::same_runtime_device},
};
use brz_http_server::HttpResponse;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_project_coordination::{
    loop_tasks::task_binding::{TaskBindingInput, bind_on},
    project_chat_message::{MESSAGE_COLUMNS, MessageRow, message_view, runtime_activity_key},
};

struct Report<'a> {
    issue: &'a str,
    dispatch: &'a str,
    round: &'a str,
    device: &'a str,
    runtime: &'a str,
    manager: bool,
    refresh: bool,
    body: &'a Value,
}
impl<'a> Report<'a> {
    fn check_dispatch(&self, status: &str) -> Result<(), Error> {
        // Both session and device refresh publish a manager activity first.
        // Members can still report their final outcome during cancellation.
        if self.manager && !matches!(status, "claimed" | "running") {
            return Err(Error::detail(
                StatusCode::GONE,
                "Collaboration dispatch is no longer active",
            ));
        }
        Ok(())
    }

    fn activity_key(&self, message_id: &str) -> Result<String, Error> {
        if self.manager {
            // The initial execution already owns the session key. Each resumed
            // turn has its own deterministic message within that conversation.
            Ok(message_activity_key(message_id))
        } else {
            runtime_activity_key(self.device, self.runtime, "").ok_or_else(denied)
        }
    }

    fn parse(body: &'a Value) -> Result<Self, Error> {
        let manager = body["role"] == "manager";
        if !manager {
            field(body, "assignment_id", 128)?;
            if !matches!(
                body["status"].as_str(),
                Some("running" | "completed" | "failed" | "cancelled")
            ) {
                return Err(invalid("Invalid member status"));
            }
            for (name, limit) in [("result", 100000), ("error", 2000)] {
                if body
                    .get(name)
                    .is_some_and(|v| v.as_str().is_none_or(|s| s.chars().count() > limit))
                {
                    return Err(invalid(name));
                }
            }
        }
        Ok(Self {
            issue: field(body, "loop_item_id", 64)?,
            dispatch: field(body, "dispatch_id", 255)?,
            round: field(body, "round_id", 128)?,
            device: field(body, "runtime_device_id", 255)?,
            runtime: field(body, "runtime_task_id", 255)?,
            manager,
            refresh: manager && body["refresh_runtime_profiles"] == true,
            body,
        })
    }
}

#[test]
fn inactive_dispatch_stops_manager_publication_but_accepts_member_outcomes() {
    let mut body = json!({
        "loop_item_id":"issue", "role":"manager", "dispatch_id":"d",
        "round_id":"r1", "runtime_device_id":"device", "runtime_task_id":"session"
    });
    for refresh in [true, false] {
        body["refresh_runtime_profiles"] = json!(refresh);
        let report = Report::parse(&body).unwrap();
        for status in ["claimed", "running"] {
            report.check_dispatch(status).unwrap();
        }
        for status in ["cancel_requested", "cancelled", "completed", "failed"] {
            assert_eq!(
                report.check_dispatch(status).unwrap_err().status(),
                StatusCode::GONE
            );
        }
    }
    body["role"] = json!("member");
    body["assignment_id"] = json!("a");
    body["status"] = json!("cancelled");
    Report::parse(&body)
        .unwrap()
        .check_dispatch("cancel_requested")
        .unwrap();
}

#[test]
fn manager_rounds_share_a_session_but_only_retries_share_an_activity() {
    let body = json!({
        "loop_item_id":"issue", "role":"manager", "dispatch_id":"d",
        "round_id":"r1", "runtime_device_id":"device", "runtime_task_id":"session"
    });
    let report = Report::parse(&body).unwrap();
    let key = |round| {
        report
            .activity_key(&manager_resume_id(report.dispatch, round))
            .unwrap()
    };
    let initial = runtime_activity_key("device", "session", "").unwrap();
    assert_ne!(key("r1"), initial);
    assert_ne!(key("r1"), key("r2"));
    assert_eq!(
        key("r1"),
        hash("message\0".to_owned() + &hash("manager-resume:d:r1"))
    );
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/executions/assignment-status")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn assignment_status(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    project_id: i64,
    #[auth] user: TransactionFlexibleUser,
    mut body: Value,
) -> Result<HttpResponse<Value>, Error> {
    normalize(&mut body)?;
    let report = Report::parse(&body)?;
    if report.refresh && !matches!(user, TransactionFlexibleUser::Session(_)) {
        return Err(Error::forbidden(
            "Runtime profiles require the owner's session",
        ));
    }
    let lookup = ResourceLookup {
        mysql,
        redis: redis.as_ref(),
        entity_resolvers: resolvers,
    };
    let refresh = report.refresh;
    let AppliedReport {
        row,
        changed,
        dispatch,
        renewed_claim,
    } = run(
        mysql,
        async move |tx| {
            let actor = flexible_user_in_transaction(tx, user)
                .await
                .map_err(session_auth_error)?;
            let board = Board {
                lookup,
                actor: &actor,
                project: project_id,
            };
            Ok(Completion::Commit(
                Box::pin(apply(tx, &board, &report)).await?,
            ))
        },
        Error::internal,
    )
    .await?;
    let view = message_view(&row);
    if changed {
        crate::project_activity_comments::publish_created_message(redis.as_ref(), &view).await;
    }
    let mut result = json!({"message":view,"changed":changed});
    if refresh {
        result["runtime_profiles"] =
            resume_profiles(lookup, auth_config, erp.as_ref(), &dispatch, renewed_claim)
                .await
                .map_err(|_| {
                    Error::detail(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "Collaboration Runtime profiles are unavailable",
                    )
                })?;
    }
    HttpResponse::new(result)
        .header("cache-control", "no-store")
        .map_err(internal)
}

struct AppliedReport {
    row: MessageRow,
    changed: bool,
    dispatch: robot::model::Execution,
    renewed_claim: Option<i64>,
}

async fn apply(tx: &mut Tx, board: &Board<'_>, r: &Report<'_>) -> Result<AppliedReport, Error> {
    let project = board.project.to_string();
    let issue = store::locked(tx, "task", r.issue)
        .await
        .map_err(internal)?
        .filter(|v| v.cloud_project_id == project)
        .ok_or_else(denied)?;
    board.manager_project(tx).await?;
    if current_dispatch_id(&issue.metadata.0).as_deref() != Some(r.dispatch) {
        return Err(denied());
    }
    let (run, _) = dispatch_execution(tx, &issue, r.dispatch, None).await?;
    let owner = run.executor_owner_user_id;
    if owner != i64::from(board.actor.id)
        || run.runtime_device_id.is_empty()
        || run.runtime_task_id.is_empty()
        || (run.runtime_device_id != r.device
            && !same_runtime_device(board.lookup.mysql, owner, &run.runtime_device_id, r.device)
                .await
                .map_err(internal)?)
    {
        return Err(denied());
    }
    let origin = robot::authority::authorized_context_on(board.lookup, tx, &run, &issue)
        .await
        .map_err(internal)?
        .ok_or_else(denied)?;
    r.check_dispatch(&run.status)?;
    let batch = coordination_key(
        "manager_assignment",
        &[&project, r.issue, r.dispatch, r.round],
    );
    let (card, mut data) = if r.manager {
        (
            resume(tx, board, &issue, r, &batch, &run, &origin).await?,
            Value::Null,
        )
    } else {
        let assignment = field(r.body, "assignment_id", 128)?;
        let (index, Json(mut entry)): (i64, Json<Value>) = tx
            .fetch_optional(
                "SELECT CAST(entry.ord - 1 AS SIGNED),
 JSON_EXTRACT(m.metadata, CONCAT('$.dispatch_assignments[',entry.ord - 1,']'))
FROM project_chat_messages m
JOIN JSON_TABLE(m.metadata, '$.dispatch_assignments[*]'
 COLUMNS(ord FOR ORDINALITY, assignment_id VARCHAR(128) PATH '$.assignment_id')) entry
 ON BINARY entry.assignment_id=BINARY ?
WHERE m.message_id=? AND m.project_id=? AND m.task_id=? AND m.agent_id=?
 AND m.metadata->>'$.activity_type'='manager_assignment'
 AND m.metadata->>'$.dispatch_id'=? AND m.metadata->>'$.coordination_round_id'=?
FOR UPDATE OF m",
                (
                    assignment,
                    batch.as_str(),
                    project.as_str(),
                    r.issue,
                    run.agent_id.as_str(),
                    r.dispatch,
                    r.round,
                ),
            )
            .await
            .map_err(internal)?
            .ok_or_else(|| Error::not_found("Collaboration assignment was not found"))?;
        (
            member(r, &mut entry, index.try_into().map_err(internal)?, &run)?,
            entry,
        )
    };
    let previous:Option<MessageRow>=tx.fetch_optional(format!("SELECT {MESSAGE_COLUMNS} FROM project_chat_messages WHERE message_id=? AND project_id=? AND task_id=? FOR UPDATE"),(card.id.as_str(),project.as_str(),r.issue)).await.map_err(internal)?;
    if let Some(old) = &previous {
        if old.runtime_task_id != r.runtime || old.agent_id != card.agent {
            return Err(denied());
        }
        if r.manager || !card.changed {
            return Ok(AppliedReport {
                row: previous.unwrap(),
                changed: false,
                dispatch: run,
                renewed_claim: None,
            });
        }
    }
    let renewed_claim =
        if r.manager && run.assigner_user_id != owner && origin["dispatch_protocol_version"] == 2 {
            Some(begin_shared_manager_turn(tx, &run).await?)
        } else {
            None
        };
    let mut meta = card.metadata;
    let binding = if let Some(id) = previous
        .as_ref()
        .and_then(|old| old.metadata.as_ref())
        .and_then(|m| m.0["task_binding_id"].as_str())
    {
        id.to_owned()
    } else {
        let item = repository::refresh_on(&mut &mut *tx, r.issue)
            .await
            .map_err(internal)?;

        bind_on(
            tx,
            &item,
            board.actor.id,
            &TaskBindingInput {
                device_id: r.device,
                task_id: r.runtime,
                task_title: Some(&card.name),
                backend_task_id: None,
                stand_in_conversation_id: None,
                metadata: meta.clone(),
            },
        )
        .await
        .map_err(internal)?
    };
    meta["task_binding_id"] = json!(binding);
    if let Some(index) = card.index {
        data["task_binding_id"] = json!(binding);
        tx.execute(
            "UPDATE project_chat_messages SET metadata=JSON_SET(metadata,?,CAST(? AS JSON)),updated_at=now() WHERE message_id=?",
            (format!("$.dispatch_assignments[{index}]"),Json(data), batch),
        )
        .await
        .map_err(internal)?;
    } else if !card.investigation {
        plan::project_owner(
            tx,
            &issue,
            run.assigner_user_id.try_into().map_err(internal)?,
            Some(&card.agent),
            &card.name,
            &json!({"assignee_type":"agent","agent_id":card.agent,"agent_name":card.name}),
            None,
        )
        .await?;
    }
    if previous.is_some() {
        tx.execute("UPDATE project_chat_messages SET metadata=JSON_MERGE_PATCH(metadata,CAST(? AS JSON)),status=?,content=?,updated_at=now() WHERE message_id=?",(Json(meta),card.status,card.content,card.id.as_str())).await.map_err(internal)?;
    } else {
        let key = r.activity_key(&card.id)?;
        tx.execute("INSERT INTO project_chat_messages(message_id,client_message_id,project_id,task_id,sender_type,sender_id,sender_name,message_type,content,metadata,agent_id,runtime_device_id,runtime_task_id,runtime_activity_key,status,trigger_message_id,reply_to_message_id,thread_root_message_id) VALUES(?,?,?,?,'agent',?,?,'text',?,?,?,?,?,?,?,'','','')",(card.id.as_str(),card.id.as_str(),project,r.issue,card.agent.as_str(),card.name,card.content,Json(meta),card.agent.as_str(),r.device,r.runtime,key,card.status)).await.map_err(internal)?;
    }
    let row = tx
        .fetch_one(
            format!("SELECT {MESSAGE_COLUMNS} FROM project_chat_messages WHERE message_id=?"),
            (card.id,),
        )
        .await
        .map_err(internal)?;
    Ok(AppliedReport {
        row,
        changed: true,
        dispatch: run,
        renewed_claim,
    })
}

/// Waiting for a member can outlive the initial manager lease. Only the device
/// owner's first publication of a verified, finished round starts a new lease.
/// This invalidates the prior callback even on the same device and session.
/// Duplicate reports return the existing activity without rotating the claim.
async fn begin_shared_manager_turn(
    tx: &mut Tx,
    run: &robot::model::Execution,
) -> Result<i64, Error> {
    use crate::socketio::execution_aggregate::DEFAULT_LEASE_SECONDS;
    let claim = run.version.checked_add(1).ok_or_else(denied)?;
    let changed = tx
        .execute(
            "UPDATE loop_item_executions SET
         execution_payload=JSON_SET(execution_payload,'$.shared_task_claim',?),
         heartbeat_at=UTC_TIMESTAMP(6),
         lease_expires_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)),
         sync_state='in_sync',termination_reason='',error_message='',
         version=version+1,updated_at=UTC_TIMESTAMP(6)
         WHERE id=? AND version=? AND status IN ('claimed','running')
         AND JSON_EXTRACT(execution_payload,'$.shared_task_claim')>0
         AND COALESCE(termination_reason,'') IN ('','start_confirmation_timeout')",
            (claim, DEFAULT_LEASE_SECONDS, run.id, run.version),
        )
        .await
        .map_err(internal)?;
    if changed.rows_affected != 1 {
        return Err(denied());
    }
    Ok(claim)
}

struct Card {
    investigation: bool,
    id: String,
    agent: String,
    name: String,
    index: Option<usize>,
    metadata: Value,
    status: String,
    content: String,
    changed: bool,
}
fn member(
    r: &Report<'_>,
    entry: &mut Value,
    index: usize,
    run: &robot::model::Execution,
) -> Result<Card, Error> {
    let assignment = field(r.body, "assignment_id", 128)?;
    if entry["assignee_type"] != "agent" || entry["assignment_id"] != assignment {
        return Err(denied());
    }
    if r.runtime != format!("{}-member-{}-{assignment}", run.runtime_task_id, r.round)
        || !entry["execution_id"].is_null()
    {
        return Err(denied());
    }
    let status = field(r.body, "status", 16)?;
    let result = r.body["result"].as_str().unwrap_or_default();
    let error = r.body["error"].as_str().unwrap_or_default();
    let mut changed = false;
    for (key, value) in [
        ("runtime_task_id", r.runtime),
        ("runtime_device_id", r.device),
        ("status", status),
        ("result", result),
        ("error", error),
    ] {
        if entry[key] != value {
            entry[key] = json!(value);
            changed = true;
        }
    }
    Ok(Card {
        investigation: false,
        id: hash(format!("{}\0{}\0{assignment}", r.dispatch, r.round)),
        agent: field(entry, "agent_id", 128)?.into(),
        name: entry["agent_name"].as_str().unwrap_or("AI").into(),
        index: Some(index),
        metadata: json!({"activity_type":"member_execution","dispatch_role":"member","dispatch_id":r.dispatch,"coordination_round_id":r.round,"assignment_id":assignment,"workflow_stage_id":entry["workflow_stage_id"],"workflow_task_title":entry["task_title"],"run_status":status,"error":error}),
        status: if status == "running" {
            "streaming"
        } else {
            status
        }
        .into(),
        content: result.into(),
        changed,
    })
}

fn resume_allowed(root: &Value, batch: &Value) -> bool {
    if batch["investigation_execution_id"]
        .as_i64()
        .is_some_and(|id| id > 0)
    {
        return crate::project_activity_comments::investigation_matches(root, batch);
    }
    !root["pending_reply"].is_object() && root["manager_reply_execution_id"].is_null()
}

#[test]
fn only_investigation_may_resume_with_unchanged_confirmation() {
    let waiting = json!({"pending_reply":{"question_id":3}});
    let mut batch = json!({"investigation_execution_id":4,"investigation_question_id":3});
    assert!(!resume_allowed(&waiting, &json!({})));
    assert!(resume_allowed(&waiting, &batch));
    let answered = json!({"manager_reply_execution_id":5});
    assert!(!resume_allowed(&answered, &batch));
    let mut admitted = json!({"manager_reply_execution_id":5,"manager_reply_comment_id":6,"manager_answer":{"execution_id":5,"comment_id":6,"question":{"question_id":3}}});
    assert!(resume_allowed(&admitted, &batch));
    batch["manager_reply_execution_id"] = json!(4);
    batch["manager_reply_comment_id"] = json!(6);
    assert!(resume_allowed(&admitted, &batch));
    batch["manager_reply_comment_id"] = json!(7);
    assert!(!resume_allowed(&admitted, &batch));
    batch["manager_reply_comment_id"] = json!(6);
    admitted["manager_answer"]["question"]["question_id"] = json!(2);
    assert!(!resume_allowed(&admitted, &batch));
    batch["manager_reply_execution_id"] = json!(2);
    assert!(!resume_allowed(&waiting, &batch));
    let mut restored = json!({"pending_reply":{"question_id":3,"after_comment_id":6}});
    assert!(resume_allowed(&restored, &batch));
    restored["pending_reply"]["question_id"] = json!(4);
    assert!(!resume_allowed(&restored, &batch));
    batch["investigation_question_id"] = Value::Null;
    batch["manager_reply_execution_id"] = json!(5);
    assert!(resume_allowed(&answered, &batch));
}

async fn resume(
    tx: &mut Tx,
    board: &Board<'_>,
    issue: &store::Node,
    r: &Report<'_>,
    batch: &str,
    run: &robot::model::Execution,
    origin: &Value,
) -> Result<Card, Error> {
    let root = coordination_key(
        "issue_coordination",
        &[&issue.cloud_project_id, r.issue, r.dispatch],
    );
    let (Json(meta),):(Json<Value>,)=tx.fetch_optional("SELECT metadata FROM project_chat_messages WHERE message_id=? AND message_type='coordination' AND status='active' FOR UPDATE",(root,)).await.map_err(internal)?.ok_or_else(denied)?;
    let conflict = || {
        Error::detail(
            StatusCode::CONFLICT,
            "Manager resume does not match a finished round",
        )
    };
    if meta["last_batch"] != batch {
        return Err(conflict());
    }
    let batch = load_batch(tx, &issue.cloud_project_id, r.issue, batch).await?;
    let data = &batch.metadata;
    if !resume_allowed(&meta, data) {
        return Err(conflict());
    }
    if batch.agent != run.agent_id
        || data["activity_type"] != "manager_assignment"
        || data["dispatch_id"] != r.dispatch
        || data["coordination_round_id"] != r.round
    {
        return Err(Error::not_found("Collaboration round was not found"));
    }
    let base = data["manager_runtime_task_id"]
        .as_str()
        .unwrap_or(&run.runtime_task_id);
    if (base != r.runtime
        && crate::project_activity_comments::next_manager(base, r.round) != r.runtime)
        || !manager_round_finished(
            &TransactionView::new(tx, board.lookup.mysql),
            &issue.cloud_project_id,
            r.issue,
            data,
            origin,
        )
        .await
        .map_err(internal)?
    {
        return Err(Error::detail(
            StatusCode::CONFLICT,
            "Manager resume does not match a finished round",
        ));
    }
    let agent = store::get_on(&mut &mut *tx, "chat_agent", &run.agent_id)
        .await
        .map_err(internal)?
        .filter(|a| a.cloud_project_id == issue.cloud_project_id && a.status == "active")
        .ok_or_else(denied)?;
    Ok(Card {
        investigation: data["investigation_execution_id"].is_i64(),
        id: manager_resume_id(r.dispatch, r.round),
        agent: run.agent_id.clone(),
        name: if agent.title.is_empty() {
            agent.name
        } else {
            agent.title
        },
        index: None,
        metadata: json!({"activity_type":"manager_execution","dispatch_role":"manager","dispatch_id":r.dispatch,"coordination_round_id":r.round,"manager_runtime_task_id":r.runtime}),
        status: "pending".into(),
        content: String::new(),
        changed: true,
    })
}
