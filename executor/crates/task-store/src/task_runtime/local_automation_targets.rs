// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

struct Target<'a> {
    id: &'a str,
    selection: &'a Value,
    member: Option<&'a Value>,
}

pub(super) struct Assignments<'a> {
    pub(super) groups: HashMap<&'a str, &'a Value>,
    aliases: HashMap<String, Option<String>>,
}

impl Assignments<'_> {
    pub(super) fn agent_id<'a>(&'a self, id: &'a str) -> Result<&'a str, TaskRuntimeError> {
        match self.aliases.get(id) {
            Some(Some(resolved)) => Ok(resolved),
            Some(None) => Err(project_team::ambiguous_alias()),
            None if id.parse::<u64>().is_ok() => Err(unavailable_agent()),
            None => Ok(id),
        }
    }
}

fn unavailable_agent() -> TaskRuntimeError {
    TaskRuntimeError::Invalid("Automation agent is unavailable in this project".into())
}

// Resolve the same first matching assignment as dispatch. Human and direct
// agent rules do not need to visit unrelated role definitions.
pub(super) fn assignments<'a>(
    connection: &Connection,
    project_id: &str,
    metadata: &'a Value,
    rules: &[&Value],
) -> Result<Assignments<'a>, TaskRuntimeError> {
    let wanted: HashSet<_> = rules
        .iter()
        .filter(|rule| rule["targetKind"] == "collaboration_group")
        .map(|rule| text(rule, "targetId"))
        .collect();
    let mut assignments = HashMap::new();
    if !wanted.is_empty() {
        for assignment in metadata["collaboration_groups"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let id = text(assignment, "id");
            if wanted.contains(id) {
                assignments.entry(id).or_insert(assignment);
                if assignments.len() == wanted.len() {
                    break;
                }
            }
        }
    }
    let numeric = assignments
        .values()
        .flat_map(|group| wegent_protocol::collaboration::group_agent_ids(group))
        .filter(|id| id.parse::<u64>().is_ok())
        .collect();
    Ok(Assignments {
        aliases: project_team::automation_aliases(connection, project_id, &numeric)?,
        groups: assignments,
    })
}

pub(super) fn validate(
    connection: &Connection,
    project_id: &str,
    metadata: &Value,
    rules: &[&Value],
) -> Result<(), TaskRuntimeError> {
    if rules.is_empty() {
        return Ok(());
    }
    let assignments = assignments(connection, project_id, metadata, rules)?;
    validate_assignments(connection, project_id, &assignments, rules)
}

pub(super) fn validate_assignments(
    connection: &Connection,
    project_id: &str,
    assignments: &Assignments<'_>,
    rules: &[&Value],
) -> Result<(), TaskRuntimeError> {
    let mut targets = Vec::new();
    for rule in rules {
        let id = text(rule, "targetId");
        let selection = &rule["runnerSelection"];
        match text(rule, "targetKind") {
            "agent" => {
                targets.push(Target {
                    id,
                    selection,
                    member: None,
                });
            }
            "collaboration_group" => {
                let assignment = assignments
                    .groups
                    .get(id)
                    .filter(|assignment| assignment["binding_required"] != true)
                    .ok_or_else(|| {
                        TaskRuntimeError::Invalid("Automation roles are unavailable".into())
                    })?;
                collaboration::group_leader(assignment)?;
                add_members(&mut targets, assignments, assignment, selection)?;
            }
            _ => (),
        }
    }
    if targets.is_empty() {
        return Ok(());
    }
    let ids: HashSet<_> = targets.iter().map(|target| target.id).collect();
    let policies = project_team::automation_policies(
        connection,
        project_id,
        &ids.into_iter().collect::<Vec<_>>(),
    )?;
    for target in targets {
        let policy = policies.get(target.id).ok_or_else(unavailable_agent)?;
        validate_target(target, policy)?;
    }
    Ok(())
}

fn add_members<'a>(
    targets: &mut Vec<Target<'a>>,
    assignments: &'a Assignments<'_>,
    assignment: &'a Value,
    selection: &'a Value,
) -> Result<(), TaskRuntimeError> {
    // Match the editor's groupAgentModels ordering. A leader also listed as
    // a member keeps its own model and every other agent uses its first role.
    let mut seen = HashSet::new();
    let leader = &assignment["leader"];
    for (index, member) in std::iter::once(leader)
        .chain(assignment["members"].as_array().into_iter().flatten())
        .enumerate()
    {
        if member["kind"] != "agent" {
            continue;
        }
        let id = assignments.agent_id(text(member, "id"))?;
        if seen.insert(id) {
            targets.push(Target {
                id,
                selection,
                member: (index > 0).then_some(member),
            });
        }
    }
    Ok(())
}

fn validate_target(target: Target<'_>, policy: &Value) -> Result<(), TaskRuntimeError> {
    use crate::task_runtime::runner_routing::validate_automation;
    if let Some(member) = target.member {
        if !policy["execution_policy"].is_object() {
            return Err(TaskRuntimeError::Invalid(
                "RUNNER_CONFIGURATION_REQUIRED: configure the assigned member before automatic execution".into()
            ));
        }
        if member["model_override"].is_object() {
            let mut policy = policy.clone();
            policy["model_policy"] = json!({"mode":"fixed","model":member["model_override"]});
            return validate_automation(&policy, target.selection);
        }
    }
    validate_automation(policy, target.selection)
}
