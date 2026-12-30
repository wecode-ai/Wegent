// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A creation conflict permits choosing one unchanged assignment while the Issue is unclaimed.
use super::*;
use sha2::{Digest, Sha256};

// Use the same predicate for the history hint and the authoritative transactional check.
pub(super) const AVAILABLE: &str = "
    t.id IS NOT NULL AND t.assignee_user_id IS NULL AND t.assignee_agent_id IS NULL
    AND json_extract(t.metadata,'$.collaboration_group.id') IS NULL
    AND json_extract(t.metadata,'$.assignment_history[0]') IS NULL
    AND json_extract(t.metadata,'$.workflow.stage_mode') IS NOT 'dag'
    AND json_extract(t.metadata,'$.workflow.advancement_policy') IS NOT 'ai'";

fn role(member: &Value) -> [&Value; 4] {
    [
        &member["kind"],
        &member["id"],
        &member["responsibility"],
        &member["model_override"],
    ]
}

// Versions and display names can change without changing who performs the work.
// Hash borrowed fields once per referenced assignment, even for overlapping rules.
fn assignment_revision(
    assignment: &Value,
    assignments: &targets::Assignments<'_>,
) -> Option<String> {
    let leader = &assignment["leader"];
    if assignment["binding_required"] == true || collaboration::group_leader(assignment).is_err() {
        return None;
    }
    let mut hash = Sha256::new();
    let settings = (
        role(leader),
        &assignment["instructions"],
        &assignment["coordination_mode"],
        &assignment["execution_requirements"],
    );
    serde_json::to_writer(&mut hash, &settings).expect("JSON assignment serializes");
    for member in assignment["members"].as_array().into_iter().flatten() {
        serde_json::to_writer(&mut hash, &role(member)).expect("JSON member serializes");
    }
    hash.update(b"/stages/");
    for stage in assignment["stages"].as_array().into_iter().flatten() {
        let fields = (
            &stage["id"],
            &stage["name"],
            &stage["description"],
            role(&stage["assignee"]),
        );
        serde_json::to_writer(&mut hash, &fields).expect("JSON stage serializes");
    }
    // Numeric Team references can be rebound without touching the project.
    // Keep only the digest, never the alias map or an agent's private metadata.
    for id in wegent_protocol::collaboration::group_agent_ids(assignment) {
        if id.parse::<u64>().is_ok() {
            let binding = (id, assignments.agent_id(id).ok()?);
            serde_json::to_writer(&mut hash, &binding).expect("JSON agent IDs serialize");
        }
    }
    Some(format!("{:x}", hash.finalize()))
}

pub(super) fn snapshots<'a>(assignments: &targets::Assignments<'a>) -> HashMap<&'a str, String> {
    assignments
        .groups
        .iter()
        .filter_map(|(&id, assignment)| Some((id, assignment_revision(assignment, assignments)?)))
        .collect()
}

// Local edits can replace an unversioned rule in place. Pin its trigger and dispatch
// settings without copying prompts or runner configuration into the run history.
pub(super) fn revision(rule: &Value, snapshots: &HashMap<&str, String>) -> Option<String> {
    let settings = (
        &rule["enabled"],
        &rule["triggerType"],
        &rule["eventType"],
        &rule["eventConfig"],
        &rule["targetKind"],
        &rule["targetId"],
        &rule["prompt"],
        &rule["runnerSelection"],
        &rule["executionDeviceId"],
    );
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, &settings).expect("JSON settings serialize");
    let id = text(rule, "targetId");
    match text(rule, "targetKind") {
        "collaboration_group" => hash.update(snapshots.get(id)?.as_bytes()),
        "human" if local_user_id(id).is_some() => (),
        "agent" if !id.trim().is_empty() => (),
        _ => return None,
    }
    Some(format!("{:x}", hash.finalize()))
}

pub(super) struct Current<'a> {
    revision: String,
    filters: filters::Filters<'a>,
}

impl<'a> Current<'a> {
    pub(super) fn new(
        connection: &Connection,
        project: &LoopItem,
        rule: Option<&'a Value>,
    ) -> Result<Option<Self>, TaskRuntimeError> {
        let Some(rule) = rule else {
            return Ok(None);
        };
        if !enabled(rule)
            || rule["triggerType"] != "event"
            || rule["eventType"] != "task.created"
            || !is_assignment(rule)
        {
            return Ok(None);
        }
        let Ok(filters) = filters::Filters::parse(rule) else {
            return Ok(None);
        };
        let assignments =
            targets::assignments(connection, &project.id, &project.metadata, &[rule])?;
        let Some(revision) = revision(rule, &snapshots(&assignments)) else {
            return Ok(None);
        };
        match targets::validate_assignments(connection, &project.id, &assignments, &[rule]) {
            Ok(()) => Ok(Some(Self { revision, filters })),
            Err(TaskRuntimeError::Invalid(_)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub(super) fn matches(&self, expected: &str, row: &Row<'_>) -> rusqlite::Result<bool> {
        if self.revision != expected {
            return Ok(false);
        }
        let priority = row.get::<_, Option<String>>("issue_priority")?;
        let tags = row.get::<_, Option<String>>("issue_tags")?;
        let tags = tags
            .as_deref()
            .and_then(|tags| serde_json::from_str(tags).ok());
        Ok(self.filters.matches(AutomationEvent::Created {
            priority: priority.as_deref().unwrap_or("none"),
            tags: tags.as_ref().unwrap_or(&Value::Null),
        }))
    }
}

pub(super) fn validate(
    transaction: &rusqlite::Transaction<'_>,
    project: &LoopItem,
    issue: Option<&str>,
    rule: Option<&Value>,
    expected: &str,
) -> Result<(), TaskRuntimeError> {
    if let Some(current) = Current::new(transaction, project, rule)? {
        let matches = transaction.query_row(
            &format!(
                "SELECT t.priority AS issue_priority, json_extract(t.metadata,'$.tags') AS issue_tags
                   FROM loop_items t
                  WHERE t.id=?1 AND t.cloud_project_id=?2 AND t.resource_type='task'
                    AND t.deleted_at IS NULL AND {AVAILABLE}"
            ),
            params![issue, project.id],
            |row| current.matches(expected, row),
        ).optional()?;
        if matches == Some(true) {
            return Ok(());
        }
    }
    Err(TaskRuntimeError::Invalid(
        "automation_selection_stale: The Issue or its matching automation has changed".into(),
    ))
}
