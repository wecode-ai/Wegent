// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Keep the same role identifiers and per-agent duty aggregation as
//! packages/collaboration/src/platform/agentTeamRoles.ts.

use super::*;

const PREFIX: &str = "agent-role-";

fn named(stage: &Value) -> bool {
    stage["id"]
        .as_str()
        .is_some_and(|key| key.starts_with(PREFIX))
}

fn same_person(a: &Value, b: &Value) -> bool {
    a["kind"] == b["kind"] && a["id"] == b["id"]
}

fn agent(member: &Value) -> Option<&str> {
    if member["kind"] == "agent" {
        member["id"].as_str()
    } else {
        None
    }
}

fn person(key: &str, name: &str) -> Value {
    json!({"kind":"agent","id":key,"name":name,"responsibility":""})
}

// Projects imported from a template may have duties without named roles.
// The editor derives one synthetic role for each such participant.
fn implicit(row: &Value) -> Vec<Value> {
    let mut assigned = HashSet::new();
    for stage in row["stages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| named(s))
    {
        let assignee = &stage["assignee"];
        if let (Some(kind), Some(key)) = (assignee["kind"].as_str(), assignee["id"].as_str()) {
            assigned.insert((kind, key));
        }
    }
    let mut result = Vec::new();
    for member in row["members"].as_array().into_iter().flatten() {
        let (Some(kind), Some(key)) = (member["kind"].as_str(), member["id"].as_str()) else {
            continue;
        };
        if same_person(&row["leader"], member) || assigned.contains(&(kind, key)) {
            continue;
        }
        let name = member["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .unwrap_or(key);
        result.push(json!({
            "id":format!("{kind}:{key}"),"name":name,"assignee":member,
            "description":member["responsibility"].as_str().unwrap_or_default()
        }));
    }
    result
}

pub(super) fn view(row: &Value, assignments: &Assignments) -> Vec<Value> {
    let overridden: HashSet<_> = row["members"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| !m["model_override"].is_null())
        .filter_map(agent)
        .collect();
    let implicit = implicit(row);
    row["stages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| named(s))
        .chain(&implicit)
        .map(|stage| {
            let assignee = &stage["assignee"];
            let key = agent(assignee);
            json!({
                "role_id":stage["id"],"name":stage["name"],"responsibility":stage["description"],
                "agent_id":key.map(|key|assignments.canonical(key)),"assignee_type":assignee["kind"],"assignee_name":assignee["name"],
                "has_model_override":key.is_some_and(|key|overridden.contains(key))
            })
        })
        .collect()
}

pub(super) fn revise(
    current: Option<&Value>,
    leader: &Value,
    roles: &Value,
    names: &HashMap<String, String>,
    assignments: &Assignments,
) -> Result<(Vec<Value>, Vec<Value>), String> {
    let mut members = vec![leader.clone()];
    let mut stages = Vec::new();
    let mut roles_by_id = HashMap::new();
    if let Some(row) = current {
        members = row["members"]
            .as_array()
            .ok_or("Invalid agent roster")?
            .clone();
        if !members.iter().any(|m| same_person(m, leader)) {
            return Err("The existing assignment needs its leader restored".into());
        }
        stages = match &row["stages"] {
            Value::Null => vec![],
            Value::Array(stages) => stages.clone(),
            _ => return Err("Invalid project stages".into()),
        };
        for (index, stage) in stages.iter().enumerate().filter(|(_, s)| named(s)) {
            if roles_by_id
                .insert(id(stage, "id")?.to_owned(), index)
                .is_some()
            {
                return Err("Duplicate role IDs in the current assignment".into());
            }
        }
        for stage in implicit(row) {
            roles_by_id.insert(id(&stage, "id")?.to_owned(), stages.len());
            stages.push(stage);
        }
    }
    let original = current
        .and_then(|row| row["stages"].as_array())
        .map_or(&[][..], Vec::as_slice);
    // Editing a historic binding must not silently switch a stored Team
    // reference to the project agent ID or add a second member for it.
    let mut bindings = HashMap::new();
    for key in members.iter().filter_map(agent) {
        if bindings.insert(assignments.canonical(key), key).is_some() {
            return Err("Several members share the same project agent binding".into());
        }
    }
    let affected = apply_roles(roles, names, &roles_by_id, &mut stages, &bindings)?;
    let previous: HashMap<_, _> = current
        .and_then(|row| row["members"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|member| Some((agent(member)?, &member["responsibility"])))
        .collect();
    let duties = aggregate(&mut stages, original, &affected, &previous)?;
    let members = merge_members(members, &duties, &affected, names, &stages)?;
    update_assignees(&mut stages, &members, original, &previous, &affected)?;
    Ok((members, stages))
}

fn update_assignees(
    stages: &mut [Value],
    members: &[Value],
    original: &[Value],
    previous: &HashMap<&str, &Value>,
    affected: &HashSet<String>,
) -> Result<(), String> {
    let by_agent: HashMap<_, _> = members
        .iter()
        .filter_map(|m| Some((agent(m)?, m)))
        .collect();
    for (index, stage) in stages.iter_mut().enumerate() {
        let Some(key) = agent(&stage["assignee"]).filter(|key| affected.contains(*key)) else {
            continue;
        };
        let member = by_agent[key];
        // Original stages stay in order. A stage can have instructions of its
        // own, even when a role for the same person has just been renamed.
        let independent = original
            .get(index)
            .map(|old| &old["assignee"])
            .filter(|person| {
                agent(person) == Some(key)
                    && previous
                        .get(key)
                        .is_some_and(|duty| **duty != person["responsibility"])
            });
        if named(stage) {
            let mut person = independent.unwrap_or(member).clone();
            person
                .as_object_mut()
                .ok_or("Invalid role assignee")?
                .remove("model_override");
            stage["assignee"] = person;
        } else if independent.is_none() {
            stage["assignee"]["responsibility"] = member["responsibility"].clone();
        }
    }
    Ok(())
}

fn apply_roles(
    roles: &Value,
    names: &HashMap<String, String>,
    by_id: &HashMap<String, usize>,
    stages: &mut Vec<Value>,
    bindings: &HashMap<&str, &str>,
) -> Result<HashSet<String>, String> {
    let mut affected = HashSet::new();
    let mut edited = HashSet::new();
    for role in roles.as_array().ok_or("Missing agent roles")? {
        let key = id(role, "agent_id")?;
        let name = names
            .get(key)
            .ok_or("The default assignee must be an active project agent")?;
        let key = bindings.get(key).copied().unwrap_or(key);
        let stage = if role.get("role_id").is_some() {
            let role_id = id(role, "role_id")?;
            if !edited.insert(role_id) {
                return Err("The same role_id was supplied twice".into());
            }
            let index = *by_id
                .get(role_id)
                .ok_or("Unknown role_id. Refresh the agent's roles.")?;
            let previous = &stages[index]["assignee"];
            if !previous.is_null() {
                let before = agent(previous)
                    .ok_or("This role has a human assignee. Edit it in the agent role editor.")?;
                affected.insert(before.to_owned());
            }
            if named(&stages[index]) {
                &mut stages[index]
            } else {
                // As in the editor, a newly named role follows the recipient's
                // existing duties. Leave the index stable for other edits in this batch.
                let implicit = stages[index].take();
                stages.push(implicit);
                stages.last_mut().expect("Just moved an implicit role")
            }
        } else {
            stages.push(json!({}));
            stages.last_mut().expect("Just added a role")
        };
        if !named(stage) {
            stage["id"] = json!(format!("{PREFIX}{}", Uuid::new_v4()));
        }
        stage["name"] = role["name"].clone();
        stage["description"] = role["responsibility"].clone();
        stage["assignee"] = person(key, name);
        affected.insert(key.to_owned());
    }
    Ok(affected)
}

fn role_duties(stages: &[Value], affected: &HashSet<String>) -> HashMap<String, String> {
    let mut duties: HashMap<String, String> = HashMap::new();
    for stage in stages.iter().filter(|s| named(s)) {
        let Some(key) = agent(&stage["assignee"]).filter(|key| affected.contains(*key)) else {
            continue;
        };
        let total = duties.entry(key.to_owned()).or_default();
        if let Some(text) = stage["description"]
            .as_str()
            .filter(|text| !text.is_empty())
        {
            if !total.is_empty() {
                total.push('\n');
            }
            total.push_str(text);
        }
    }
    duties
}

fn aggregate(
    stages: &mut Vec<Value>,
    original: &[Value],
    affected: &HashSet<String>,
    previous: &HashMap<&str, &Value>,
) -> Result<HashMap<String, String>, String> {
    let mut index = 0;
    stages.retain_mut(|stage| {
        let implicit = index >= original.len() && !named(stage);
        index += 1;
        if !implicit {
            return true;
        }
        if !agent(&stage["assignee"]).is_some_and(|key| affected.contains(key)) {
            return false;
        }
        stage["id"] = json!(format!("{PREFIX}{}", Uuid::new_v4()));
        true
    });
    let mut duties = role_duties(stages, affected);
    // The advanced editor permits independent member instructions. Only
    // replace the member duty when it matched the previous role descriptions.
    for (key, old) in role_duties(original, affected) {
        if let (Some(duty), Some(saved)) = (
            duties.get_mut(&key),
            previous.get(key.as_str()).and_then(|value| value.as_str()),
        ) {
            if old != saved {
                saved.clone_into(duty);
            }
        }
    }
    if stages.len() > 50 || duties.values().any(|duty| duty.chars().count() > 2000) {
        return Err(
            "An assignment supports 50 stages and 2,000 responsibility characters per member"
                .into(),
        );
    }
    Ok(duties)
}

fn merge_members(
    members: Vec<Value>,
    duties: &HashMap<String, String>,
    affected: &HashSet<String>,
    names: &HashMap<String, String>,
    stages: &[Value],
) -> Result<Vec<Value>, String> {
    let mut next = Vec::new();
    let mut seen = HashSet::new();
    let references: HashSet<_> = stages
        .iter()
        .filter(|s| !named(s))
        .filter_map(|s| agent(&s["assignee"]))
        .collect();
    for mut member in members {
        if let Some(key) = agent(&member) {
            if !seen.insert(key.to_owned()) {
                return Err("Duplicate agents in the current assignment".into());
            }
            if let Some(duty) = duties.get(key) {
                member["responsibility"] = json!(duty);
            } else if affected.contains(key) {
                if !member["model_override"].is_null() || references.contains(key) {
                    return Err("Reassigning this role would remove a model override or workflow assignee. Review the binding in the agent role editor.".into());
                }
                continue;
            }
        }
        next.push(member);
    }
    for key in stages
        .iter()
        .filter(|s| named(s))
        .filter_map(|s| agent(&s["assignee"]))
    {
        if seen.insert(key.to_owned()) {
            let mut member = person(
                key,
                names
                    .get(key)
                    .ok_or("The role has no available project agent")?,
            );
            member["responsibility"] =
                json!(duties.get(key).ok_or("Missing agent responsibility")?);
            next.push(member);
        }
    }
    Ok(next)
}

pub(super) fn add_workflow(
    input: &Value,
    members: &[Value],
    stages: &mut Vec<Value>,
) -> Result<(), String> {
    let workflow = input.as_array().ok_or("Invalid workflow stages")?;
    if workflow.len() + stages.len() > 50 {
        return Err("An assignment supports up to 50 roles and workflow stages combined".into());
    }
    // Initial setup inserts the leader first. A leader may coordinate the
    // workflow but the assigned stage executors must be other participants.
    let people: HashMap<_, _> = members
        .iter()
        .skip(1)
        .filter_map(|m| Some((agent(m)?, m)))
        .collect();
    let mut keys = HashSet::new();
    let mut rows = Vec::with_capacity(workflow.len() + stages.len());
    for stage in workflow {
        let key = id(stage, "stage_id")?;
        if key.starts_with(PREFIX) || !keys.insert(key) {
            return Err("Each stage_id must be unique and distinct from a role ID".into());
        }
        let owner = match stage.get("agent_id") {
            None | Some(Value::Null) => None,
            Some(_) => Some(
                people
                    .get(id(stage, "agent_id")?)
                    .ok_or("A stage must be assigned to a non-leader agent with a role")?,
            ),
        };
        rows.push(
            json!({"id":key,"name":id(stage,"name")?,"description":stage["description"],
            "assignee":owner}),
        );
    }
    rows.append(stages);
    *stages = rows;
    Ok(())
}

pub(super) fn workflow(row: &Value, assignments: &Assignments) -> Vec<Value> {
    row["stages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| !named(s))
        .map(|stage| {
            let assignee = &stage["assignee"];
            json!({"stage_id":stage["id"],"name":stage["name"],"description":stage["description"],
               "agent_id":agent(assignee).map(|key|assignments.canonical(key)),"assignee_type":assignee["kind"]})
        })
        .collect()
}
