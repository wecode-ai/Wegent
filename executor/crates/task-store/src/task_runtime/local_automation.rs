//! Local project rules compile into the existing durable execution/workflow queue.
use super::*;
use collaboration::local_user_id;
pub(in crate::task_runtime) use schedule::{enforce_execution_workday, workday_block};
use schedule::{next_schedule, rule_dispatch_allowed};

#[path = "local_automation_schedule.rs"]
mod schedule;

#[path = "local_automation_history.rs"]
pub(super) mod history;

#[path = "local_automation_targets.rs"]
mod targets;

#[path = "local_automation_selection.rs"]
mod selection;

#[path = "local_automation_filters.rs"]
mod filters;

#[derive(Clone, Copy)]
pub(super) enum AutomationEvent<'a> {
    Created {
        priority: &'a str,
        tags: &'a Value,
    },
    TagsAdded {
        priority: &'a str,
        added_tags: &'a [String],
    },
    StatusChanged {
        previous: &'a str,
        current: &'a str,
        origin_rule_id: Option<&'a str>,
        task: &'a LoopItem,
    },
}

impl AutomationEvent<'_> {
    fn event_type(&self) -> &'static str {
        match self {
            Self::Created { .. } => "task.created",
            Self::TagsAdded { .. } => "task.tag_added",
            Self::StatusChanged { .. } => "task.status_changed",
        }
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn rules(project: &LoopItem) -> &[Value] {
    project.metadata["automatic_processing_rules"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn is_assignment(rule: &Value) -> bool {
    matches!(
        text(rule, "targetKind"),
        "agent" | "human" | "collaboration_group"
    )
}

fn creates_issue(rule: &Value) -> bool {
    let config = &rule["eventConfig"];
    rule["triggerType"] == "schedule"
        && config
            .get("execution_target")
            .or_else(|| config.get("executionTarget"))
            .is_some_and(|target| target == "create_issue")
}

fn external_local_board(metadata: &Value) -> bool {
    metadata["project_store"] != "backend"
        && matches!(
            text(metadata, "task_provider"),
            "github" | "gitlab" | "dingtalk_aitable"
        )
}

fn check_schedule_board(metadata: &Value, rule: &Value) -> Result<(), TaskRuntimeError> {
    if !creates_issue(rule) {
        return Ok(());
    }
    match metadata["task_provider"].as_str() {
        None | Some("local") => Ok(()),
        Some(provider) if external_local_board(metadata) => Err(TaskRuntimeError::Invalid(format!(
            "local_automation_requires_native_board: {provider} boards cannot run create_issue schedules locally. Save the rule disabled or use a native local Issue board."
        ))),
        _ => Err(TaskRuntimeError::UnsupportedProvider("external".into())),
    }
}

fn automation_agent(
    connection: &Connection,
    project_id: &str,
    agent_id: &str,
) -> Result<LoopItem, TaskRuntimeError> {
    let agent = get_item_from(connection, agent_id, "chat_agent")?
        .ok_or_else(|| TaskRuntimeError::Invalid("Automation agent is unavailable".into()))?;
    if (agent.cloud_project_id.as_deref() != Some(project_id)
        && !has_active_project_team_binding(connection, project_id, agent_id)?)
        || agent.status.as_deref() != Some("active")
    {
        return Err(TaskRuntimeError::Invalid(
            "automation Agent is not active in this project".into(),
        ));
    }
    Ok(agent)
}

// Historical drafts with invalid flags or misplaced conditions should not
// become unconditional assignments when the project is opened again.
fn enabled(rule: &Value) -> bool {
    matches!(rule.get("enabled"), None | Some(Value::Bool(true)))
        && !text(rule, "id").trim().is_empty()
        && (text(rule, "targetKind") != "human" || local_user_id(text(rule, "targetId")).is_some())
        && !filters::misplaced(rule, None)
}

pub(super) fn validate_rules(
    connection: &Connection,
    project_id: &str,
    metadata: &Value,
    value: &Value,
) -> Result<(), TaskRuntimeError> {
    let rules = value
        .as_array()
        .ok_or_else(|| TaskRuntimeError::Invalid("automation rules must be an array".into()))?;
    let previous: HashMap<_, _> = metadata["automatic_processing_rules"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|rule| (text(rule, "id"), rule))
        .collect();
    let mut changed_targets = Vec::new();
    let provider = text(metadata, "task_provider");
    let external_board = external_local_board(metadata);
    let mut ids = HashSet::with_capacity(rules.len());
    for rule in rules {
        let id = text(rule, "id");
        if !ids.insert(id) {
            return Err(TaskRuntimeError::Invalid(
                "automation rule IDs must be unique within a project".into(),
            ));
        }
        let old = previous.get(id).copied();
        if old == Some(rule) {
            continue;
        }
        if rule.get("enabled").is_some_and(|value| !value.is_boolean()) {
            return Err(TaskRuntimeError::Invalid(
                "enabled must be a boolean".into(),
            ));
        }
        let pausing = old.filter(|_| rule["enabled"] == false);
        if filters::misplaced(rule, pausing) {
            return Err(TaskRuntimeError::Invalid(
                "Use eventConfig for local automation filters".into(),
            ));
        }
        if rule
            .get("workdayOnly")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err(TaskRuntimeError::Invalid(
                "workdayOnly must be a boolean".into(),
            ));
        }
        let target = text(rule, "targetId");
        if id.trim().is_empty() || id != id.trim() || target.trim().is_empty() {
            return Err(TaskRuntimeError::Invalid(
                "automation rule requires an id and target".into(),
            ));
        }
        if !is_assignment(rule) {
            return Err(TaskRuntimeError::Invalid(
                "unsupported local automation target".into(),
            ));
        }
        if text(rule, "targetKind") == "human"
            && local_user_id(target).is_none()
            && pausing.is_none_or(|prior| text(prior, "targetId") != target)
        {
            return Err(TaskRuntimeError::Invalid("invalid local assignee".into()));
        }
        let is_enabled = enabled(rule);
        let enabling = is_enabled && old.is_none_or(|prior| !enabled(prior));
        let changed = |fields: &[&str]| {
            old.is_none_or(|prior| fields.iter().any(|key| prior[*key] != rule[*key]))
        };
        if is_enabled
            && (enabling
                || changed(&[
                    "targetId",
                    "targetKind",
                    "runnerSelection",
                    "executionDeviceId",
                ]))
        {
            changed_targets.push(rule);
        }
        // Do not revalidate stale time zones or removed board statuses to pause a rule.
        if !enabling
            && !changed(&[
                "triggerType",
                "eventType",
                "eventConfig",
                "cronExpression",
                "timezone",
                "workdayOnly",
            ])
        {
            continue;
        }
        match text(rule, "triggerType") {
            "schedule" => {
                if is_enabled || !external_board {
                    check_schedule_board(metadata, rule)?;
                }
                next_schedule(rule, Utc::now())?;
            }
            "event"
                if matches!(
                    text(rule, "eventType"),
                    "task.created" | "task.tag_added" | "task.status_changed"
                ) =>
            {
                // External creates and updates bypass the transaction emitting Issue events.
                if external_board && is_enabled {
                    return Err(TaskRuntimeError::Invalid(format!(
                        "local_automation_requires_native_board: {provider} boards do not emit {} locally. Save the rule disabled or use a native local Issue board.",
                        text(rule, "eventType")
                    )));
                }
                filters::Filters::parse(rule)?;
            }
            _ => {
                return Err(TaskRuntimeError::Invalid(
                    "unsupported local automation trigger".into(),
                ))
            }
        }
        if text(rule, "eventType") == "task.status_changed" {
            validate_status_rule(metadata, &rule["eventConfig"], is_enabled)?;
        }
    }
    targets::validate(connection, project_id, metadata, &changed_targets)
}

fn validate_status_rule(
    metadata: &Value,
    config: &Value,
    enabled: bool,
) -> Result<(), TaskRuntimeError> {
    if let Some(statuses) = config.get("statuses") {
        let statuses = statuses
            .as_array()
            .filter(|statuses| !statuses.is_empty())
            .ok_or_else(|| {
                TaskRuntimeError::Invalid("automation statuses must be nonempty".into())
            })?;
        for status in statuses {
            let status = status
                .as_str()
                .filter(|status| !status.is_empty())
                .ok_or_else(|| {
                    TaskRuntimeError::Invalid("automation status must be a string".into())
                })?;
            if enabled {
                project_status::validate(metadata, status)?;
            }
        }
    }
    if config.get("transition").is_some()
        && !matches!(text(config, "transition"), "any" | "entered_processing")
    {
        return Err(TaskRuntimeError::Invalid(
            "unsupported status transition".into(),
        ));
    }
    Ok(())
}

pub(super) fn on_project_event(
    connection: &Connection,
    project: &LoopItem,
    task_id: &str,
    event: AutomationEvent<'_>,
) -> Result<(), TaskRuntimeError> {
    let origin_rule_id = match event {
        AutomationEvent::StatusChanged { origin_rule_id, .. } => origin_rule_id,
        _ => None,
    };
    let mut creation_assignments = Vec::new();
    for rule in rules(project) {
        if !enabled(rule)
            || text(rule, "triggerType") != "event"
            || text(rule, "eventType") != event.event_type()
            || origin_rule_id == Some(text(rule, "id"))
        {
            continue;
        }
        // Treat invalid filters on previously saved rules as non-matches.
        if !filters::Filters::parse(rule).is_ok_and(|filters| filters.matches(event)) {
            continue;
        }
        if matches!(event, AutomationEvent::Created { .. }) && is_assignment(rule) {
            creation_assignments.push(rule);
            continue;
        }
        if let AutomationEvent::StatusChanged {
            previous, current, ..
        } = &event
        {
            if !matches_status(&project.metadata, &rule["eventConfig"], previous, current) {
                continue;
            }
        }
        run_for_issue(connection, project, task_id, rule, "event", None)?;
    }
    match creation_assignments.as_slice() {
        [] => Ok(()),
        [rule] => run_for_issue(connection, project, task_id, rule, "event", None).map(|_| ()),
        candidates => record_creation_conflicts(connection, project, task_id, candidates),
    }
}

// Local creation has no rule picker. Keep the Issue unassigned and let a
// manual retry select one rule by its own failed run ID.
fn record_creation_conflicts(
    connection: &Connection,
    project: &LoopItem,
    task_id: &str,
    candidates: &[&Value],
) -> Result<(), TaskRuntimeError> {
    let stamp = now();
    let assignments = targets::assignments(connection, &project.id, &project.metadata, candidates)?;
    let snapshots = selection::snapshots(&assignments);
    let conflicts = candidates
        .iter()
        .map(|rule| {
            let mut run = new_run(project, task_id, rule, "event", None, &stamp);
            run["status"] = json!("failed");
            run["error"] = json!(concat!(
                "automation_selection_required: Multiple automations match this Issue. ",
                "Retry one rule or assign the Issue manually."
            ));
            run["completedAt"] = json!(stamp);
            run["creationSelection"] = json!({
                "projectVersion": project.version,
                "issueVersion": 1,
                "targetKind": rule["targetKind"],
                "revision": selection::revision(rule, &snapshots),
            });
            run
        })
        .collect();
    history::insert_batch(connection, &project.id, &stamp, conflicts)
}

fn matches_status(metadata: &Value, config: &Value, previous: &str, current: &str) -> bool {
    if previous == current {
        return false;
    }
    if let Some(statuses) = config.get("statuses") {
        if !statuses.as_array().is_some_and(|statuses| {
            statuses
                .iter()
                .any(|status| status.as_str() == Some(current))
        }) {
            return false;
        }
    }
    match config["transition"].as_str().unwrap_or_else(|| {
        if config.get("statuses").is_some() {
            "any"
        } else {
            "entered_processing"
        }
    }) {
        "any" => true,
        "entered_processing" => project_status::entered_processing(metadata, previous, current),
        _ => false,
    }
}

pub(in crate::task_runtime) fn on_status_changed(
    connection: &Connection,
    task_id: &str,
    previous: Option<&str>,
    origin_run_id: Option<&str>,
) -> Result<(), TaskRuntimeError> {
    let task = get_item_from(connection, task_id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
    let origin_rule_id = origin_run_id
        .map(|run_id| get_item_from(connection, run_id, "automation_run"))
        .transpose()?
        .flatten()
        .filter(|run| run.cloud_project_id == task.cloud_project_id)
        .map(|run| text(&run.metadata, "automationId").to_owned());
    on_task_status_changed(connection, None, &task, previous, origin_rule_id.as_deref())
}

pub(super) fn on_task_status_changed(
    connection: &Connection,
    project: Option<&LoopItem>,
    task: &LoopItem,
    previous: Option<&str>,
    origin_rule_id: Option<&str>,
) -> Result<(), TaskRuntimeError> {
    let (Some(previous), Some(current), Some(project_id)) = (
        previous,
        task.status.as_deref(),
        task.cloud_project_id.as_deref(),
    ) else {
        return Ok(());
    };
    if previous == current {
        return Ok(());
    }
    let loaded;
    let project = match project {
        Some(project) if project.id == project_id => project,
        Some(_) => return Err(TaskRuntimeError::TaskNotFound),
        None => {
            loaded = get_item_from(connection, project_id, "project")?
                .ok_or(TaskRuntimeError::ProjectNotFound)?;
            &loaded
        }
    };
    on_project_event(
        connection,
        project,
        &task.id,
        AutomationEvent::StatusChanged {
            previous,
            current,
            origin_rule_id,
            task,
        },
    )
}

fn new_run(
    project: &LoopItem,
    task_id: &str,
    rule: &Value,
    trigger: &str,
    scheduled_for: Option<&str>,
    stamp: &str,
) -> Value {
    let run_id = format!("local-run-{}", Uuid::new_v4());
    json!({"id": run_id, "automationId": rule["id"], "projectId": project.id, "issueId": task_id,
        "trigger": trigger, "status": "queued", "timezone": rule["timezone"].as_str().unwrap_or("UTC"), "scheduledFor": scheduled_for.unwrap_or(stamp),
        "taskId": null, "backendTaskId": null, "deviceId": null, "error": null, "startedAt":null, "expiresAt":null,
        "createdAt": stamp, "updatedAt": stamp, "completedAt": null, "workdayOnly": rule["workdayOnly"] == true})
}

fn run_for_issue(
    connection: &Connection,
    project: &LoopItem,
    task_id: &str,
    rule: &Value,
    trigger: &str,
    scheduled_for: Option<&str>,
) -> Result<Value, TaskRuntimeError> {
    let stamp = now();
    let mut run = new_run(project, task_id, rule, trigger, scheduled_for, &stamp);
    // A queued run owns the attempt links created during dispatch. The caller's
    // transaction commits the run and its final initial state together.
    history::insert(connection, &run)?;
    // A bad rule must be visible as a failed run without losing the user's Issue.
    connection.execute_batch("SAVEPOINT local_automation_dispatch")?;
    match dispatch(connection, project, task_id, rule, text(&run, "id")) {
        Ok(has_execution) => {
            if !has_execution {
                run["status"] = json!("succeeded");
                run["completedAt"] = json!(stamp);
            }
            connection.execute_batch("RELEASE local_automation_dispatch")?;
        }
        Err(TaskRuntimeError::Invalid(error)) => {
            connection.execute_batch(
                "ROLLBACK TO local_automation_dispatch; RELEASE local_automation_dispatch",
            )?;
            run["status"] = json!("failed");
            run["error"] = json!(error);
            run["completedAt"] = json!(stamp);
        }
        Err(error) => {
            connection.execute_batch(
                "ROLLBACK TO local_automation_dispatch; RELEASE local_automation_dispatch",
            )?;
            return Err(error);
        }
    }
    if run["status"] != "queued" {
        connection.execute(
            "UPDATE loop_items SET metadata=?1 WHERE id=?2 AND resource_type='automation_run'",
            params![run.to_string(), text(&run, "id")],
        )?;
    }
    Ok(run)
}

fn dispatch(
    connection: &Connection,
    project: &LoopItem,
    task_id: &str,
    rule: &Value,
    run_id: &str,
) -> Result<bool, TaskRuntimeError> {
    let task = get_item_from(connection, task_id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
    if task.cloud_project_id.as_deref() != Some(&project.id) {
        return Err(TaskRuntimeError::TaskNotFound);
    }
    if task.metadata["workflow"]["automation_run_id"].is_string()
        && task.metadata["workflow"]["cancelled"] != true
        && !task.metadata["workflow"]["error"].is_string()
        && task.metadata["workflow"]["nodes"]
            .as_array()
            .is_some_and(|nodes| {
                nodes
                    .iter()
                    .any(|node| !matches!(text(node, "status"), "completed" | "forced_completed"))
            })
    {
        let has_failed: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_item_executions INDEXED BY ix_exec_item_status
              WHERE loop_item_id=?1 AND status IN ('failed','cancelled')
                AND json_extract(execution_payload,'$.automation_run_id')=?2)",
            params![
                task_id,
                text(&task.metadata["workflow"], "automation_run_id")
            ],
            |row| row.get(0),
        )?;
        if !has_failed {
            return Err(TaskRuntimeError::Invalid(
                "Issue already has an unfinished workflow".into(),
            ));
        }
    }
    let active: bool = connection.query_row("SELECT EXISTS(SELECT 1 FROM loop_item_executions WHERE loop_item_id = ?1 AND status IN ('queued','pending_approval','claimed','running','cancel_requested'))", [task_id], |row| row.get(0))?;
    if active {
        return Err(TaskRuntimeError::Invalid(
            "Issue already has an active execution".into(),
        ));
    }
    let target_id = text(rule, "targetId");
    let prompt = (task.metadata["automation"]["rule_id"] != rule["id"]
        || task.description != text(rule, "prompt"))
    .then(|| text(rule, "prompt"));
    let (user_id, agent_id, group, has_execution) = match text(rule, "targetKind") {
        "human" => {
            let user_id = local_user_id(target_id)
                .ok_or_else(|| TaskRuntimeError::Invalid("invalid local assignee".into()))?;
            (Some(user_id), None, None, false)
        }
        "agent" => {
            let agent = automation_agent(connection, &project.id, target_id)?;
            let title = task.title.as_deref().unwrap_or_default();
            let message = match prompt {
                Some(prompt) => format!("{prompt}\n\n{title}\n{}", task.description),
                None => format!("{title}\n{}", task.description),
            };
            create_local_execution(
                connection,
                task_id,
                &project.id,
                target_id,
                &agent,
                task.priority.as_deref().unwrap_or("none"),
                json!({"message":message, "automation_run_id":run_id, "runnerSelection": rule["runnerSelection"]}),
            )?;
            (None, Some(target_id), None, true)
        }
        "collaboration_group" => {
            let group = collaboration_group(project, target_id)?;
            let execution = dispatch_collaboration_group_assignment(
                connection,
                CollaborationGroupExecutionInput {
                    item_id: task_id,
                    project,
                    group: &group,
                    issue_title: task.title.as_deref().unwrap_or_default(),
                    issue_description: &task.description,
                    issue_status: task.status.as_deref(),
                    prompt,
                    priority: task.priority.as_deref().unwrap_or("none"),
                    payload: json!({"automation_run_id":run_id,"runnerSelection":rule["runnerSelection"]}),
                },
            )?;
            (None, None, Some(group.to_string()), execution.is_some())
        }
        _ => {
            return Err(TaskRuntimeError::Invalid(
                "unsupported local automation target".into(),
            ))
        }
    };
    let status = if has_execution {
        Some(project_status::robot_assignment_status(
            &project.metadata,
            task.status.as_deref().unwrap_or_default(),
        ))
    } else {
        task.status.as_deref()
    };
    // Preserve the dispatch just linked by a human group. Reassignments to a
    // direct recipient or an AI group must retire the previous coordinator.
    let had_group = task.metadata["collaboration_group"].is_object()
        || task.metadata["human_coordination_dispatch"].is_string()
        || task.metadata["collaboration_group_assignment_key"].is_string();
    connection.execute(
        "UPDATE loop_items
         SET assignee_user_id=:user, assignee_agent_id=:agent, status=:status,
             metadata=CASE
               WHEN :group IS NULL AND :had_group THEN json_remove(metadata,'$.collaboration_group',
                   '$.human_coordination_dispatch','$.collaboration_group_assignment_key')
               WHEN :group IS NULL THEN metadata
               ELSE json_set(CASE
                   WHEN NOT :had_group THEN metadata
                   WHEN :has_execution THEN json_remove(metadata,'$.human_coordination_dispatch',
                       '$.collaboration_group_assignment_key')
                   ELSE json_remove(metadata,'$.collaboration_group_assignment_key')
                 END,'$.collaboration_group',json(:group))
             END,
             version=version+1, updated_at=:stamp
         WHERE id=:task",
        rusqlite::named_params! {
            ":user": user_id, ":agent": agent_id, ":status": status,
            ":group": group, ":had_group": had_group, ":has_execution": has_execution,
            ":stamp": now(), ":task": task_id,
        },
    )?;
    if has_execution {
        let updated =
            get_item_from(connection, task_id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
        on_task_status_changed(
            connection,
            Some(project),
            &updated,
            task.status.as_deref(),
            Some(text(rule, "id")),
        )?;
    }
    Ok(has_execution)
}

impl LocalTaskStore {
    pub fn cancel_project_automation_run(
        &self,
        project_id: &str,
        run_id: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let mut run = self.project_automation_run(project_id, run_id)?;
        let current = self.automation_run_state(project_id, &run)?;
        if matches!(
            text(&current, "status"),
            "succeeded" | "failed" | "cancelled"
        ) {
            return Ok(json!({"run":current,"executions":[]}));
        }
        // Fence workflow advancement before cancelling executions, including a racing completion.
        {
            let mut connection = self.connection()?;
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let stamp = now();
            transaction.execute("UPDATE loop_items SET metadata=json_set(metadata,'$.workflow.cancelled',json('true')), version=version+1, updated_at=?1 WHERE id=?2 AND json_extract(metadata,'$.workflow.automation_run_id')=?3",params![stamp,text(&run,"issueId"),run_id])?;
            run["status"] = json!("cancelled");
            run["updatedAt"] = json!(stamp);
            run["completedAt"] = json!(stamp);
            transaction.execute(
                "UPDATE loop_items SET metadata=?1, updated_at=?2 WHERE id=?3",
                params![run.to_string(), stamp, run_id],
            )?;
            transaction.commit()?;
        }
        let ids = {
            let connection = self.connection()?;
            let mut statement = connection.prepare(
                "SELECT e.id FROM loop_items a INDEXED BY idx_loop_items_parent_type
                  CROSS JOIN loop_item_executions e
                  WHERE a.parent_id=?2 AND a.resource_type='automation_run_attempt'
                    AND e.id=a.sort_order AND e.cloud_project_id=?1
                    AND e.loop_item_id=?3",
            )?;
            let ids = statement
                .query_map(params![project_id, run_id, text(&run, "issueId")], |row| {
                    row.get::<_, i64>(0)
                })?
                .collect::<Result<Vec<_>, _>>()?;
            ids
        };
        let mut executions = Vec::new();
        for id in ids {
            executions.push(self.cancel_execution(id, None)?);
        }
        Ok(json!({"run":run,"executions":executions}))
    }

    pub fn retry_project_automation_run(
        &self,
        project_id: &str,
        run_id: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let run = self.project_automation_run(project_id, run_id)?;
        // Creation conflicts never own executions. Check the selected target
        // once, under the write lock, without first rendering its history.
        let choice = run.get("creationSelection");
        let current = choice
            .is_none()
            .then(|| self.automation_run_state(project_id, &run))
            .transpose()?;
        let status = text(current.as_ref().unwrap_or(&run), "status");
        if !matches!(status, "failed" | "cancelled") {
            return Err(TaskRuntimeError::Invalid(
                "only failed or cancelled automation runs can be retried".into(),
            ));
        }
        self.run_project_automation_with_selection(
            project_id,
            text(&run, "automationId"),
            Some(text(&run, "issueId")),
            choice.map(|choice| text(choice, "revision")),
        )
    }

    fn project_automation_run(
        &self,
        project_id: &str,
        run_id: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        let item = get_item_from(&connection, run_id, "automation_run")?
            .ok_or_else(|| TaskRuntimeError::Invalid("automation run not found".into()))?;
        if item.cloud_project_id.as_deref() != Some(project_id) {
            return Err(TaskRuntimeError::Invalid(
                "automation run does not belong to this project".into(),
            ));
        }
        Ok(item.metadata)
    }

    pub fn tick_project_automations(&self) -> Result<(), TaskRuntimeError> {
        self.tick_project_automations_at(Utc::now())
    }

    pub(super) fn tick_project_automations_at(
        &self,
        current_time: chrono::DateTime<Utc>,
    ) -> Result<(), TaskRuntimeError> {
        let projects = self.list_projects()?;
        for project in projects {
            if project.metadata["project_store"] == "backend" {
                continue;
            }
            let has_scheduled_rule = rules(&project)
                .iter()
                .any(|rule| enabled(rule) && text(rule, "triggerType") == "schedule");
            if !has_scheduled_rule {
                continue;
            }
            let mut connection = self.connection()?;
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut project = get_item_from(&transaction, &project.id, "project")?
                .ok_or(TaskRuntimeError::ProjectNotFound)?;
            let mut changed = false;
            for rule in rules(&project).to_vec() {
                if !enabled(&rule) || text(&rule, "triggerType") != "schedule" {
                    continue;
                }
                let key = format!("{}:{}", text(&rule, "id"), rule["version"]);
                let next = match check_schedule_board(&project.metadata, &rule)
                    .and_then(|()| next_schedule(&rule, current_time))
                {
                    Ok(next) => next,
                    Err(error) => {
                        let error = error.to_string();
                        if project.metadata["automation_schedule_errors"][&key] == error {
                            continue;
                        }
                        if !project.metadata["automation_schedule_errors"].is_object() {
                            project.metadata["automation_schedule_errors"] = json!({});
                        }
                        project.metadata["automation_schedule_errors"][&key] = json!(error);
                        changed = true;
                        continue;
                    }
                };
                if let Some(errors) = project.metadata["automation_schedule_errors"].as_object_mut()
                {
                    changed |= errors.remove(&key).is_some();
                }
                let previous = project.metadata["automation_schedule"][&key]
                    .as_str()
                    .map(chrono::DateTime::parse_from_rfc3339)
                    .transpose()
                    .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?
                    .map(|stamp| stamp.with_timezone(&Utc));
                if let Some(due) = previous {
                    if due > current_time {
                        continue;
                    }
                    if rule_dispatch_allowed(&rule, current_time)? {
                        let scheduled_for = due.to_rfc3339();
                        for id in rule_issue_ids(&transaction, &project, &rule, due)? {
                            run_for_issue(
                                &transaction,
                                &project,
                                &id,
                                &rule,
                                "scheduled",
                                Some(&scheduled_for),
                            )?;
                        }
                    }
                }
                if !project.metadata["automation_schedule"].is_object() {
                    project.metadata["automation_schedule"] = json!({});
                }
                project.metadata["automation_schedule"][&key] = json!(next.to_rfc3339());
                changed = true;
            }
            if changed {
                transaction.execute(
                    "UPDATE loop_items SET metadata=?1 WHERE id=?2",
                    params![project.metadata.to_string(), project.id],
                )?;
            }
            transaction.commit()?;
        }
        Ok(())
    }

    pub fn run_project_automation(
        &self,
        project_id: &str,
        rule_id: &str,
        issue_id: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        self.run_project_automation_with_selection(project_id, rule_id, issue_id, None)
    }

    fn run_project_automation_with_selection(
        &self,
        project_id: &str,
        rule_id: &str,
        issue_id: Option<&str>,
        selection: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let project = get_item_from(&transaction, project_id, "project")?
            .ok_or(TaskRuntimeError::ProjectNotFound)?;
        let rule = rules(&project)
            .iter()
            .find(|rule| text(rule, "id") == rule_id);
        if let Some(expected) = selection {
            selection::validate(&transaction, &project, issue_id, rule, expected)?;
        }
        let rule =
            rule.ok_or_else(|| TaskRuntimeError::Invalid("automation rule was not found".into()))?;
        check_schedule_board(&project.metadata, rule)?;
        let ids = if let Some(id) = issue_id {
            vec![id.to_owned()]
        } else {
            rule_issue_ids(&transaction, &project, rule, Utc::now())?
        };
        let mut runs = Vec::new();
        for id in ids {
            runs.push(run_for_issue(
                &transaction,
                &project,
                &id,
                rule,
                "manual",
                None,
            )?);
        }
        transaction.commit()?;
        Ok(json!(runs))
    }
}

fn rule_issue_ids(
    connection: &rusqlite::Transaction<'_>,
    project: &LoopItem,
    rule: &Value,
    due: chrono::DateTime<Utc>,
) -> Result<Vec<String>, TaskRuntimeError> {
    if creates_issue(rule) {
        let title = format!(
            "{} · {}",
            text(rule, "name"),
            due.format("%Y-%m-%d %H:%M UTC")
        );
        let item = LocalTaskStore::insert_task_on(
            connection,
            &project.id,
            TaskCreate {
                title: title.chars().take(255).collect(),
                description: text(rule, "prompt").to_owned(),
                status: project_status::initial_status(&project.metadata)?,
                priority: "medium".into(),
                tags: vec!["automation".into()],
                assignee_user_id: None,
                assignee_agent_id: None,
                assignee_group_id: None,
                parent_id: None,
                milestone_id: None,
                workflow: None,
            },
            Default::default(),
            task_records::TaskOrigin::Automation(text(rule, "id")),
        )?;
        return Ok(vec![item.id]);
    }
    let mut statement=connection.prepare("SELECT id FROM loop_items WHERE resource_type='task' AND cloud_project_id=?1 AND deleted_at IS NULL AND status NOT IN ('completed','cancelled') ORDER BY created_at")?;
    let items = statement
        .query_map([&project.id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(items)
}
