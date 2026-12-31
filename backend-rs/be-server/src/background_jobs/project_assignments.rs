// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Assignment activity, legacy assignee projection and execution admission
//! commit together. Repeated assignments retain the same active activity.

use super::issues::{assignment_status_history, attribute_history, automation_actor};
use super::{
    agents, authority, groups, issues, notifications, profile,
    queue::{self, Admission},
    routing,
    store::{self, Node, iso},
};
use crate::background_jobs::robot::QueueContext;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use brz_mysql::MysqlService;
use std::sync::Arc;
use wegent_project_coordination::loop_item_pages::IssuePageCache;

use crate::loop_tasks::{
    assignment_index::refresh_active_index,
    assignments::uncancelled_events,
    loop_repository::{CommentRow, locked_assignment_comments_query},
};

use anyhow::{Context, Result};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};
use wegent_project_scheduler::AssignmentTarget;

// Team-backed agents inherit policies during compilation, not in the raw project binding.
fn apply_session_selection(context: &mut Value, config: &Value, environment: &str, model: &Value) {
    let selection = &mut context["runner_selection"];
    if !selection.is_object() {
        *selection = json!({});
    }
    if config["execution_policy"]["mode"] == "user_select"
        && selection["execution_policy"].is_null()
    {
        selection["execution_policy"] = json!({"mode":"fixed","environment_id":environment});
    }
    if config["model_policy"]["mode"] == "user_select"
        && selection["model"].is_null()
        && model.is_object()
    {
        selection["model"] = model.clone();
    }
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn agent_admission(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue: &Node,
    agent: &Node,
    assigner: i64,
    context: Value,
    instruction: &str,
    session: Option<(&str, &Value)>,
) -> Result<Admission> {
    admit_agent(
        lookup,
        erp,
        issue,
        agent,
        assigner,
        context,
        instruction,
        Selection::Session(session),
    )
    .await
}

pub(crate) enum Selection<'a> {
    Session(Option<(&'a str, &'a Value)>),
    GroupMember { leader: &'a Value, automatic: bool },
}

impl<'a> Selection<'a> {
    fn apply(
        self,
        context: &mut Value,
        config: &Value,
        agent: &str,
    ) -> (Option<(&'a str, &'a Value)>, bool) {
        match self {
            Self::Session(session) => (session, authority::truthy(&context["run_id"])),
            Self::GroupMember { leader, automatic } => {
                // Both kinds of leader use a run ID to deduplicate assignments.
                // Only a human leader can make an interactive runner choice.
                context["automatic"] = json!(automatic);
                if config["runtime"] != "wegent" && config["execution_policy"].is_object() {
                    context["runner_selection"] = member_selection(leader, config, agent);
                }
                (None, automatic)
            }
        }
    }
}

/// Inherit only the choices allowed by the compiled member policy. A
/// manager's device credentials must never be copied into a member intent.
fn member_selection(intent: &Value, config: &Value, agent_id: &str) -> Value {
    let selection = &intent["origin_context"]["runner_selection"];
    let runtime = &intent["runtime_selection"];
    let route = &runtime["runner_routing"];
    let claimed =
        authority::truthy(&runtime["resolved_environment_id"]) && authority::truthy(route);
    let mut result = json!({});
    if let Some(recovery) = selection.get("recovery_from_environment_id") {
        result["recovery_from_environment_id"] = recovery.clone();
    }
    if config["execution_policy"]["mode"] == "user_select" {
        if claimed
            && matches!(
                selection["execution_policy"]["mode"].as_str(),
                None | Some("user_select")
            )
        {
            result["execution_policy"] =
                json!({"mode":"fixed","environment_id":runtime["resolved_environment_id"]});
        } else if let Some(policy) = selection.get("execution_policy") {
            result["execution_policy"] = policy.clone();
        }
    }
    if config["model_policy"]["mode"] == "user_select" {
        let model = &selection["model"];
        if authority::truthy(model) {
            result["model"] = model.clone();
        } else if claimed {
            let member = &runtime["group_runner_requirements"][agent_id];
            let route = if authority::truthy(member) {
                member
            } else {
                route
            };
            if route["model"]["runtime"] == config["runtime"] && route["model"].is_object() {
                result["model"] = route["model"].clone();
            }
        }
    }
    result
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn admit_agent(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue: &Node,
    agent: &Node,
    assigner: i64,
    mut context: Value,
    instruction: &str,
    selection: Selection<'_>,
) -> Result<Admission> {
    authority::require(lookup.mysql, &issue.cloud_project_id, assigner).await?;
    let source = context["runtime_source"]
        .as_str()
        .unwrap_or("agent_default")
        .to_owned();
    context
        .as_object_mut()
        .context("Automation context must be an object")?
        .entry("dispatch_role")
        .or_insert(json!("executor"));
    context["execution_prompt"] = json!(instruction);
    let subject = authority::integer(&context["runtime_subject_user_id"])
        .filter(|value| *value != 0)
        .unwrap_or(if issue.assignee_user_id != 0 {
            issue.assignee_user_id
        } else if issue.created_by_user_id != 0 {
            issue.created_by_user_id
        } else {
            assigner
        });
    let config = agents::compile(lookup, erp.as_ref(), agent, subject).await?;
    // Only a member admitted by the plan transaction may start on its own
    // fixed environment. This value comes from the compiled Agent, not the tool.
    let fixed_assignment = matches!(selection, Selection::GroupMember { .. })
        && config["execution_policy"]["mode"] == "fixed";
    let (session, automatic) = selection.apply(&mut context, &config, &agent.id);
    if let Some((environment, model)) = session {
        apply_session_selection(&mut context, &config, environment, model);
    }
    let profile_id = if source == "agent_default" {
        config["default_runtime_profile_id"].as_str()
    } else {
        context["runtime_profile_id"].as_str()
    };
    let profile = if let Some(profile_id) = profile_id {
        store::get(lookup.mysql, "runtime_profile", profile_id)
            .await?
            .filter(|profile| profile.status == "active")
    } else {
        None
    };
    let profile_metadata = profile.as_ref().map(Node::meta).unwrap_or(json!({}));
    let pick = |key: &str| {
        context
            .get(key)
            .filter(|value| authority::truthy(value))
            .or_else(|| {
                profile_metadata
                    .get(key)
                    .filter(|value| authority::truthy(value))
            })
            .or_else(|| config.get(key))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let model = pick("model");
    let model_type = pick("model_type");
    let options = pick("model_options");
    let runtime = config["runtime"].as_str().unwrap_or("");
    let team_id = authority::integer(&config["wegent_team_id"]).unwrap_or(0);
    let mut owner = profile.as_ref().map_or(subject, |profile| profile.user_id);
    let inherited = profile::inherited(&context);
    let mut device = if runtime == "wegent" {
        String::new()
    } else {
        inherited
            .as_ref()
            .and_then(|value| value["deviceId"].as_str())
            .or_else(|| {
                context["execution_device_id"]
                    .as_str()
                    .filter(|value| !value.is_empty())
            })
            .or_else(|| {
                profile
                    .as_ref()
                    .map(|profile| profile.device_id.as_str())
                    .filter(|value| !value.is_empty())
            })
            .or_else(|| {
                config["execution_device_id"]
                    .as_str()
                    .filter(|value| !value.is_empty())
            })
            .unwrap_or(&agent.device_id)
            .to_owned()
    };
    let environment = if runtime == "wegent" {
        "wegent".into()
    } else if !device.is_empty() && !config["execution_policy"].is_object() {
        profile::environment(lookup.mysql, owner, &device).await?
    } else {
        config["execution_environment"]
            .as_str()
            .unwrap_or("local")
            .into()
    };
    let mut selection = json!({"runtime_source":source,"runtime_profile_id":profile.as_ref().map(|profile|&profile.id),"runtime_profile_version":profile.as_ref().map(|profile|profile.version),"model":model,"model_type":model_type,"model_options":if options.is_object(){options}else{json!({})},"capability_mode":config["capability_mode"],"workspace_policy":profile_metadata["workspace_policy"].as_str().unwrap_or("project")});
    let mut configured_model = model.as_str().unwrap_or("").to_owned();
    if runtime != "wegent" && config["execution_policy"].is_object() {
        let assigned = if fixed_assignment {
            Some(
                authority::integer(&config["execution_policy"]["environment_id"])
                    .filter(|id| *id > 0)
                    .context("Invalid fixed member environment")?
                    .to_string(),
            )
        } else {
            None
        };
        let (route, _) = routing::resolve(
            lookup,
            &config,
            &agent.id,
            &issue.cloud_project_id,
            issue,
            assigner,
            &context["runner_selection"],
            automatic,
            session
                .map(|(environment, _)| environment)
                .or(assigned.as_deref()),
            false,
        )
        .await?;
        configured_model = route["model"]["model_id"].as_str().unwrap_or("").into();
        if fixed_assignment {
            selection["assignment_runner"] = super::runner_recovery::Assignment {
                project: &issue.cloud_project_id,
                issue: &issue.id,
                actor: assigner,
                agent: &agent.id,
                origin: &context,
            }
            .pin(issue, &route)?;
        }
        selection["runner_routing"] = route;
        selection["model"] = json!(configured_model);
        selection["model_type"] = json!("runtime");
        selection["model_options"] = json!({});
        device.clear();
        owner = assigner;
    }
    let waiting = runtime != "wegent"
        && ((config["capability_mode"] != "follow_device" && configured_model.trim().is_empty())
            || (context.get("workspace_binding").is_some()
                && !context["workspace_binding"].is_object()));
    let mut admission = Admission {
        owner,
        assigner,
        agent_id: agent.id.clone(),
        team_id,
        environment,
        device_id: device,
        context,
        runtime_selection: selection,
        config: config.clone(),
        requires_approval: config["execution_mode"] == "manual_approval",
        waiting_runtime: waiting,
    };
    queue::prepare(lookup.mysql, issue, &mut admission).await?;
    Ok(admission)
}

fn creation_snapshot(run: &Node) -> Option<&Value> {
    let event = &run.metadata.0["event"];
    (event["type"] == "task.created"
        && event["subject_id"] == run.task_id
        && !run.metadata.0["retry_execution_floor_id"].is_i64()
        && event["payload"].get("assignee_user_id").is_some())
    .then_some(&event["payload"])
}

fn assignment_changed(snapshot: &Value, issue: &Node) -> bool {
    let current = &issue.metadata.0;
    issue.assignee_user_id != snapshot["assignee_user_id"].as_i64().unwrap_or_default()
        || issue.assignee_team_id != snapshot["assignee_team_id"].as_i64().unwrap_or_default()
        || issue.assignee_agent_id != snapshot["assignee_agent_id"].as_str().unwrap_or_default()
        || current["collaboration_group"]["id"].as_str()
            != snapshot["assignee_group_id"]
                .as_str()
                .filter(|id| !id.is_empty())
        || snapshot["assignment_history"]
            .as_array()
            .is_some_and(|initial| {
                current["assignment_history"].as_array().map_or(0, Vec::len) != initial.len()
            })
}

async fn skip_changed_assignment_on(
    tx: &mut impl MysqlTransaction,
    run: &Node,
) -> brz_mysql::MysqlResult<()> {
    // A duplicate delivery may observe the assignment of an execution that
    // already awaits approval. Leave that run and its execution untouched.
    tx.execute(
        "UPDATE loop_items SET status='skipped',description='Issue assignment changed after creation', \
         completed_at=UTC_TIMESTAMP(6),version=version+1,updated_at=UTC_TIMESTAMP(6) \
         WHERE id=? AND resource_type='automation_run' AND status='pending' AND version=? \
         AND NOT EXISTS (SELECT 1 FROM loop_item_executions WHERE automation_run_id=?)",
        (run.id.as_str(), run.version, run.id.as_str()),
    )
    .await?;
    Ok(())
}

/// All automation targets recheck the journal under the same lock as their
/// assignment writes. Other edits to the Issue do not invalidate a creation.
pub(super) async fn lock_for_dispatch_on(
    tx: &mut impl MysqlTransaction,
    run: &Node,
    rule: &Node,
) -> brz_mysql::MysqlResult<Option<(Node, queue::Attempt)>> {
    let issue = store::locked(tx, "task", &run.task_id)
        .await?
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    let attempt = queue::attempt_on(tx, run, rule).await?;
    if attempt == queue::Attempt::Superseded {
        return Ok(None);
    }
    if attempt == queue::Attempt::Retry && issue.status == "completed" {
        return Err(brz_mysql::MysqlError::InvalidQuery {
            reason: "Cannot retry a completed Issue".into(),
        });
    }
    if creation_snapshot(run).is_some_and(|snapshot| assignment_changed(snapshot, &issue)) {
        skip_changed_assignment_on(tx, run).await?;
        return Ok(None);
    }
    Ok(Some((issue, attempt)))
}

pub(super) fn changed_since_creation(run: &Node, issue: &Node) -> bool {
    creation_snapshot(run).is_some_and(|snapshot| assignment_changed(snapshot, issue))
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn sync_external_assignment(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    issue_page_cache: &IssuePageCache,
    project: &Node,
    run: &Node,
    issue: &Node,
    kind: &str,
    id: &str,
    changed: bool,
) -> Result<bool> {
    // Provider labels are authoritative. Check them before replacing labels,
    // then recheck the local journal under lock before admitting execution.
    if matches!(
        project.metadata.0["task_provider"].as_str(),
        Some("github" | "gitlab")
    ) {
        if changed
            || !issues::assign_external(
                &wegent_project_coordination::project_issues::IssueStore {
                    mysql,
                    credential_key: &auth_config.jwt_key,
                },
                project,
                issue,
                kind,
                id,
                creation_snapshot(run).map(|_| run),
            )
            .await?
        {
            mysql
                .with_transaction(async |tx| skip_changed_assignment_on(tx, run).await)
                .await?;
            return Ok(false);
        }
        issue_page_cache.invalidate_project(&project.id);
    }
    Ok(true)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn assign(
    queue: &QueueContext,
    issue_page_cache: &IssuePageCache,
    project: &Node,
    rule: &Node,
    run: &Node,
    target: AssignmentTarget,
    mut context: Value,
    instruction: &str,
) -> Result<()> {
    let owner = rule.created_by_user_id;
    let automation = automation_actor(&context);
    authority::require(&queue.mysql, &project.id, owner).await?;
    let issue = issues::load(
        &wegent_project_coordination::project_issues::IssueStore {
            mysql: &queue.mysql,
            credential_key: &queue.auth.jwt_key,
        },
        project,
        &run.task_id,
        owner,
    )
    .await?;
    authority::require_issue(&queue.mysql, project, &issue, owner).await?;
    let (kind, id, name, admission, wake_user) = match target {
        AssignmentTarget::Human(user) => {
            authority::require(&queue.mysql, &project.id, user)
                .await
                .context("Assignee is not a member of this Project")?;
            #[derive(FromMysqlRow)]
            struct User {
                user_name: String,
            }
            let row: User = queue
                .mysql
                .fetch_one(
                    "SELECT user_name FROM users WHERE id=? AND is_active=true",
                    (user,),
                )
                .await?;
            ("human", user.to_string(), row.user_name, None, 0)
        }
        AssignmentTarget::Team(team_id) => {
            let team = authority::team(&queue.mysql, &project.id, team_id).await?;
            let mut admission = Admission {
                owner,
                assigner: owner,
                agent_id: String::new(),
                team_id,
                environment: "managed".into(),
                device_id: String::new(),
                context,
                runtime_selection: json!({}),
                config: json!({}),
                requires_approval: false,
                waiting_runtime: false,
            };
            queue::prepare(&queue.mysql, &issue, &mut admission).await?;
            ("team", team_id.to_string(), team.name, Some(admission), 0)
        }
        AssignmentTarget::Agent(agent) => {
            let agent =
                authority::agent(&queue.mysql, &project.id, &agent.id, owner, false).await?;
            if context.get("workspace_binding").is_none() {
                context["runtime_source"] = json!("agent_default");
                context["runtime_profile_id"] = Value::Null;
                context["runtime_subject_user_id"] = json!(if agent.created_by_user_id == 0 {
                    owner
                } else {
                    agent.created_by_user_id
                });
            }
            let admission = agent_admission(
                queue.resource_lookup(),
                &queue.erp,
                &issue,
                &agent,
                owner,
                context,
                instruction,
                None,
            )
            .await?;
            let name = if agent.title.is_empty() {
                agent.name.clone()
            } else {
                agent.title.clone()
            };
            (
                "agent",
                agent.id,
                name,
                Some(admission),
                agent.created_by_user_id,
            )
        }
    };
    if !sync_external_assignment(
        &queue.mysql,
        &queue.auth,
        issue_page_cache,
        project,
        run,
        &issue,
        kind,
        &id,
        changed_since_creation(run, &issue),
    )
    .await?
    {
        return Ok(());
    }
    let notify = true;
    let trigger = if kind == "agent" {
        "manual"
    } else {
        "automation"
    };
    let result=queue.mysql.with_transaction_options(store::automation_write_options(), async |tx| {
        let Some((mut issue, attempt)) = lock_for_dispatch_on(tx,run,rule).await? else {
            return Ok(None);
        };
        let mut notifications=Vec::new();
        let (assignment_id,created)=record(tx,&issue,kind,&id,&name,owner,notify,trigger,&automation).await?;
        let previous_user=issue.assignee_user_id;
        let mut metadata=issue.meta();
        groups::replace_dispatch_on(tx, &project.id, &issue.id, &metadata, None, None).await?;
        history(&mut metadata,owner,if kind=="human"{"user"}else{kind},&id,&name);
        attribute_history(&mut metadata, "assignment_history", &automation);
        let revision=metadata["content_revision"].as_i64().filter(|value|*value>0).unwrap_or(1)+1;metadata["content_revision"]=json!(revision);
        if !metadata["read_revisions"].is_object(){metadata["read_revisions"]=json!({})}metadata["read_revisions"][owner.to_string()]=json!(revision);
        let user=if kind=="human"{id.parse::<i64>().unwrap_or(0)}else{0};let team=if kind=="team"{id.parse::<i64>().unwrap_or(0)}else{0};let agent=if kind=="agent"{id.as_str()}else{""};
        let status=if kind!="human"&&issue.status!="completed"&&issue.status!="in_progress"&&has_status(project,"in_progress"){
            assignment_status_history(&mut metadata,project,&issue.status,"in_progress",owner);attribute_history(&mut metadata, "status_history", &automation);"in_progress".to_owned()
        }else{issue.status.clone()};
        // The optional Team foreign key defaults to NULL on native boards and
        // to zero on sentinel schemas. Resolve that default in the same write.
        tx.execute("UPDATE loop_items SET assignee_user_id=?,assignee_team_id=COALESCE(NULLIF(?,0),DEFAULT(assignee_team_id)),assignee_agent_id=?,status=?,metadata=?,version=version+1,updated_by_user_id=?,updated_at=CURRENT_TIMESTAMP(6) WHERE id=?",(user,team,agent,status.as_str(),Json(metadata.clone()),owner,issue.id.as_str())).await?;
        issue.status=status;issue.metadata=Json(metadata);issue.assignee_user_id=user;issue.assignee_team_id=team;issue.assignee_agent_id=agent.to_owned();
        let execution=if (created || attempt == queue::Attempt::Retry)&&issue.status!="completed" {if let Some(admission)=admission.as_ref(){
            let execution=queue::enqueue_on(tx,&queue.mysql,&issue,run,admission).await?;
            match notifications::execution_on(tx,&queue.mysql,project,&issue,execution.id,admission.owner,&execution.status,"").await{Ok(Some(pending))=>notifications.push(pending),Ok(None)=>{},Err(error)=>tracing::error!(%error,"supplementary execution notification failed")}
            Some(execution)
        }else{None}}else{None};
        let queued = execution.as_ref().filter(|row| row.status == "queued").map(|row| row.id);
        if kind=="human" {
            // A fresh explicit assignment can replace the default for the same user.
            // Only the visible notification depends on a change of recipient.
            if notify && created {
                crate::stand_in_issue_events::enqueue_assignment_on(
                    tx, user, &issue.cloud_project_id, &issue.id, &assignment_id,
                ).await?;
                if previous_user != user {
                    notifications.push(notifications::direct_human_on(
                        tx, project, &issue, user, owner, &name, &assignment_id,
                    ).await?);
                }
            }
            tx.execute("UPDATE loop_items SET status='succeeded',completed_at=UTC_TIMESTAMP(6),version=version+1,updated_at=CURRENT_TIMESTAMP(6) WHERE id=?",(run.id.as_str(),)).await?;
        }else{
            let device_id=if let Some(execution)=execution{execution.device_id}else{
                let (device_id,): (String,) = tx.fetch_one(
                    "SELECT execution_device_id FROM loop_item_executions WHERE automation_run_id=? ORDER BY id DESC LIMIT 1",
                    (run.id.as_str(),),
                ).await?;
                device_id
            };
            // enqueue_on also owns the waiting-device and approval states.
            tx.execute("UPDATE loop_items SET assignee_agent_id=?,device_id=?,version=version+1,updated_at=CURRENT_TIMESTAMP(6) WHERE id=?",(agent,device_id.as_str(),run.id.as_str())).await?;
        }
        Ok(Some((notifications, queued)))
    }).await?;
    let Some((notifications, queued)) = result else {
        return Ok(());
    };
    if let Some(execution_id) = queued {
        super::super::robot::wake_after_enqueue(queue, execution_id).await;
    }
    for pending in notifications {
        notifications::deliver(
            &queue.mysql,
            queue.redis.as_ref(),
            queue.recipient.as_deref(),
            pending,
        )
        .await;
    }
    if wake_user != 0
        && kind == "agent"
        && let Some(redis) = queue.redis.as_ref()
    {
        use brz_redis::Redis;
        let hint = crate::socketio_emit::emit_message(
            "queue:task_assigned",
            &json!([{"projectId":project.id,"agentId":id}]).to_string(),
            "/wework-runtime",
            &format!("wework-runtime:user:{wake_user}"),
        );
        if let Err(error) = redis
            .publish(crate::socketio_emit::SOCKETIO_CHANNEL, hint)
            .await
        {
            tracing::debug!(%error,"Robot creator queue wake failed after commit");
        }
    }
    Ok(())
}

// Keep the immutable assignment identity and its notification/trigger policy
// explicit at the transaction boundary shared by individual and group targets.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
    kind: &str,
    target: &str,
    name: &str,
    owner: i64,
    notify: bool,
    trigger: &str,
    automation: &Value,
) -> brz_mysql::MysqlResult<(String, bool)> {
    let comments = assignment_events_on(tx, issue).await?;
    let canonical = if kind == "human" { "human" } else { "agent" };
    let active = uncancelled_events(&comments);
    let existing = active.iter().rev().find(|comment| {
        comment.metadata.target_type.as_deref() == Some(canonical)
            && comment.metadata.target_id.as_deref() == Some(target)
            && comment
                .metadata
                .workflow_step
                .as_deref()
                .unwrap_or("")
                .is_empty()
    });
    if let Some(existing) = existing
        && (existing.metadata.trigger.as_deref() != Some("default") || trigger == "default")
    {
        refresh_active_index(tx, &issue.id).await?;
        return Ok((existing.comment.id.clone(), false));
    }
    if canonical == "human" {
        for previous in active {
            if !previous
                .metadata
                .workflow_step
                .as_deref()
                .unwrap_or("")
                .is_empty()
            {
                continue;
            }
            cancel_assignment(tx, issue, owner, &previous).await?;
        }
    }
    let id = append_assignment(
        tx,
        issue,
        owner,
        (canonical, target, name),
        notify,
        trigger,
        automation,
    )
    .await?;
    refresh_active_index(tx, &issue.id).await?;
    Ok((id, true))
}

pub(crate) async fn clear_human_assignment(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
    owner: i64,
) -> brz_mysql::MysqlResult<()> {
    let comments = assignment_events_on(tx, issue).await?;
    let mut changed = false;
    for previous in uncancelled_events(&comments) {
        if previous.metadata.target_type.as_deref() == Some("human")
            && previous
                .metadata
                .workflow_step
                .as_deref()
                .unwrap_or("")
                .is_empty()
        {
            cancel_assignment(tx, issue, owner, &previous).await?;
            changed = true;
        }
    }
    if changed {
        refresh_active_index(tx, &issue.id).await?;
    }
    Ok(())
}

async fn assignment_events_on(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
) -> brz_mysql::MysqlResult<Vec<CommentRow>> {
    tx.fetch_all(locked_assignment_comments_query(), (issue.id.as_str(),))
        .await
}

async fn cancel_assignment(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
    owner: i64,
    previous: &wegent_project_coordination::loop_tasks::assignment_events::ActiveEvent<'_>,
) -> brz_mysql::MysqlResult<()> {
    insert_assignment(tx, issue, owner, json!({
        "event_type":"assignment", "action":"unassign", "assignment_event_id":previous.comment.id,
        "target_type":previous.metadata.target_type, "target_id":previous.metadata.target_id,
        "workflow_step":"", "notify":false, "trigger":"reassignment"
    })).await?;
    Ok(())
}

async fn insert_assignment(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
    owner: i64,
    metadata: Value,
) -> brz_mysql::MysqlResult<String> {
    store::insert(tx, "comment", json!({
        "cloud_project_id":issue.cloud_project_id, "loop_item_id":issue.id,
        "created_by_user_id":owner, "updated_by_user_id":owner, "status":"active", "metadata":metadata
    })).await
}

async fn append_assignment(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
    owner: i64,
    (kind, target, name): (&str, &str, &str),
    notify: bool,
    trigger: &str,
    automation: &Value,
) -> brz_mysql::MysqlResult<String> {
    insert_assignment(tx, issue, owner, json!({
        "event_type":"assignment", "action":"assign", "target_type":kind, "target_id":target,
        "target_name":name, "workflow_step":"", "notify":notify, "trigger":trigger, "automation":automation
    })).await
}

pub(crate) async fn record_manual_human(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
    actor: i32,
    assignee: i32,
    notify: bool,
    fresh_issue: bool,
) -> brz_mysql::MysqlResult<String> {
    let (name,): (String,) = tx
        .fetch_one("SELECT user_name FROM users WHERE id=?", (assignee,))
        .await?;
    let target = assignee.to_string();
    let (assignment, created) = if fresh_issue {
        let id = append_assignment(
            tx,
            issue,
            i64::from(actor),
            ("human", &target, &name),
            notify,
            "manual",
            &Value::Null,
        )
        .await?;
        wegent_project_participation::assignment_index::initialize_first_assignment(
            tx, &issue.id, &id,
        )
        .await?;
        (id, true)
    } else {
        record(
            tx,
            issue,
            "human",
            &target,
            &name,
            i64::from(actor),
            notify,
            "manual",
            &Value::Null,
        )
        .await?
    };
    if notify && created {
        crate::stand_in_issue_events::enqueue_assignment_on(
            tx,
            i64::from(assignee),
            &issue.cloud_project_id,
            &issue.id,
            &assignment,
        )
        .await?;
    }
    Ok(assignment)
}

pub(crate) fn history(metadata: &mut Value, user: i64, kind: &str, id: &str, name: &str) {
    history_at(metadata, user, kind, id, name, Utc::now().naive_utc());
}

pub(crate) fn history_at(
    metadata: &mut Value,
    user: i64,
    kind: &str,
    id: &str,
    name: &str,
    at: chrono::NaiveDateTime,
) {
    if kind != "group"
        && let Some(fields) = metadata.as_object_mut()
    {
        fields.remove("collaboration_group");
        fields.remove("collaboration_group_assignment_key");
    }
    let mut history = metadata["assignment_history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    history.push(json!({"by_user_id":user,"to_type":kind,"to_id":id,"to_name":name,"action":if history.is_empty(){"assign"}else{"reassign"},"at":iso(at)}));
    metadata["assignment_history"] = json!(history);
}
pub(crate) fn has_status(project: &Node, status: &str) -> bool {
    project.metadata.0["board_config"]["statuses"]
        .as_array()
        .map_or(
            matches!(
                status,
                "inbox" | "pending" | "in_progress" | "in_review" | "completed"
            ),
            |values| values.iter().any(|value| value["id"] == status),
        )
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn human_led_member_keeps_the_run_id_without_forcing_automatic_routing() {
        let config = json!({"runtime":"codex","execution_policy":{"mode":"user_select"},"model_policy":{"mode":"fixed"}});
        let choice = json!({"mode":"fixed","environment_id":"7"});
        for automatic in [false, true] {
            let mut context = json!({"run_id":"assignment"});
            let leader = json!({"origin_context":{"runner_selection":{
                "execution_policy":choice,"model":{"model_id":"not-allowed"}
            }}});
            let (_, routed_automatically) = Selection::GroupMember {
                leader: &leader,
                automatic,
            }
            .apply(&mut context, &config, "agent");
            assert_eq!(routed_automatically, automatic);
            assert_eq!(context["automatic"], automatic);
            assert_eq!(context["run_id"], "assignment");
            assert_eq!(
                context["runner_selection"],
                json!({"execution_policy":choice})
            );
        }
    }

    #[test]
    fn manager_selection_obeys_member_policies_and_runtime() {
        let intent = json!({
            "origin_context":{"runner_selection":{"execution_policy":{"mode":"user_select"},"token":"ignore"}},
            "runtime_selection":{"resolved_environment_id":"device1",
                "runner_routing":{"model":{"runtime":"other","model_id":"wrong"}},
                "group_runner_requirements":{"agent":{"model":{"runtime":"native","model_id":"correct"}}}}
        });
        let config = json!({"runtime":"native","model_policy":{"mode":"user_select"},"execution_policy":{"mode":"user_select"}});
        assert_eq!(
            member_selection(&intent, &config, "agent"),
            json!({
                "execution_policy":{"mode":"fixed","environment_id":"device1"},
                "model":{"runtime":"native","model_id":"correct"}
            })
        );
        assert!(
            member_selection(&intent, &config, "unknown")
                .get("model")
                .is_none()
        );
        assert_eq!(
            member_selection(&intent, &json!({"runtime":"native"}), "agent"),
            json!({})
        );
    }

    #[test]
    fn continued_selection_only_fills_deferred_choices() {
        let model = json!({"runtime":"codex","provider":"p","model_id":"original"});
        let config = json!({"execution_policy":{"mode":"user_select"},"model_policy":{"mode":"user_select"}});
        let mut context = json!({"runner_selection":null});
        apply_session_selection(&mut context, &config, "7", &model);
        assert_eq!(
            context["runner_selection"],
            json!({"execution_policy":{"mode":"fixed","environment_id":"7"},"model":model})
        );
        let original = context.clone();
        apply_session_selection(&mut context, &config, "9", &json!({"model_id":"other"}));
        assert_eq!(context, original);
        let mut fixed = json!({});
        apply_session_selection(
            &mut fixed,
            &json!({"model_policy":{"mode":"fixed"}}),
            "7",
            &model,
        );
        assert_eq!(fixed["runner_selection"], json!({}));
    }

    #[test]
    fn snapshots_rule_without_changing_authorizing_user_or_older_history() {
        let context = json!({"rule_id":"rule-1","rule_name":"Review new Issues","run_id":"run-1"});
        let mut metadata = json!({
            "collaboration_group": {"id":"101"},
            "collaboration_group_assignment_key": "previous",
            "assignment_history":[{"by_user_id":7}]
        });
        history(&mut metadata, 52, "agent", "agent-1", "Leader");
        assert!(metadata.get("collaboration_group").is_none());
        assert!(metadata.get("collaboration_group_assignment_key").is_none());
        attribute_history(
            &mut metadata,
            "assignment_history",
            &automation_actor(&context),
        );
        assert!(
            metadata["assignment_history"][0]
                .get("automation")
                .is_none()
        );
        assert_eq!(metadata["assignment_history"][1]["by_user_id"], 52);
        assert_eq!(metadata["assignment_history"][1]["automation"], context);
        assert!(automation_actor(&json!({"runtime_subject_user_id":52})).is_null());
    }
}
