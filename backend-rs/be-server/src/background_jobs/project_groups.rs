// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A collaboration assignment hands one immutable dispatch to its current
//! leader. The Runtime owns coordination after admission.

use super::{
    agents, assignments, authority, issues, notifications,
    queue::{self, Admission},
    routing,
    store::{self, Node},
};
use crate::background_jobs::robot::QueueContext;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use std::sync::Arc;
use wegent_project_coordination::loop_item_pages::IssuePageCache;

use anyhow::{Context, Result, bail};
use brz_mysql::{MysqlResult, MysqlService, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_project_coordination::{
    loop_item_executions::{ACTIVE_STATUSES, REVOCATION_NOTE_PREFIX},
    project_execution::{COLUMNS, Execution, cancel_locked_executions, dispatch::group_reference},
    project_group_access as group_access,
};

use group_access::member_id;
pub(crate) use group_access::{authorize, authorize_snapshot_on, current_dispatch, resolve_agent};

type Id = (i64,);

pub(crate) const COORDINATOR_NOTICE: &str =
    "你是这次协作的负责人。请打开事项，分配本轮任务并验收结果。";

// Keep the same independent routing inputs for every group member.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn runner_requirements(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    project_id: &str,
    issue: &Node,
    group: &Value,
    user: i64,
    selection: &Value,
    automatic: bool,
    session_environment_id: Option<&str>,
) -> Result<Value> {
    let mut requirements = serde_json::Map::new();
    let mut intersection: Option<std::collections::BTreeSet<i64>> = None;
    for member in
        std::iter::once(&group["leader"]).chain(group["members"].as_array().into_iter().flatten())
    {
        if member["kind"] != "agent" {
            continue;
        }
        let agent = resolve_agent(lookup.mysql, project_id, &member_id(member)).await?;
        if requirements.contains_key(&agent.id) {
            continue;
        }
        let mut config = agents::compile(lookup, erp.as_ref(), &agent, user).await?;
        let member_model =
            wegent_project_coordination::cloud_projects::project_member_model(group, member);
        if let Some(model) = member_model {
            if !config["execution_policy"].is_object() || model["runtime"] != config["runtime"] {
                bail!("RUNNER_RUNTIME_MISMATCH: Review the collaboration member model")
            }
            config["model_policy"] = json!({"mode":"user_select"});
        }
        if !config["execution_policy"].is_object() {
            continue;
        }
        let mut choices = json!({});
        for key in ["execution_policy", "model", "recovery_from_environment_id"] {
            if (key == "execution_policy" && config["execution_policy"]["mode"] == "user_select")
                || (key == "model" && config["model_policy"]["mode"] == "user_select")
                || key == "recovery_from_environment_id"
            {
                choices[key] = selection[key].clone();
            }
        }
        if let Some(model) = member_model {
            choices["model"] = model.clone();
        }
        let (route, candidates) = routing::resolve(
            lookup,
            &config,
            &agent.id,
            project_id,
            issue,
            user,
            &choices,
            automatic,
            session_environment_id,
            true,
        )
        .await?;
        intersection = Some(match intersection {
            None => candidates.collect(),
            Some(current) => candidates.filter(|id| current.contains(id)).collect(),
        });
        requirements.insert(agent.id, route);
    }
    if intersection.as_ref().is_some_and(|ids| ids.is_empty()) {
        bail!(
            "ISSUE_RUNNER_CONFLICT: No authorized runner satisfies all group members' environment and model policies"
        )
    }
    retain_compatible_binding(&mut requirements, intersection.as_ref());
    Ok(Value::Object(requirements))
}

fn retain_compatible_binding(
    requirements: &mut serde_json::Map<String, Value>,
    intersection: Option<&std::collections::BTreeSet<i64>>,
) {
    let recovery_from = requirements.values().find_map(|route| {
        route["recovery_from_environment_id"]
            .as_str()
            .and_then(|id| id.parse::<i64>().ok())
    });
    if recovery_from.is_some_and(|bound| intersection.is_some_and(|ids| ids.contains(&bound))) {
        for route in requirements.values_mut() {
            if let Some(route) = route.as_object_mut() {
                route.remove("recovery_from_environment_id");
            }
        }
    }
}

pub(crate) struct GroupAssignment {
    pub issue: Node,
    pub group: Value,
    pub key: String,
    pub actor: i64,
    pub admission: Option<Admission>,
    pub automation: Value,
}

pub(crate) enum AdmissionPolicy {
    OnAssignmentChange,
    Independent,
    Resume,
}

fn coordination_id(project: &Node, issue: &Node) -> Option<String> {
    let dispatch = group_access::current_dispatch_id(&issue.metadata.0)?;
    Some(group_access::coordination_key(
        "issue_coordination",
        &[&project.id, &issue.id, &dispatch],
    ))
}

// The coordination root owns the immutable group snapshot. The native Issue
// carries just the group ID and name, while an external index stores a numeric ID.
async fn current_key(
    mysql: &MysqlService,
    project: &Node,
    issue: &Node,
    group: &Value,
) -> Result<Option<String>> {
    let metadata = &issue.metadata.0;
    if member_id(&metadata["collaboration_group"]) != member_id(group) {
        return Ok(None);
    }
    let Some(id) = coordination_id(project, issue) else {
        return Ok(None);
    };
    let version = group["version"]
        .as_i64()
        .context("Missing collaboration group version")?;
    let matched: Option<Id> = mysql.fetch_optional(
        "SELECT 1 FROM project_chat_messages WHERE message_id=? AND message_type='coordination' \
         AND JSON_EXTRACT(metadata,'$.group.version')=?",
        (id, version),
    ).await?;
    Ok(matched.and_then(|_| {
        metadata["collaboration_group_assignment_key"]
            .as_str()
            .map(str::to_owned)
    }))
}

pub(crate) fn manual_scope(issue_id: &str, key: &str) -> String {
    format!("collaboration-group:{issue_id}:{key}")
}

/// The Issue lock fences both replacement and claim. Manual assignments and
/// automation use different queue scopes. Only revoke the outgoing dispatch.
pub(crate) async fn replace_dispatch_on(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    issue_id: &str,
    metadata: &Value,
    next_key: Option<&str>,
    keep_dispatch: Option<i64>,
) -> MysqlResult<bool> {
    let Some(key) = metadata["collaboration_group_assignment_key"]
        .as_str()
        .filter(|key| !key.is_empty())
    else {
        return Ok(next_key.is_some());
    };
    if Some(key) == next_key {
        return Ok(false);
    }
    stop_dispatch_on(tx, project_id, issue_id, metadata, key, keep_dispatch).await?;
    Ok(true)
}

// A requested cancellation is not a stopped runtime. Return only the rows
// that need confirmation, including stops requested by an earlier caller.
async fn stop_dispatch_on(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    issue_id: &str,
    metadata: &Value,
    key: &str,
    keep_dispatch: Option<i64>,
) -> MysqlResult<Vec<Execution>> {
    let statuses = ACTIVE_STATUSES.map(quote_sql_literal).join(",");
    let mut previous: Vec<Execution> = tx
        .fetch_all(
            format!(
                "SELECT {COLUMNS} FROM loop_item_executions \
                 WHERE execution_scope IN (?,?) AND status IN ({statuses}) \
                 AND loop_item_id=? AND cloud_project_id=? AND id<>? \
                 AND IF(JSON_VALID(execution_payload), \
                   JSON_UNQUOTE(JSON_EXTRACT(execution_payload,'$.origin_context.dispatch_id'))=? OR \
                   JSON_UNQUOTE(JSON_EXTRACT(execution_payload,'$.origin_context.assignment_key'))=? OR \
                   JSON_UNQUOTE(JSON_EXTRACT(execution_payload,'$.origin_context.run_id')) IN (?,?), \
                   FALSE) FOR UPDATE"
            ),
            (manual_scope(issue_id, key), queue::project_robot_scope(issue_id), issue_id, project_id,
                keep_dispatch.unwrap_or_default(), group_access::current_dispatch_id(metadata).unwrap_or_default(),
                key, key, format!("collaboration-group:{key}")),
        )
        .await?;
    let note = format!("{REVOCATION_NOTE_PREFIX}issue_assignment_changed");
    previous.retain(|row| current_dispatch(metadata, &row.intent()["origin_context"]));
    cancel_locked_executions(tx, previous.iter(), &note, chrono::Utc::now().naive_utc()).await?;
    previous.retain(|row| !row.can_cancel_without_runtime());
    Ok(previous)
}

/// Bounded primary-key probes only. Missing observations and offline
/// devices leave the Issue resumable, never eligible for a second manager.
pub(crate) async fn stopped(mysql: &MysqlService, rows: &[Execution]) -> MysqlResult<bool> {
    use std::time::Duration;
    let ids = rows
        .iter()
        .map(|row| row.id.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT COUNT(*) FROM loop_item_executions WHERE id IN ({ids})
        AND status IN ('completed','cancelled','failed')"
    );
    for delay in [0, 100, 250, 500, 1000, 2000] {
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        let (confirmed,): (i64,) = mysql.fetch_one(sql.as_str(), ()).await?;
        if confirmed == rows.len() as i64 {
            return Ok(true);
        }
    }
    Ok(false)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn prepare_assignment(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    project: &Node,
    mut issue: Node,
    id: &str,
    actor: i64,
    mut context: Value,
    policy: AdmissionPolicy,
) -> Result<GroupAssignment> {
    let automation = issues::automation_actor(&context);
    let group = authorize(lookup.mysql, &project.id, id, actor).await?;
    authority::require_issue(lookup.mysql, project, &issue, actor).await?;
    let existing = if matches!(policy, AdmissionPolicy::Resume) {
        None
    } else {
        current_key(lookup.mysql, project, &issue, &group).await?
    };
    // A repeated manual assignment still requires current grants and history.
    // Automation runs and coordination commands have independent receipts.
    let prepare = existing.is_none() || matches!(policy, AdmissionPolicy::Independent);
    let key = existing.unwrap_or_else(|| notifications::uuid().replace('-', ""));
    issue.metadata.0["collaboration_group"] = json!({"id":id,"name":group["name"]});
    issue.metadata.0["collaboration_group_assignment_key"] = json!(key);
    assignments::history(
        &mut issue.metadata.0,
        actor,
        "group",
        id,
        group["name"].as_str().unwrap_or(""),
    );
    issues::attribute_history(&mut issue.metadata.0, "assignment_history", &automation);
    let mut admission = None;
    if prepare && group["leader"]["kind"] == "agent" {
        let leader = resolve_agent(lookup.mysql, &project.id, &member_id(&group["leader"])).await?;
        context["dispatch_protocol_version"] = json!(2);
        context["dispatch_kind"] = json!("collaboration_group");
        context["dispatch_id"] = json!(format!("collaboration-group:{id}:{key}"));
        context["dispatch_task_id"] = json!(issue.id);
        context["dispatch_role"] = json!("manager");
        context["manager_agent_id"] = json!(leader.id);
        context["collaboration_group_id"] = json!(id);
        context["assignment_key"] = json!(key);
        context["manager_display_name"] = group["name"].clone();
        context["collaboration_group"] = group_reference(&group);
        // The automation receipt owns the event body. Only feedback triage
        // authorizes against the entire original event.
        if context["feedback_classification"] != true
            && context["event"]["type"] == "task.created"
            && let Some(event) = context["event"].as_object_mut()
        {
            event.remove("payload");
        }
        context["system_prompt"] = json!(MANAGER_INSTRUCTIONS);
        context["runtime_subject_user_id"] = json!(if leader.created_by_user_id == 0 {
            actor
        } else {
            leader.created_by_user_id
        });
        let mut plan =
            assignments::agent_admission(lookup, erp, &issue, &leader, actor, context, "", None)
                .await?;
        plan.runtime_selection["executor_kind"] = json!("collaboration_group_dispatch");
        admission = Some(plan);
    }
    Ok(GroupAssignment {
        automation,
        issue,
        group,
        key,
        actor,
        admission,
    })
}

pub(crate) async fn apply_assignment_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    assignment: &GroupAssignment,
) -> MysqlResult<bool> {
    let current = store::locked(tx, "task", &assignment.issue.id)
        .await?
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    apply_locked_assignment_on(tx, project, &current, assignment).await
}

async fn apply_locked_assignment_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    current: &Node,
    assignment: &GroupAssignment,
) -> MysqlResult<bool> {
    let changed = replace_dispatch_on(
        tx,
        &project.id,
        &current.id,
        &current.metadata.0,
        Some(&assignment.key),
        None,
    )
    .await?;
    persist_assignment_on(tx, project, current, assignment, changed).await?;
    Ok(changed)
}

/// Keep the old dispatch and checkpoint authoritative until every manager
/// has stopped. Only the cancellation writes commit while a stop is pending.
pub(crate) async fn resume_assignment_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    assignment: &GroupAssignment,
) -> MysqlResult<Vec<Execution>> {
    let current = store::locked(tx, "task", &assignment.issue.id)
        .await?
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    let metadata = &current.metadata.0;
    let key = metadata["collaboration_group_assignment_key"]
        .as_str()
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    let stopping = stop_dispatch_on(tx, &project.id, &current.id, metadata, key, None).await?;
    if stopping.is_empty() {
        persist_assignment_on(tx, project, &current, assignment, true).await?;
    }
    Ok(stopping)
}

async fn persist_assignment_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    current: &Node,
    assignment: &GroupAssignment,
    changed: bool,
) -> MysqlResult<()> {
    group_access::apply_locked_assignment_on(
        tx,
        project,
        current,
        &assignment.issue,
        assignment.actor,
        &assignment.automation,
    )
    .await?;
    if changed {
        record_coordination_on(tx, project, assignment).await?;
    }
    Ok(())
}

pub(crate) async fn record_coordination_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    assignment: &GroupAssignment,
) -> brz_mysql::MysqlResult<()> {
    let issue = &assignment.issue;
    let id = coordination_id(project, issue).ok_or(brz_mysql::MysqlError::RowNotFound)?;
    let activity_key = format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(format!("message\0{id}"))
    );
    // This private protocol receipt is not a project activity. Freeze the
    // provider's input once: external indexes may not contain the description.
    let metadata = json!({"group":assignment.group,"round":1,"protocol":2,"issue_id":issue.id,"project_id":project.id,"assignment_key":issue.metadata.0["collaboration_group_assignment_key"]});
    if assignment.admission.is_some() {
        store::save_execution_data(tx,&project.id,&issue.id,&id,"dispatch_input",&json!({"title":issue.title,"description":issue.description,
            "workflow":project.metadata.0.get("workflow_definition").filter(|v|v.is_object()).cloned().unwrap_or(json!({}))})).await?;
    }
    tx.execute("INSERT INTO project_chat_messages(project_id,sender_type,sender_id,sender_name,message_id,runtime_activity_key,message_type,status,content,metadata) VALUES('','','','',?,?,'coordination','active','',?) ON DUPLICATE KEY UPDATE id=id",
        (id,activity_key,brz_mysql::Json(metadata))
    ).await?;
    Ok(())
}

pub(super) async fn assign(
    queue: &QueueContext,
    issue_page_cache: &IssuePageCache,
    project: &Node,
    rule: &Node,
    run: &Node,
    id: &str,
    context: Value,
) -> Result<()> {
    let actor = rule.created_by_user_id;
    let issue = issues::load(
        &wegent_project_coordination::project_issues::IssueStore {
            mysql: &queue.mysql,
            credential_key: &queue.auth.jwt_key,
        },
        project,
        &run.task_id,
        actor,
    )
    .await?;
    // Check creation ownership against the original snapshot, before the
    // prepared assignment installs its own group and history.
    let changed = assignments::changed_since_creation(run, &issue);
    let assignment = prepare_assignment(
        queue.resource_lookup(),
        &queue.erp,
        project,
        issue,
        id,
        actor,
        context,
        AdmissionPolicy::Independent,
    )
    .await?;
    dispatch_prepared(
        queue,
        issue_page_cache,
        project,
        rule,
        run,
        id,
        assignment,
        changed,
    )
    .await
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn dispatch_prepared(
    queue: &QueueContext,
    issue_page_cache: &IssuePageCache,
    project: &Node,
    rule: &Node,
    run: &Node,
    id: &str,
    assignment: GroupAssignment,
    changed: bool,
) -> Result<()> {
    let actor = assignment.actor;
    if !assignments::sync_external_assignment(
        &queue.mysql,
        &queue.auth,
        issue_page_cache,
        project,
        run,
        &assignment.issue,
        "group",
        id,
        changed,
    )
    .await?
    {
        return Ok(());
    }
    let GroupAssignment {
        issue,
        group,
        key,
        admission,
        ..
    } = &assignment;
    let pending=queue.mysql.with_transaction_options(store::automation_write_options(), async |tx| {
        let Some((current, attempt)) = assignments::lock_for_dispatch_on(tx,run,rule).await? else {
            return Ok((None,None));
        };
        apply_locked_assignment_on(tx,project,&current,&assignment).await?;
        let result = if let Some(plan)=admission.as_ref(){
            let existing:Option<Id>=if attempt == queue::Attempt::Retry {None} else { tx.fetch_optional("SELECT id FROM loop_item_executions WHERE loop_item_id=? AND automation_run_id=? ORDER BY id DESC LIMIT 1",(issue.id.as_str(),run.id.as_str())).await? };
            let queued = if existing.is_none() {
                let execution = queue::enqueue_on(tx, &queue.mysql, issue, run, plan).await?;
                (execution.status == "queued").then_some(execution.id)
            } else {
                None
            };
            (None, queued)
        }else{
            let leader=authority::integer(&group["leader"]["id"]).ok_or_else(||brz_mysql::MysqlError::InvalidQuery{reason:"Collaboration group human leader is invalid".into()})?;
            let mut payload=notifications::target(&queue.mysql,project,issue,leader).await.map_err(|error|brz_mysql::MysqlError::InvalidQuery{reason:error.to_string()})?;
            let assignment_key=format!("group:{id}:{key}");
            let existing:Option<Id>=tx.fetch_optional("SELECT 1 AS id FROM wework_notifications WHERE user_id=? AND kind='assignment' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.collaborationGroupAssignmentKey'))=? LIMIT 1",(leader,assignment_key.as_str())).await?;
            payload["action"]=json!("coordinate_collaboration_group");payload["issueId"]=json!(issue.id);payload["collaborationGroupId"]=json!(id);payload["collaborationGroupAssignmentKey"]=json!(assignment_key);payload["instructions"]=json!(human_instructions(project,issue,group).map_err(|error|brz_mysql::MysqlError::InvalidQuery{reason:error.to_string()})?);
            let pending=if existing.is_none(){Some(notifications::create_on(tx,leader,actor,"assignment",&format!("请协调：{}",issue.title),COORDINATOR_NOTICE,payload).await?)}else{None};
            tx.execute("UPDATE loop_items SET status='succeeded',completed_at=UTC_TIMESTAMP(6),version=version+1 WHERE id=?",(run.id.as_str(),)).await?;(pending, None)
        };
        Ok(result)
    }).await?;
    let (pending, queued) = pending;
    if let Some(execution_id) = queued {
        super::super::robot::wake_after_enqueue(queue, execution_id).await;
    }
    if let Some(pending) = pending {
        notifications::deliver(
            &queue.mysql,
            queue.redis.as_ref(),
            queue.recipient.as_deref(),
            pending,
        )
        .await;
    }
    Ok(())
}

const MANAGER_INSTRUCTIONS: &str = "You are the manager for one project Issue.\nUse the project-space management tools to coordinate the assigned collaborators.\nAssign one concurrent batch of concrete tasks at a time. Each task must identify\nits assignee and, when configured, its workflow stage. Do not execute member work\nyourself. After every batch finishes, evaluate the evidence and either assign the\nnext batch or explicitly update the Issue status. If progress depends on a human answer and the tool supports it, ask once with add_board_item_comment, a structured user mention and wait_for_reply=true. Leave the round open until the answer arrives. When updating the Issue status,\nuse the optional comment field of update_issue_status if collaborators need an\nexplanation. Do not publish the same decision again with a separate comment tool;\nthe Executor already records manager and member runs in the Issue activity.";
fn human_instructions(project: &Node, issue: &Node, group: &Value) -> Result<String> {
    Ok(format!(
        "{}\n\n协作规则：{}\n\n参考阶段：{}\n\n项目流程：{}\n\n请按分工推进任务，验收后更新事项状态。",
        if issue.description.is_empty() {
            &issue.title
        } else {
            &issue.description
        },
        group["instructions"].as_str().unwrap_or(""),
        serde_json::to_string_pretty(&group["stages"])?,
        serde_json::to_string_pretty(
            project
                .metadata
                .0
                .get("workflow_definition")
                .unwrap_or(&json!({}))
        )?
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_recovery_moves_only_when_the_common_policy_excludes_the_bound_device() {
        for (common, recovers) in [(vec![2, 3], false), (vec![3], true)] {
            let mut requirements = json!({
                "leader":{"execution_policy":{"mode":"project_pool"},"recovery_from_environment_id":"2"},
                "member":{"execution_policy":if recovers {json!({"mode":"fixed","environment_id":"3"})} else {json!({"mode":"project_pool"})},"recovery_from_environment_id":"2"}
            }).as_object().unwrap().clone();
            let policies = requirements
                .values()
                .map(|route| route["execution_policy"].clone())
                .collect::<Vec<_>>();
            retain_compatible_binding(&mut requirements, Some(&common.into_iter().collect()));
            for route in requirements.values() {
                assert_eq!(
                    route["recovery_from_environment_id"].as_str(),
                    recovers.then_some("2")
                );
            }
            assert_eq!(
                requirements
                    .values()
                    .map(|route| route["execution_policy"].clone())
                    .collect::<Vec<_>>(),
                policies
            );
        }
    }
}
