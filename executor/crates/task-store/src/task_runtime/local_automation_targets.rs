// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

struct Target<'a> {
    id: &'a str,
    selection: &'a Value,
    member: Option<&'a Value>,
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
    let assignments: HashMap<_, _> = metadata["collaboration_groups"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|assignment| (text(assignment, "id"), assignment))
        .collect();
    let mut targets = Vec::new();
    let mut direct = HashSet::new();
    for rule in rules {
        let id = text(rule, "targetId");
        let selection = &rule["runnerSelection"];
        match text(rule, "targetKind") {
            "agent" => {
                direct.insert(id);
                targets.push(Target {
                    id,
                    selection,
                    member: None,
                });
            }
            "collaboration_group" => {
                let assignment = assignments
                    .get(id)
                    .filter(|assignment| assignment["binding_required"] != true)
                    .ok_or_else(|| {
                        TaskRuntimeError::Invalid("Automation roles are unavailable".into())
                    })?;
                add_members(&mut targets, assignment, selection);
            }
            _ => (),
        }
    }
    if targets.is_empty() {
        return Ok(());
    }
    let ids: HashSet<_> = targets.iter().map(|target| target.id).collect();
    let aliases = ids.difference(&direct).copied().collect();
    let policies = project_team::automation_policies(
        connection,
        project_id,
        &ids.into_iter().collect::<Vec<_>>(),
        &aliases,
    )?;
    for target in targets {
        let policy = policies.get(target.id).ok_or_else(|| {
            TaskRuntimeError::Invalid("Automation agent is unavailable in this project".into())
        })?;
        validate_target(target, policy)?;
    }
    Ok(())
}

fn add_members<'a>(targets: &mut Vec<Target<'a>>, assignment: &'a Value, selection: &'a Value) {
    // Match the editor's groupAgentModels ordering. A leader also listed as
    // a member keeps its own model and every other agent uses its first role.
    let mut seen = HashSet::new();
    let leader = &assignment["leader"];
    for (index, member) in std::iter::once(leader)
        .chain(assignment["members"].as_array().into_iter().flatten())
        .enumerate()
    {
        let id = text(member, "id");
        if member["kind"] == "agent" && seen.insert(id) {
            targets.push(Target {
                id,
                selection,
                member: (index > 0).then_some(member),
            });
        }
    }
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
