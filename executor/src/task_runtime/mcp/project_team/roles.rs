// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project agents own their roles. The editor persists named roles as special
//! reference stages, while the native roster contains one entry per identity.

use super::*;
use crate::task_runtime::ProjectUpdate;
use uuid::Uuid;

mod roster;

const COLLECTION: &str = "collaboration-groups";

pub(super) fn local(
    runtime: &TaskRuntime,
    project_id: &str,
    args: &Value,
    user_id: Option<i64>,
) -> Result<Value, String> {
    let mut project = runtime
        .get_project(project_id)
        .map_err(|error| error.to_string())?;
    let mut assignments = Assignments::local(runtime, &mut project)?;
    let ids = requested_agents(args)?;
    let names = runtime
        .stand_in_store()
        .project_agent_names(project_id, &ids)
        .map_err(|error| error.to_string())?;
    let (existing, body) = prepare(&assignments, project_id, args, &names)?;
    let now = chrono::Utc::now().to_rfc3339();
    let index = if let Some(key) = existing {
        assignments.by_id[&key]
    } else {
        assignments.rows.push(json!({
            "id":format!("local-group-{}",Uuid::new_v4()),"workspace_id":"wework-local-workspace",
            "owner_type":"project","owner_id":project_id,"version":0,
            "created_by_user_id":user_id.unwrap_or(project.created_by_user_id),"created_at":now,
            "description":"","instructions":"","execution_requirements":{"required_tags":[]}
        }));
        assignments.rows.len() - 1
    };
    let row = &mut assignments.rows[index];
    let next = row["version"]
        .as_i64()
        .and_then(|v| v.checked_add(1))
        .ok_or("Invalid assignment version")?;
    row.as_object_mut()
        .ok_or("Invalid assignment")?
        .extend(body);
    row["version"] = json!(next);
    row["updated_at"] = Value::String(now);
    let result = view(&assignments.rows[index], project_id, false, &assignments);
    // The project version guards the read/modify/write of the entire native
    // assignment array. The assignment version guards stale agent-editor input.
    runtime
        .update_project(
            project_id,
            ProjectUpdate {
                version: project.version,
                collaboration_groups: Some(Value::Array(assignments.rows)),
                ..Default::default()
            },
        )
        .map_err(|error| error.to_string())?;
    Ok(result)
}

pub(in super::super) async fn configure_backend_roles(
    context: &BackendToolContext<'_>,
    args: &Value,
    catalog: Option<Assignments>,
) -> Result<Value, String> {
    let ids = requested_agents(args)?;
    let assignments = match catalog {
        Some(assignments) => assignments,
        None => Assignments::backend(context).await?,
    };
    let names = ids
        .into_iter()
        .filter_map(|key| Some((key.to_owned(), assignments.agent_name(key)?.to_owned())))
        .collect();
    let (existing, body) = prepare(&assignments, context.project_id, args, &names)?;
    let mut path = vec![COLLECTION];
    let method = if let Some(ref key) = existing {
        path.push(key);
        Method::PATCH
    } else {
        Method::POST
    };
    let saved = project_config::request(context, method, &path, Some(&Value::Object(body))).await?;
    Ok(view(&saved, context.project_id, false, &assignments))
}

fn requested_agents(args: &Value) -> Result<Vec<&str>, String> {
    let leader = id(args, "agent_id")?;
    let roles = args["roles"]
        .as_array()
        .filter(|roles| !roles.is_empty())
        .ok_or("At least one role is required")?;
    let mut ids = HashSet::from([leader]);
    for role in roles {
        let assignee = id(role, "agent_id")?;
        if assignee == leader {
            return Err("The leader cannot execute a delegated role".into());
        }
        id(role, "name")?;
        ids.insert(assignee);
    }
    Ok(ids.into_iter().collect())
}

fn editable(row: &Value, project: &str) -> bool {
    (row["owner_type"].is_null() || row["owner_type"] == "project")
        && (row["owner_id"].is_null() || row["owner_id"] == project)
        && row["leader"]["kind"] == "agent"
        && row["personal_team_managed"] != true
        && row["binding_required"] != true
}

fn prepare(
    assignments: &Assignments,
    project: &str,
    args: &Value,
    names: &HashMap<String, String>,
) -> Result<(Option<String>, serde_json::Map<String, Value>), String> {
    let agent = id(args, "agent_id")?;
    let selected = assignments.resolve("agent", agent, args["assignment_id"].as_str())?;
    let leader_name = names
        .get(agent)
        .ok_or("The leader must be an active project agent")?;
    let current = selected.and_then(|key| assignments.get(key));
    let mut body = serde_json::Map::new();
    let leader = if let Some(row) = current {
        if !editable(row, project) || assignments.canonical(id(&row["leader"], "id")?) != agent {
            return Err(
                "Configure the original agent or its project bindings to edit these roles".into(),
            );
        }
        if args["expected_version"] != row["version"] || row["version"].as_i64().unwrap_or(0) < 1 {
            return Err(
                "Assignment version conflict. Refresh list_project_agents with agent_id.".into(),
            );
        }
        if ["stages", "leader_responsibility", "required_tags"]
            .iter()
            .any(|key| args.get(*key).is_some())
        {
            return Err("Stages, leader responsibility and required tags are initial setup fields. Edit existing workflow stages in the project agent editor.".into());
        }
        body.insert("version".into(), row["version"].clone());
        row["leader"].clone()
    } else {
        if args["expected_version"] != 0 {
            return Err(
                "No existing role assignment. Use expected_version 0 for the first setup.".into(),
            );
        }
        let leader = json!({"kind":"agent","id":agent,"name":leader_name,
            "responsibility":args["leader_responsibility"].as_str().unwrap_or_default()});
        if let Some(tags) = args.get("required_tags") {
            body.insert(
                "execution_requirements".into(),
                json!({"required_tags":tags}),
            );
        }
        body.insert("leader".into(), leader.clone());
        body.insert("coordination_mode".into(), json!("manager"));
        body.insert("name".into(), json!(leader_name));
        leader
    };
    for field in ["name", "description", "instructions"] {
        if let Some(value) = args.get(field) {
            body.insert(field.into(), value.clone());
        }
    }
    if let Some(name) = body.get("name").and_then(Value::as_str) {
        check_name(name, assignments, selected)?;
    }
    let (members, mut stages) =
        roster::revise(current, &leader, &args["roles"], names, assignments)?;
    if let Some(workflow) = args.get("stages") {
        roster::add_workflow(workflow, &members, &mut stages)?;
    }
    body.insert("members".into(), Value::Array(members));
    body.insert("stages".into(), Value::Array(stages));
    Ok((selected.map(str::to_owned), body))
}

fn check_name(name: &str, assignments: &Assignments, selected: Option<&str>) -> Result<(), String> {
    if name.trim().is_empty() || name.chars().count() > 100 {
        return Err("Choose an assignment name of 1–100 characters".into());
    }
    let folded = name.to_lowercase();
    if assignments.rows.iter().any(|row| {
        row["id"].as_str() != selected
            && row["name"]
                .as_str()
                .is_some_and(|old| old.to_lowercase() == folded)
    }) {
        return Err("This assignment name is already in use. Choose a distinct name.".into());
    }
    Ok(())
}

pub(super) fn view(
    row: &Value,
    project: &str,
    include_instructions: bool,
    assignments: &Assignments,
) -> Value {
    let missing = row["id"]
        .as_str()
        .is_some_and(|key| assignments.missing_binding(key));
    let versioned = row["version"].as_i64().is_some_and(|version| version > 0);
    let mut item = json!({
        "assignment_id":row["id"], "agent_id":row["leader"]["id"].as_str().map(|key|assignments.canonical(key)),"version":row["version"],
        "leader_responsibility":row["leader"]["responsibility"],
        "required_tags":row["execution_requirements"]["required_tags"],
        "name":row["name"],"description":row["description"],
        "can_configure_roles":editable(row,project) && versioned && !missing, "binding_required":missing || row["binding_required"]==true
    });
    if include_instructions
        && item["can_configure_roles"] == true
        && row["instructions"].is_string()
    {
        item["instructions"] = row["instructions"].clone();
    }
    item["roles"] = Value::Array(roster::view(row, assignments));
    item["stages"] = Value::Array(roster::workflow(row, assignments));
    item
}
