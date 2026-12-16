// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A collaboration assignment hands one immutable dispatch to its current
//! leader. The Runtime owns coordination after admission.

use super::{
    agents, assignments, authority, issues, notifications,
    queue::{self, Admission},
    routing,
    store::Node,
};

use crate::state::AppState;
use anyhow::{Result, bail};
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use wegent_project_coordination::project_group_access as group_access;

use group_access::member_id;
pub(crate) use group_access::{authorize, authorize_snapshot_on, current_dispatch, resolve_agent};

type Id = (i64,);

// Keep the same independent routing inputs for every group member.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn runner_requirements(
    state: &AppState,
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
        let agent = resolve_agent(&state.mysql, project_id, &member_id(member)).await?;
        if requirements.contains_key(&agent.id) {
            continue;
        }
        let mut config = agents::compile(state, &agent, user).await?;
        let has_override = group["owner_type"] == "project" && member["model_override"].is_object();
        if has_override {
            if !config["execution_policy"].is_object()
                || member["model_override"]["runtime"] != config["runtime"]
            {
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
        if has_override {
            choices["model"] = member["model_override"].clone();
        }
        let route = routing::resolve(
            state,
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
        let candidates =
            routing::candidates_for_snapshot(state, project_id, &agent.id, &route, user, automatic)
                .await?;
        intersection = Some(match intersection {
            None => candidates,
            Some(current) => current.intersection(&candidates).copied().collect(),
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

pub(crate) async fn prepare_assignment(
    state: &AppState,
    project: &Node,
    mut issue: Node,
    id: &str,
    actor: i64,
    mut context: Value,
) -> Result<GroupAssignment> {
    let automation = issues::automation_actor(&context);
    let group = authorize(&state.mysql, &project.id, id, actor).await?;
    authority::require_issue(&state.mysql, project, &issue, actor).await?;
    let key = if issue.metadata.0["collaboration_group"]["id"].as_str() == Some(id) {
        issue.metadata.0["collaboration_group_assignment_key"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| notifications::uuid().replace('-', ""))
    } else {
        notifications::uuid().replace('-', "")
    };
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
    if group["leader"]["kind"] == "agent" {
        let leader = resolve_agent(&state.mysql, &project.id, &member_id(&group["leader"])).await?;
        context["dispatch_protocol_version"] = json!(2);
        context["dispatch_kind"] = json!("collaboration_group");
        context["dispatch_id"] = json!(format!("collaboration-group:{id}:{key}"));
        context["dispatch_task_id"] = json!(issue.id);
        context["dispatch_role"] = json!("manager");
        context["manager_agent_id"] = json!(leader.id);
        context["collaboration_group_id"] = json!(id);
        context["assignment_key"] = json!(key);
        context["manager_display_name"] = group["name"].clone();
        context["collaboration_group"] = group.clone();
        context["system_prompt"] = json!(MANAGER_INSTRUCTIONS);
        context["runtime_subject_user_id"] = json!(if leader.created_by_user_id == 0 {
            actor
        } else {
            leader.created_by_user_id
        });
        let instruction = manager_message(project, &issue, &group)?;
        let mut plan = assignments::agent_admission(
            state,
            &issue,
            &leader,
            actor,
            context,
            &instruction,
            None,
        )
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
) -> brz_mysql::MysqlResult<()> {
    group_access::apply_assignment_on(
        tx,
        project,
        &assignment.issue,
        assignment.actor,
        &assignment.automation,
    )
    .await?;
    record_coordination_on(tx, project, assignment).await
}

pub(crate) async fn record_coordination_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    assignment: &GroupAssignment,
) -> brz_mysql::MysqlResult<()> {
    let issue = &assignment.issue;
    let dispatch = group_access::current_dispatch_id(&issue.metadata.0)
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    let id =
        group_access::coordination_key("issue_coordination", &[&project.id, &issue.id, &dispatch]);
    let activity_key = format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(format!("message\0{id}"))
    );
    tx.execute("INSERT INTO project_chat_messages(message_id,runtime_activity_key,message_type,status,content,metadata) VALUES(?,?,'coordination','active','',?) ON DUPLICATE KEY UPDATE id=id",
        (id,activity_key,brz_mysql::Json(json!({"group":assignment.group,"round":1,"protocol":2,"issue_id":issue.id,"project_id":project.id,"assignment_key":issue.metadata.0["collaboration_group_assignment_key"]})))
    ).await?;
    Ok(())
}

pub(super) async fn assign(
    state: &AppState,
    project: &Node,
    rule: &Node,
    run: &Node,
    id: &str,
    context: Value,
) -> Result<()> {
    let actor = rule.created_by_user_id;
    let issue = issues::load(&state.project_issues(), project, &run.task_id, actor).await?;
    let assignment = prepare_assignment(state, project, issue, id, actor, context).await?;
    let GroupAssignment {
        issue,
        group,
        key,
        admission,
        ..
    } = &assignment;
    let pending=state.mysql.with_transaction(async |tx| {
        apply_assignment_on(tx,project,&assignment).await?;
        let result = if let Some(plan)=admission.as_ref(){
            let existing:Option<Id>=tx.fetch_optional("SELECT id FROM loop_item_executions WHERE loop_item_id=? AND automation_run_id=? ORDER BY id DESC LIMIT 1",(issue.id.as_str(),run.id.as_str())).await?;
            let queued=if existing.is_none(){let execution=queue::enqueue_on(tx,state,issue,run,plan).await?;let payload=json!({"runtime_selection":plan.runtime_selection,"origin_context":plan.context,"dispatch_request":{"kind":"collaboration_group"}});tx.execute("UPDATE loop_item_executions SET execution_payload=? WHERE id=?",(payload.to_string(),execution.id)).await?;(execution.status=="queued").then_some(execution.id)}else{None};
            tx.execute("UPDATE loop_items SET status='queued',version=version+1 WHERE id=?",(run.id.as_str(),)).await?;(None, queued)
        }else{
            let leader=authority::integer(&group["leader"]["id"]).ok_or_else(||brz_mysql::MysqlError::InvalidQuery{reason:"Collaboration group human leader is invalid".into()})?;
            let mut payload=notifications::target(&state.mysql,project,issue,leader).await.map_err(|error|brz_mysql::MysqlError::InvalidQuery{reason:error.to_string()})?;
            let assignment_key=format!("group:{id}:{key}");
            let existing:Option<Id>=tx.fetch_optional("SELECT 1 AS id FROM wework_notifications WHERE user_id=? AND kind='assignment' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.collaborationGroupAssignmentKey'))=? LIMIT 1",(leader,assignment_key.as_str())).await?;
            payload["action"]=json!("coordinate_collaboration_group");payload["issueId"]=json!(issue.id);payload["collaborationGroupId"]=json!(id);payload["collaborationGroupAssignmentKey"]=json!(assignment_key);payload["instructions"]=json!(human_instructions(project,issue,group).map_err(|error|brz_mysql::MysqlError::InvalidQuery{reason:error.to_string()})?);
            let pending=if existing.is_none(){Some(notifications::create_on(tx,leader,actor,"assignment",&format!("请协调：{}",issue.title),"你是该协作小组的负责人。请打开事项分配本轮任务并验收结果。",payload).await?)}else{None};
            tx.execute("UPDATE loop_items SET status='succeeded',completed_at=UTC_TIMESTAMP(6),version=version+1 WHERE id=?",(run.id.as_str(),)).await?;(pending, None)
        };
        Ok(result)
    }).await?;
    let (pending, queued) = pending;
    if let Some(execution_id) = queued {
        super::super::robot::wake_after_enqueue(state, execution_id).await;
    }
    if let Some(pending) = pending {
        notifications::deliver(state, pending).await;
    }
    Ok(())
}

const MANAGER_INSTRUCTIONS: &str = "You are the manager for one project Issue.\nCoordinate the collaboration group through the project-space management tools.\nAssign one concurrent batch of concrete tasks at a time. Each task must identify\nits assignee and, when configured, its workflow stage. Do not execute member work\nyourself. After every batch finishes, evaluate the evidence and either assign the\nnext batch or explicitly update the Issue status. When updating the Issue status,\nuse the optional comment field of update_issue_status if collaborators need an\nexplanation. Do not publish the same decision again with a separate comment tool;\nthe Executor already records manager and member runs in the Issue activity.";
fn manager_message(project: &Node, issue: &Node, group: &Value) -> Result<String> {
    let rules = json!({"group":{"id":group["id"],"name":group["name"],"description":group["description"],"coordination_mode":group["coordination_mode"]},"group_instructions":group["instructions"],"leader":group["leader"],"members":group["members"],"group_stages":group["stages"],"project_workflow":project.metadata.0.get("workflow_definition").filter(|value|value.is_object()).cloned().unwrap_or(json!({}))});
    Ok(format!(
        "Issue: {}\n\nIssue description:\n{}\n\nProject collaboration rules and workflow:\n{}\n\nCoordinate this Issue with the configured collaboration group. Use the Issue status tool only after you have evaluated the member results.",
        issue.title,
        issue.description,
        serde_json::to_string_pretty(&rules)?
    ))
}
fn human_instructions(project: &Node, issue: &Node, group: &Value) -> Result<String> {
    Ok(format!(
        "{}\n\n协作规则：{}\n\n参考阶段：{}\n\n项目流程：{}\n\n请协调小组成员完成工作，并在验收后更新 Issue 状态。",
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
