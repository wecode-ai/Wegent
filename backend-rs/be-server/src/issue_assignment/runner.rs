// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project robot, Team and coordination-group assignment admission.

use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_mysql::{MysqlError, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use std::sync::Arc;

use super::{
    Effects, VERSION_CONFLICT,
    journal::{self, NewAssignment, Scope},
    position::Reordering,
    repository::{self, AssignmentProjection, Item},
    request::{AssigneeType, AssignmentInput},
};
use crate::{
    background_jobs::project::{
        assignments, authority, groups, issues, notifications, queue, store,
    },
    http_compat::FastApiError,
    issue_write_schema::LoopNodeSchema,
};

const PRIVATE_AGENT: &str = "Private Agent is not shared with this member";

pub(super) struct Target {
    pub(super) kind: &'static str,
    pub(super) id: String,
    pub(super) name: String,
    creator: i64,
    pub(super) team_id: Option<i64>,
    pub(super) admission: Option<queue::Admission>,
}

fn invalid(reason: &str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, reason)
}

fn dependency(error: anyhow::Error) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: error.to_string(),
    }
}

pub(super) fn context(input: &AssignmentInput) -> Value {
    let mut context = json!({});
    if let Some(selection) = &input.runner_selection {
        context["runner_selection"] = selection.clone();
    }
    context
}

/// External Issues use the provider's own execution path. Native creation and
/// reassignment both retain the recipient and journal for completed Issues.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Origin {
    Create,
    Reassign,
    External,
}

impl Origin {
    fn schedules_run(self, status: &str) -> bool {
        self == Self::External || status != "completed"
    }
}

async fn admit<T>(
    origin: Origin,
    status: &str,
    plan: impl Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<Option<T>> {
    // Routing may require a device and write diagnostics. Never poll it when
    // there is no Run to enqueue, even when the recipient is a project robot.
    if !origin.schedules_run(status) {
        return Ok(None);
    }
    plan.await.map(Some)
}

pub(crate) async fn routing_error(
    tx: &mut brz_mysql::MysqlTransactionService,
    lookup: ResourceLookup<'_>,
    actor: i32,
    error: anyhow::Error,
) -> MysqlResult<FastApiError> {
    use crate::background_jobs::project::routing::DeferredChoice;
    use brz_mysql::Mysql;
    use wegent_project_coordination::loop_item_executions::TransactionView;

    let Some(choice) = error.downcast_ref::<DeferredChoice>() else {
        return admission_error(error);
    };
    let mysql = TransactionView::new(tx, lookup.mysql);
    let options = if choice.devices.is_empty() {
        wegent_workspaces::personal_selection_environments(&mysql, actor).await
    } else {
        wegent_workspaces::runner_picker_entries(
            &choice.devices,
            &choice.devices.iter().map(|device| device.id).collect(),
        )
    };
    let mut environments = match options {
        Ok(values) if values.is_empty() => {
            return admission_error(anyhow::anyhow!(
                "RUNNER_ENVIRONMENT_UNAVAILABLE: No execution environment is authorized for this selection"
            ));
        }
        Ok(values) => values,
        Err(error) => return Ok(error),
    };
    if let (Some(_), [target], [entry], Some(redis)) = (
        &choice.recovery_from,
        choice.devices.as_slice(),
        environments.as_mut_slice(),
        lookup.redis,
    ) && let Ok(info) = crate::device_online_state::read_online_state_with(
        redis,
        i64::from(target.user_id),
        &target.connection_route(),
    )
    .await
    {
        entry["status"] = json!(target.online_status(info.as_ref()));
    }
    let fixed_native =
        choice.model_policy["mode"] == "fixed" && choice.model_policy["model"]["source"] != "cloud";
    let models = if choice.runtime == "acp" || fixed_native {
        Vec::new()
    } else {
        let user = mysql
            .fetch_one(crate::user_reader::USER_BY_ID_QUERY, (actor,))
            .await?;
        let catalog = crate::runner_cloud_models::RunnerCloudModels::new(lookup);
        match catalog.model_choices(&mysql, &user).await {
            Ok(values) => values,
            Err(error) => return Ok(error),
        }
    };
    let (code, message) = choice.detail();
    let mut body = json!({"detail":{"error_code":code,"message":message}});
    body["detail"]["runner_selection_request"] = json!({
        "runtime":choice.runtime,
        "execution_policy":choice.execution_policy,
        "model_policy":choice.model_policy,
        "environments":environments,"cloud_models":models,
        "cloud_only":false,"automatic":false
    });
    if let (Some(bound), [target]) = (&choice.recovery_from, choice.devices.as_slice()) {
        let request = &mut body["detail"]["runner_selection_request"];
        request["recovery_from_environment_id"] = json!(bound);
        request["execution_policy"] =
            json!({"mode":"fixed","environment_id":target.id.to_string()});
    }
    Ok(FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        body,
    ))
}

fn admission_error(error: anyhow::Error) -> MysqlResult<FastApiError> {
    let reason = error.to_string();
    if reason == PRIVATE_AGENT {
        return Ok(FastApiError::forbidden(reason));
    }
    if let Some((code, message)) = reason.split_once(": ")
        && matches!(
            code,
            "RUNNER_ENVIRONMENT_UNAVAILABLE"
                | "RUNNER_MODEL_REQUIRED"
                | "RUNNER_CLOUD_MODEL_REQUIRED"
                | "RUNNER_MODEL_UNAVAILABLE"
                | "RUNNER_RUNTIME_MISMATCH"
                | "ISSUE_RUNNER_CONFLICT"
                | "ISSUE_RUNNER_CONFIGURATION_REQUIRED"
        )
    {
        return Ok(FastApiError::json_body(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"detail":{"error_code":code,"message":message}}),
        ));
    }
    Err(dependency(error))
}

pub(super) async fn resolve(
    tx: &mut brz_mysql::MysqlTransactionService,
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    scope: &Scope<'_>,
    issue: &store::Node,
    input: &AssignmentInput,
    origin: Origin,
) -> MysqlResult<Result<Target, FastApiError>> {
    let actor = i64::from(scope.actor);
    let mut context = context(input);
    if input.assignee_type == AssigneeType::Agent {
        let agent = if origin.schedules_run(&issue.status) {
            let agent = store::get_on(&mut &mut *tx, "chat_agent", &input.assignee_id)
                .await?
                .filter(|agent| {
                    agent.cloud_project_id == scope.project && agent.status == "active"
                });
            let Some(agent) = agent else {
                return Ok(Err(invalid("Robot is not active in this project")));
            };
            agent
        } else {
            // Completed Issues still require a valid project grant. Normal Runs
            // perform this check in queue::prepare_on.
            match authority::agent_on(
                &mut &mut *tx,
                scope.project,
                &input.assignee_id,
                actor,
                true,
            )
            .await
            {
                Ok(agent) => agent,
                Err(error) => {
                    return match error.downcast::<MysqlError>() {
                        Ok(db) => Err(db),
                        Err(error) if error.to_string() == PRIVATE_AGENT => {
                            Ok(Err(FastApiError::forbidden(error.to_string())))
                        }
                        Err(error) => Ok(Err(invalid(&error.to_string()))),
                    };
                }
            }
        };
        let binding = &agent.metadata.0["wegent_team_id"];
        if issue.metadata.0["external_index"] == true
            && !binding.is_null()
            && authority::integer(binding).is_none()
        {
            return Ok(Err(invalid("Project Agent has an invalid Team binding")));
        }
        let name = if agent.title.is_empty() {
            &agent.name
        } else {
            &agent.title
        };
        let subject = if agent.created_by_user_id == 0 {
            actor
        } else {
            agent.created_by_user_id
        };
        if origin == Origin::Create && input.trigger == super::request::Trigger::Automation {
            let mut snapshot = crate::cloud_projects::issue_creation::workflow::execution_context(
                &issue.metadata.0["execution_config"],
                subject,
            );
            if let Some(selection) = &input.runner_selection {
                snapshot["runner_selection"] = selection.clone();
            }
            context = snapshot;
        } else {
            context["runtime_source"] = json!("agent_default");
            context["runtime_subject_user_id"] = json!(subject);
        }
        let admission = match admit(
            origin,
            &issue.status,
            assignments::agent_admission(lookup, erp, issue, &agent, actor, context, "", None),
        )
        .await
        {
            Ok(value) => value,
            Err(error) => {
                return Ok(Err(routing_error(tx, lookup, scope.actor, error).await?));
            }
        };
        return Ok(Ok(Target {
            kind: "agent",
            id: agent.id.clone(),
            name: name.to_owned(),
            creator: agent.created_by_user_id,
            team_id: None,
            admission,
        }));
    }
    let Ok(team_id) = input.assignee_id.trim().parse::<i64>() else {
        return Ok(Err(invalid("Team assignee id must be numeric")));
    };
    let Ok(team) = authority::team_on(&mut &mut *tx, scope.project, team_id).await else {
        return Ok(Err(invalid(
            "Assigned Team is not available in this project",
        )));
    };
    let mut admission = queue::Admission {
        owner: actor,
        assigner: actor,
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
    let admission = match admit(origin, &issue.status, async {
        queue::prepare_on(&mut &mut *tx, issue, &mut admission).await?;
        Ok(admission)
    })
    .await
    {
        Ok(value) => value,
        Err(error) => return Ok(Err(admission_error(error)?)),
    };
    Ok(Ok(Target {
        kind: "team",
        id: team_id.to_string(),
        name: team.name,
        creator: 0,
        team_id: Some(team_id),
        admission,
    }))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn assign(
    tx: &mut brz_mysql::MysqlTransactionService,
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    scope: &Scope<'_>,
    item: &Item,
    input: &AssignmentInput,
    write: super::AssignmentWrite,
    initial: bool,
    keep_dispatch: Option<i64>,
) -> MysqlResult<Result<Effects, FastApiError>> {
    let (ordering, schema) = write.parts();
    let project = repository::project_node(&mut &mut *tx, scope.project).await?;
    let issue = store::get_on(&mut &mut *tx, "task", scope.issue)
        .await?
        .ok_or(MysqlError::RowNotFound)?;
    if input.assignee_type == AssigneeType::Group {
        return assign_group(
            tx,
            lookup,
            erp,
            project,
            issue,
            input,
            ordering,
            scope.actor,
        )
        .await;
    }
    let origin = if initial {
        Origin::Create
    } else {
        Origin::Reassign
    };
    let target = match resolve(tx, lookup, erp, scope, &issue, input, origin).await? {
        Ok(target) => target,
        Err(error) => return Ok(Err(error)),
    };
    let (assignment, schema) = journal::record(
        tx,
        scope,
        &NewAssignment {
            member_type: if initial { target.kind } else { "agent" },
            member_id: &target.id,
            name: &target.name,
            workflow_step: input.workflow_step.as_deref().unwrap_or_default(),
            notify: input.notify_assignee,
            trigger: input.trigger.as_str(),
            repeat: journal::Repeat::Reuse,
        },
        schema,
    )
    .await?;
    let mut metadata = item.metadata.clone();
    if initial {
        assignments::history(
            &mut metadata,
            i64::from(scope.actor),
            target.kind,
            &target.id,
            &target.name,
        );
    } else {
        repository::advance_metadata(
            &mut metadata,
            scope.actor,
            (target.kind, &target.id, &target.name),
            false,
        )
        .await?;
    }
    let mut effects = Effects {
        previous_user: item.entity.assignee_user_id,
        robot_creator: (target.creator > 0).then_some((target.creator, target.id.clone())),
        ..Effects::default()
    };
    if assignment.created
        && let Some(admission) = &target.admission
    {
        let execution = queue::enqueue_intent_on(
            tx,
            &issue,
            None,
            queue::IntentScope::Reusable(&format!(
                "project_{}:{}",
                if target.kind == "agent" {
                    "robot"
                } else {
                    "team"
                },
                issue.id
            )),
            admission,
        )
        .await?;
        effects.track_execution(&execution);
    }
    let started = !input.preserve_status
        && !initial
        && target.admission.is_some()
        && issue.status != "in_progress"
        && assignments::has_status(&project, "in_progress");
    if started {
        issues::assignment_status_history(
            &mut metadata,
            &project,
            &issue.status,
            "in_progress",
            i64::from(scope.actor),
        );
        if let Some(last) = metadata["status_history"]
            .as_array_mut()
            .and_then(|history| history.last_mut())
        {
            last["trigger"] = json!("robot_assignment");
        }
    }
    let schema = match schema {
        Some(schema) => schema,
        None => Arc::new(LoopNodeSchema::load(tx).await?),
    };
    if !repository::update_on(
        tx,
        &schema,
        item,
        &metadata,
        AssignmentProjection {
            initial,
            user: None,
            agent: if target.kind == "agent" {
                &target.id
            } else {
                ""
            },
            team: target.team_id.map(|id| id as i32),
        },
        ordering
            .as_ref()
            .map(|order| order.own_order)
            .or(started.then_some(0)),
        started.then_some("in_progress"),
        keep_dispatch,
    )
    .await?
    {
        return Err(MysqlError::InvalidQuery {
            reason: VERSION_CONFLICT.into(),
        });
    }
    if let Some(order) = ordering {
        order.persist(tx).await?;
    }
    Ok(Ok(effects))
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn assign_group(
    tx: &mut brz_mysql::MysqlTransactionService,
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    project: store::Node,
    issue: store::Node,
    input: &AssignmentInput,
    ordering: Option<Reordering>,
    actor: i32,
) -> MysqlResult<Result<Effects, FastApiError>> {
    let mut origin = context(input);
    let mut policy = groups::AdmissionPolicy::OnAssignmentChange;
    let mut prior_group = None;
    if let Some(dispatch) = input.resume_dispatch_id.as_deref() {
        let Some((group, checkpoint)) =
            wegent_project_coordination::project_group_access::resume_checkpoint(
                tx,
                lookup.mysql,
                &issue,
                dispatch,
            )
            .await?
        else {
            return Ok(Err(repository::conflict()));
        };
        prior_group = Some(group);
        origin["resume_checkpoint"] = checkpoint;
        policy = groups::AdmissionPolicy::Resume;
    }
    let assignment = match groups::prepare_assignment(
        lookup,
        erp,
        &project,
        issue,
        &input.assignee_id,
        i64::from(actor),
        origin,
        policy,
    )
    .await
    {
        Ok(assignment) => assignment,
        Err(error) => {
            return Ok(Err(routing_error(tx, lookup, actor, error).await?));
        }
    };
    let changed = if let Some(group) = prior_group {
        if group != assignment.group {
            return Ok(Err(repository::conflict()));
        }
        let stopping = groups::resume_assignment_on(tx, &project, &assignment).await?;
        if !stopping.is_empty() {
            return Ok(Ok(Effects {
                stopping,
                ..Effects::default()
            }));
        }
        true
    } else {
        groups::apply_assignment_on(tx, &project, &assignment).await?
    };
    finish_group(
        tx,
        lookup.mysql,
        &project,
        &assignment,
        input,
        ordering,
        changed,
    )
    .await
    .map(Ok)
}

pub(super) async fn finish_group(
    tx: &mut brz_mysql::MysqlTransactionService,
    mysql: &MysqlService,
    project: &store::Node,
    assignment: &groups::GroupAssignment,
    input: &AssignmentInput,
    ordering: Option<Reordering>,
    changed: bool,
) -> MysqlResult<Effects> {
    let actor = assignment.actor;
    let issue = &assignment.issue;
    let mut effects = Effects {
        previous_user: i32::try_from(issue.assignee_user_id)
            .ok()
            .filter(|id| *id != 0),
        ..Effects::default()
    };
    if let Some(order) = ordering {
        tx.execute(
            "UPDATE loop_items SET sort_order=? WHERE id=?",
            (order.own_order, issue.id.as_str()),
        )
        .await?;
        order.persist(tx).await?;
    }
    // Manual handoff is once per immutable assignment. Explicit automation
    // retries and independent coordinator commands own their own receipts.
    if !changed {
        return Ok(effects);
    }
    if let Some(admission) = &assignment.admission {
        let execution = queue::enqueue_intent_on(
            tx,
            issue,
            None,
            // OnAssignmentChange only admits a freshly generated assignment key.
            queue::IntentScope::Fresh(&groups::manual_scope(&issue.id, &assignment.key)),
            admission,
        )
        .await?;
        effects.track_execution(&execution);
    } else if input.notify_assignee {
        let leader =
            authority::integer(&assignment.group["leader"]["id"]).ok_or(MysqlError::RowNotFound)?;
        let mut payload = notifications::target(mysql, project, issue, leader)
            .await
            .map_err(dependency)?;
        payload["action"] = json!("coordinate_collaboration_group");
        payload["issueId"] = json!(issue.id);
        payload["collaborationGroupId"] = json!(input.assignee_id);
        payload["collaborationGroupAssignmentKey"] =
            json!(format!("group:{}:{}", input.assignee_id, assignment.key));
        effects.notification = Some(
            notifications::create_on(
                tx,
                leader,
                actor,
                "assignment",
                &format!("请协调：{}", issue.title),
                groups::COORDINATOR_NOTICE,
                payload,
            )
            .await?,
        );
    }
    Ok(effects)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn completed_native_assignment_never_requests_a_runner() {
        for origin in [Origin::Create, Origin::Reassign] {
            let result = admit::<()>(origin, "completed", async {
                panic!(
                    "completed assignment must not depend on an authorized execution environment"
                )
            })
            .await
            .unwrap();
            assert!(result.is_none());
        }
    }

    #[tokio::test]
    async fn unfinished_and_external_assignments_still_route() {
        for (origin, status) in [
            (Origin::Create, "inbox"),
            (Origin::Reassign, "in_progress"),
            (Origin::External, "completed"),
        ] {
            let result = admit(origin, status, async { Ok(42) }).await.unwrap();
            assert_eq!(result, Some(42));
        }
    }

    #[tokio::test]
    async fn private_agent_denial_is_forbidden_on_create_and_reassign() {
        for origin in [Origin::Create, Origin::Reassign] {
            let denial = admit::<()>(origin, "inbox", async {
                anyhow::bail!("Private Agent is not shared with this member")
            })
            .await
            .unwrap_err();
            let denial = admission_error(denial).unwrap();
            assert_eq!(denial.status(), StatusCode::FORBIDDEN);
            assert_eq!(denial.body_json(), json!({"detail": PRIVATE_AGENT}));
        }
    }

    #[tokio::test]
    async fn unavailable_environment_is_validation_but_database_errors_are_not() {
        let denial = admit::<()>(Origin::Create, "in_progress", async {
            anyhow::bail!("RUNNER_ENVIRONMENT_UNAVAILABLE: No execution environment is authorized for this selection")
        }).await.unwrap_err();
        let denial = admission_error(denial).unwrap();
        assert_eq!(denial.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            denial.body_json()["detail"]["error_code"],
            "RUNNER_ENVIRONMENT_UNAVAILABLE"
        );
        assert!(admission_error(MysqlError::RowNotFound.into()).is_err());
    }
}
