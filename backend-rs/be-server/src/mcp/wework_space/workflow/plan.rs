// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Admit one manager-selected round. The caller holds the Issue lock and
//! commits the activity receipt, assignments, queue entries and notices together.
use super::*;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::{
    background_jobs::project::{assignments, authority, queue},
    issue_assignment,
};
use std::sync::Arc;
use wegent_project_coordination::{
    loop_tasks::human_task_binding::collaboration_human_assignment_id,
    project_group_access::resolve_agent_on,
};

pub(super) fn normalize(plan: &Value) -> Result<Value, Error> {
    let round = plan["round_id"]
        .as_str()
        .filter(|v| (1..=128).contains(&v.chars().count()))
        .ok_or_else(|| invalid("Invalid round ID"))?;
    let items = plan["items"]
        .as_array()
        .filter(|values| (1..=20).contains(&values.len()))
        .ok_or_else(|| invalid("Provide between 1 and 20 assignments"))?;
    let mut seen = std::collections::HashSet::new();
    let mut commands = Vec::with_capacity(items.len());
    for item in items {
        let mut command = json!({});
        for (key, alias, min, max) in [
            ("assignment_id", "assignmentId", 1, 128),
            ("title", "title", 1, 500),
            ("instructions", "instructions", 1, 100_000),
            ("assignee_type", "assigneeType", 1, 12),
            ("assignee_id", "assigneeId", 1, 128),
            ("model_id", "modelId", 0, 255),
            ("workflow_stage_id", "workflowStageId", 0, 128),
        ] {
            let value = item.get(alias).unwrap_or(&item[key]);
            let valid = value
                .as_str()
                .is_some_and(|s| (min..=max).contains(&s.chars().count()))
                || (min == 0 && value.is_null());
            if !valid {
                return Err(invalid(&format!("Invalid {key}")));
            }
            command[key] = value.clone();
        }
        if command["assignee_type"] == "investigator" {
            command["assignee_type"] = json!("agent");
            command["read_only"] = json!(true);
        }
        if !matches!(command["assignee_type"].as_str(), Some("human" | "agent")) {
            return Err(invalid("Invalid assignee type"));
        }
        if !seen.insert(command["assignment_id"].clone()) {
            return Err(invalid("Duplicate assignment ID in collaboration round"));
        }
        commands.push(command);
    }
    let investigation = commands.iter().any(|item| item["read_only"] == true);
    if investigation && commands.iter().any(|item| item["read_only"] != true) {
        return Err(invalid(
            "A read-only investigation requires investigator assignments only",
        ));
    }
    Ok(json!({"round_id":round,"items":commands,"investigation":investigation}))
}

struct Round<'a> {
    lookup: ResourceLookup<'a>,
    erp: &'a Arc<dyn ErpProvider + Send + Sync>,
    actor: i32,
    issue: &'a store::Node,
    manager: &'a Manager,
    round: &'a str,
    message_id: &'a str,
    server_dispatch: bool,
}

enum Assignee {
    Human(i32, String),
    Agent(Box<store::Node>),
}

fn validate_member(
    group: &Value,
    command: &Value,
    server_dispatch: bool,
    matches: impl Fn(&Value) -> bool,
) -> Result<(), Error> {
    let stage_id = &command["workflow_stage_id"];
    let stage = group["stages"]
        .as_array()
        .and_then(|stages| stages.iter().find(|stage| &stage["id"] == stage_id));
    if server_dispatch && authority::truthy(stage_id) && stage.is_none() {
        return Err(invalid("Unknown collaboration stage"));
    }
    if matches(&group["leader"]) {
        return Err(invalid(
            "Collaboration group leader cannot execute an assignment",
        ));
    }
    if !group["members"]
        .as_array()
        .is_some_and(|items| items.iter().any(&matches))
    {
        return Err(invalid(
            "Assignment target is not part of the collaboration group",
        ));
    }
    if server_dispatch
        && let Some(stage) = stage
        && authority::truthy(&stage["assignee"])
        && !matches(&stage["assignee"])
    {
        return Err(invalid("Stage assignee does not match assignment"));
    }
    Ok(())
}

impl Round<'_> {
    async fn resolve(
        &self,
        tx: &mut Tx,
        project: &store::Node,
        command: &Value,
    ) -> Result<Assignee, Error> {
        let id = command["assignee_id"]
            .as_str()
            .ok_or_else(|| invalid("Missing assignee ID"))?;
        if command["assignee_type"] == "human" {
            validate_member(
                &self.manager.group,
                command,
                self.server_dispatch,
                |value| value["kind"] == "human" && member_id(value) == id,
            )?;
            let user = id
                .parse::<i32>()
                .map_err(|_| invalid("Human member id must be numeric"))?;
            if matches!(
                project.metadata.0["task_provider"].as_str(),
                Some("github" | "gitlab")
            ) {
                authority::execution_priority_on(&mut &mut *tx, &project.id, user.into())
                    .await
                    .map_err(|_| invalid("Assignee is not a member of this Project"))?;
            }
            let human = issue_assignment::active_assignee(tx, user)
                .await
                .map_err(internal)?
                .ok_or_else(|| invalid("Human assignee is not active"))?;
            return Ok(Assignee::Human(user, human.user_name));
        }
        let agent = resolve_agent_on(&mut &mut *tx, &project.id, id)
            .await
            .map_err(|_| invalid("Robot not found"))?;
        let team = &agent.metadata.0["wegent_team_id"];
        validate_member(
            &self.manager.group,
            command,
            self.server_dispatch,
            |value| {
                let key = member_id(value);
                value["kind"] == "agent"
                    && !key.is_empty()
                    && (key == agent.id
                        || (!team.is_null() && key == crate::json_compat::python_str(team)))
            },
        )?;
        Ok(Assignee::Agent(Box::new(agent)))
    }

    async fn agent(
        &self,
        tx: &mut Tx,
        agent: &store::Node,
        command: &Value,
        index: usize,
    ) -> Result<Value, Error> {
        let mut activity = json!({
            "assignee_type":"agent","assignment_id":command["assignment_id"],"task_title":command["title"],
            "instructions":command["instructions"],"assignee_id":command["assignee_id"],"agent_id":agent.id,
            "agent_name":([agent.title.as_str(),agent.name.as_str()].into_iter().find(|s|!s.is_empty()).unwrap_or("AI")),
            "workflow_stage_id":command["workflow_stage_id"]
        });
        if !self.server_dispatch {
            return Ok(activity);
        }
        let assignment = command["assignment_id"]
            .as_str()
            .ok_or_else(|| invalid("Missing assignment ID"))?;
        let run = hash(format!("{}:{assignment}", self.message_id));
        let scope = format!("assignment:{run}");
        let mut context = json!({
            "dispatch_kind":"collaboration_group","collaboration_dispatch_execution_id":self.manager.execution,
            "dispatch_role":"member","runner_selection":null,"dispatch_task_id":self.issue.id,
            "manager_agent_id":self.manager.agent,"dispatch_protocol_version":2,
            "assignment_key":self.issue.metadata.0["collaboration_group_assignment_key"],
            "collaboration_group_id":self.manager.group["id"],"dispatch_id":self.manager.dispatch,
            "coordination_round_id":self.round,"assignment_id":assignment,"run_id":run,"assignment_index":index,
            "workflow_stage_id":command["workflow_stage_id"],"workflow_task_title":command["title"],"model":command["model_id"]
        });
        if command["read_only"] == true {
            context["read_only_investigation"] = json!(true);
            activity["read_only"] = json!(true);
        }
        if self.manager.human() {
            context["manager_agent_id"] = Value::Null;
            context["collaboration_dispatch_execution_id"] = Value::Null;
        }
        let mut plan = match Box::pin(assignments::admit_agent(
            self.lookup,
            self.erp,
            self.issue,
            agent,
            self.actor.into(),
            context,
            "",
            assignments::Selection::GroupMember {
                leader: &self.manager.intent,
                automatic: !self.manager.human(),
            },
        ))
        .await
        {
            Ok(plan) => plan,
            Err(error)
                if self.manager.human()
                    && error.is::<crate::background_jobs::project::routing::DeferredChoice>() =>
            {
                return Err(
                    issue_assignment::routing_error(tx, self.lookup, self.actor, error)
                        .await
                        .map_err(internal)?,
                );
            }
            Err(_) => return Err(invalid("Member runtime unavailable")),
        };
        if command["read_only"] == true
            && (plan.environment == "wegent"
                || plan.context["runtime"]
                    .as_str()
                    .or_else(|| plan.config["runtime"].as_str())
                    .unwrap_or("codex")
                    != "codex")
        {
            return Err(invalid(
                "Read-only investigation requires a Codex device member",
            ));
        }
        // Revalidate permissions on the same connection as the queue insert.
        queue::prepare_on(&mut &mut *tx, self.issue, &mut plan)
            .await
            .map_err(|_| denied())?;
        let execution = queue::enqueue_intent_on(
            tx,
            self.issue,
            Some(&run),
            queue::IntentScope::Fresh(&scope),
            &plan,
        )
        .await
        .map_err(internal)?;
        activity["execution_id"] = json!(execution.id);
        Ok(activity)
    }

    async fn human(
        &self,
        tx: &mut Tx,
        project: &store::Node,
        user: i32,
        name: &str,
        command: &Value,
    ) -> Result<(Value, Option<notifications::Pending>), Error> {
        let assignment = command["assignment_id"]
            .as_str()
            .ok_or_else(|| invalid("Missing assignment ID"))?;
        let human_id = if self.server_dispatch {
            store::new_uuid()
        } else {
            collaboration_human_assignment_id(&self.manager.dispatch, self.round, assignment)
        };
        let activity = json!({
            "assignee_type":"human","work_id":format!("human_assignment:{human_id}"),
            "human_assignment_id":human_id,"status":"queued","assignment_id":assignment,
            "task_title":command["title"],"instructions":command["instructions"],
            "human_user_id":user,"human_user_name":name,"workflow_stage_id":command["workflow_stage_id"]
        });
        let issue = self.issue;
        issue_assignment::inbox::stage_wakeup(
            tx,
            &issue.id,
            user,
            json!({
                "projectId":project.id,"itemId":issue.id,"assignmentId":assignment
            }),
        )
        .await
        .map_err(internal)?
        .flush(tx)
        .await
        .map_err(internal)?;
        let existing:Option<(i64,)>=tx.fetch_optional(
            "SELECT 1 FROM wework_notifications WHERE user_id=? AND kind='issue_dispatch_assignment' \
            AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.humanAssignmentId'))=? LIMIT 1",
            (user,human_id.as_str())
        ).await.map_err(internal)?;
        if existing.is_some() {
            return Ok((activity, None));
        }
        let mut payload = notifications::target(self.lookup.mysql, project, issue, 0)
            .await
            .map_err(internal)?;
        let values = json!({
            "assigneeName":name,"action":"create_personal_task","projectId":project.id,"itemId":issue.id,
            "issueId":issue.id,"dispatchTaskId":human_id,"humanAssignmentId":human_id,
            "dispatchId":self.manager.dispatch,"roundId":self.round,"assignmentId":assignment,
            "taskTitle":command["title"],"instructions":command["instructions"],"workflowStageId":command["workflow_stage_id"],
            "idempotencyKey":format!("human-assignment:{human_id}")
        });
        payload
            .as_object_mut()
            .ok_or_else(denied)?
            .extend(values.as_object().expect("object").clone());
        if !self.manager.name.is_empty() {
            payload["actorName"] = json!(self.manager.name)
        }
        let title = format!("新任务：{}", command["title"].as_str().unwrap_or_default());
        let notice = notifications::create_on(
            tx,
            user.into(),
            self.actor.into(),
            "issue_dispatch_assignment",
            &title,
            "负责人向你分配了协作任务。",
            payload,
        )
        .await
        .map_err(internal)?;
        Ok((activity, Some(notice)))
    }

    async fn owner(&self, tx: &mut Tx, project: &store::Node, owner: &Value) -> Result<(), Error> {
        let tags = wegent_protocol::collaboration::round_stage_tags(
            &project.metadata.0["board_views"],
            &self.manager.group,
            owner,
            &self.issue.metadata.0["tags"],
        );
        project_owner(
            tx,
            self.issue,
            self.actor,
            if self.manager.human() {
                None
            } else {
                Some(self.manager.agent.as_str())
            },
            &self.manager.name,
            owner,
            tags,
        )
        .await
    }
}

pub(super) async fn project_owner(
    tx: &mut Tx,
    issue: &store::Node,
    actor: i32,
    agent_id: Option<&str>,
    agent_name: &str,
    owner: &Value,
    stage_tags: Option<Value>,
) -> Result<(), Error> {
    let human = owner["assignee_type"] == "human";
    let (kind, key, name) = if human {
        ("human", "human_user_id", "human_user_name")
    } else {
        ("agent", "agent_id", "agent_name")
    };
    let id = crate::json_compat::python_str(&owner[key]);
    let name = owner[name].as_str().unwrap_or_default();
    issue_assignment::record_round_owner(tx, issue, actor, kind, &id, name)
        .await
        .map_err(internal)?;
    let mut meta = issue.meta();
    if let Some(tags) = stage_tags {
        meta["tags"] = tags;
    }
    let mut history = meta["assignment_history"]
        .take()
        .as_array()
        .cloned()
        .unwrap_or_default();
    history.push(json!({
            "by_user_id":actor,"by_agent_id":agent_id,"by_agent_name":agent_name,
            "to_type":if human{"user"}else{"agent"},"to_id":id,"to_name":name,
            "action":if history.is_empty(){"assign"}else{"reassign"},"at":store::iso(chrono::Utc::now().naive_utc())
        }));
    meta["assignment_history"] = Value::Array(history);
    let schema = crate::issue_write_schema::LoopNodeSchema::load(tx)
        .await
        .map_err(internal)?;
    let unset_user = schema.unset("assignee_user_id", "0");
    let team = schema.unset("assignee_team_id", "0");
    let agent = if human { "" } else { id.as_str() };
    let user = owner["human_user_id"].as_i64();
    let sql = format!(
        "UPDATE loop_items SET assignee_user_id=COALESCE(?,{unset_user}), \
            assignee_agent_id=?, assignee_team_id={team}, metadata=?,updated_by_user_id=?, \
            version=version+1, updated_at=now() WHERE id=? AND resource_type='task'"
    );
    tx.execute(sql, (user, agent, Json(meta), actor, issue.id.as_str()))
        .await
        .map_err(internal)?;
    Ok(())
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn submit(
    tx: &mut Tx,
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    user: &UserRow,
    issue: &store::Node,
    manager: &Manager,
    plan: &Value,
    message_id: &str,
) -> Result<(Value, Vec<Value>, Vec<notifications::Pending>), Error> {
    let round = plan["round_id"]
        .as_str()
        .ok_or_else(|| invalid("Missing round ID"))?;
    let commands = plan["items"]
        .as_array()
        .ok_or_else(|| invalid("Missing items"))?;
    let batch = Round {
        lookup,
        erp,
        actor: user.id,
        issue,
        manager,
        round,
        message_id,
        server_dispatch: manager.intent["origin_context"]["dispatch_protocol_version"] == 2,
    };
    let project = store::get_on(&mut &mut *tx, "project", &issue.cloud_project_id)
        .await
        .map_err(internal)?
        .ok_or_else(denied)?;
    let mut assignees = Vec::with_capacity(commands.len());
    for command in commands {
        assignees.push(batch.resolve(tx, &project, command).await?)
    }
    let mut activity = Vec::new();
    let mut pending = Vec::new();
    let mut humans = Vec::new();
    let mut agents = Vec::new();
    for (command, recipient) in commands.iter().zip(assignees) {
        match recipient {
            Assignee::Agent(agent) => {
                let entry = Box::pin(batch.agent(tx, &agent, command, activity.len())).await?;
                if batch.server_dispatch {
                    agents.push(entry.clone())
                }
                activity.push(entry);
            }
            Assignee::Human(id, name) => {
                let (entry, notice) = batch.human(tx, &project, id, &name, command).await?;
                pending.extend(notice);
                humans.push(entry.clone());
                activity.push(entry);
            }
        }
    }
    if plan["investigation"] != true
        && let Some(owner) = humans.first().or_else(|| activity.first())
    {
        batch.owner(tx, &project, owner).await?;
    }
    let mut response =
        json!({"dispatch_id":manager.dispatch,"round_id":round,"human_assignments":humans});
    if batch.server_dispatch {
        response["agent_assignments"] = Value::Array(agents)
    }
    Ok((response, activity, pending))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn investigation_cannot_mix_writable_assignments_or_trust_client_flags() {
        let mut item = json!({"assignment_id":"a","title":"title","instructions":"details","assignee_type":"investigator","assignee_id":"1"});
        let plan = normalize(&json!({"round_id":"r","items":[item]}))
            .ok()
            .unwrap();
        assert_eq!(plan["investigation"], true);
        assert_eq!(plan["items"][0]["read_only"], true);
        let mut other = item.clone();
        other["assignment_id"] = json!("b");
        other["assignee_type"] = json!("agent");
        other["read_only"] = json!(true);
        assert!(normalize(&json!({"round_id":"r","items":[item,other]})).is_err());
        item["assignee_type"] = json!("human");
        assert_eq!(
            normalize(&json!({"round_id":"r","items":[item,other]}))
                .ok()
                .unwrap()["investigation"],
            false
        );
    }

    #[test]
    fn receipt_uses_normalized_commands_and_rejects_duplicate_ids() {
        let item = json!({"assignmentId":"a","title":"title","instructions":"details","assigneeType":"human","assigneeId":"1","untrusted":true});
        let normalized = normalize(&json!({"round_id":"r","items":[item]}))
            .ok()
            .unwrap();
        assert_eq!(
            normalized["items"][0],
            json!({"assignment_id":"a","title":"title","instructions":"details","assignee_type":"human","assignee_id":"1","model_id":null,"workflow_stage_id":null})
        );
        assert!(normalize(&json!({"round_id":"r","items":[item,item]})).is_err());
        assert!(normalize(&json!({"round_id":"r","items":[]})).is_err());
    }

    #[test]
    fn group_and_stage_must_both_authorize_nonleader_member() {
        let group = json!({
            "leader":{"kind":"agent","id":"manager"},
            "members":[{"kind":"agent","id":"manager"},{"kind":"human","id":"1"},{"kind":"human","id":"2"}],
            "stages":[{"id":"s","assignee":{"kind":"human","id":"1"}}]
        });
        let valid = |stage: &str, id: &str| {
            validate_member(
                &group,
                &json!({"workflow_stage_id":stage}),
                true,
                |member| member["id"] == id,
            )
            .is_ok()
        };
        assert!(valid("s", "1"));
        assert!(!valid("s", "2"));
        assert!(!valid("missing", "1"));
        assert!(!valid("", "manager"));
        assert!(!valid("", "outsider"));
    }
}
