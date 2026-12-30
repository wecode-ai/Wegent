// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Explicitly delegate one Issue to an agent's saved collaborators. Ordinary
//! assignments never look up roles or change the caller's execution target.

use super::*;

pub struct IssueRoute {
    pub local: bool,
    pub account: Option<(String, String)>,
}

impl Assignments {
    /// A local target continues through the existing versioned Issue update.
    /// For Backend projects, use the same verified account for lookup and write.
    pub async fn prepare_issue(
        runtime: &TaskRuntime,
        context: &SpaceMcpRequestContext,
        args: &mut Value,
    ) -> Result<Option<IssueRoute>, String> {
        match args.get("with_collaborators") {
            Some(Value::Bool(true)) => {}
            Some(Value::Bool(false)) if args.get("assignment_id").is_none() => return Ok(None),
            Some(Value::Bool(false)) | None => {
                return Err("assignment_id requires with_collaborators=true".into())
            }
            _ => return Err("with_collaborators must be a boolean".into()),
        }
        if !project_config::allowed(context) {
            return Err("scope_violation: delegation with collaborators requires a direct owner conversation".into());
        }
        if args["assignee_type"] != "agent" {
            return Err("with_collaborators requires assignee_type=agent".into());
        }
        id(args, "item_id")?;
        id(args, "assignee_id")?;
        if args.get("assignment_id").is_some() {
            id(args, "assignment_id")?;
        }
        let project = id(args, "space_id")?.to_owned();
        if project == wegent_local_task_store::store::DEFAULT_WORK_ITEM_PROJECT_ID {
            return Err("Choose a project space to delegate to collaborators".into());
        }
        let current = match runtime.get_project(&project) {
            Ok(row) if row.metadata["project_store"] == "local" => Some(row),
            Ok(row) if row.metadata["project_store"] == "backend" => None,
            Ok(_) => return Err("Project storage identity is unavailable".into()),
            Err(crate::task_runtime::TaskRuntimeError::ProjectNotFound) => None,
            Err(error) => return Err(error.to_string()),
        };
        let local = current.is_some();
        let space = if local {
            json!({"space_id":project,"project_store":"local","device_id":batch::device(context)?})
        } else {
            json!({"space_id":project,"project_store":"backend"})
        };
        if ["project_store", "device_id"]
            .iter()
            .any(|key| args.get(*key).is_some_and(|value| value != &space[*key]))
            || args.get("space").is_some_and(|value| value != &space)
        {
            return Err(
                "scope_violation: requested project store or device does not match this Issue"
                    .into(),
            );
        }
        batch::authorize(runtime, context, &space, "assign_board_item").await?;
        let account = if let Some(mut current) = current {
            Self::local(runtime, &mut current)?.select_issue_roles(
                args,
                &project,
                Some(runtime),
            )?;
            None
        } else if let Some(caller) = &context.personal_project_catalog {
            let account = crate::workbench_control::configuration_connection(caller)
                .await
                .map_err(|_| "Could not verify the personal project account")?
                .filter(|account| {
                    !account.backend_url.trim().is_empty() && !account.auth_token.trim().is_empty()
                })
                .ok_or("This conversation cannot delegate project work")?;
            Some((account.backend_url, account.auth_token))
        } else {
            None
        };
        Ok(Some(IssueRoute { local, account }))
    }

    pub async fn backend_issue(
        backend: &BackendToolContext<'_>,
        args: &mut Value,
    ) -> Result<(), String> {
        Self::backend(backend)
            .await?
            .select_issue_roles(args, backend.project_id, None)
    }

    fn select_issue_roles(
        &self,
        args: &mut Value,
        project_id: &str,
        runtime: Option<&TaskRuntime>,
    ) -> Result<(), String> {
        let agent = id(args, "assignee_id")?;
        let key = self
            .resolve("agent", agent, args["assignment_id"].as_str())?
            .ok_or("No saved assignment for this agent. Read list_project_agents with agent_id.")?;
        let row = self.get(key).ok_or("Unknown project assignment")?;
        if row["owner_type"] == "project"
            && !row["owner_id"].is_null()
            && row["owner_id"] != project_id
        {
            return Err("The selected assignment belongs to a different project".into());
        }
        let mut agents = HashSet::from([agent]);
        let mut collaborator = false;
        for member in row["members"].as_array().ok_or("Missing collaborators")? {
            let raw = id(member, "id")?;
            match member["kind"].as_str() {
                Some("human") => collaborator = true,
                Some("agent") => {
                    let target = self.bound_agent(row, raw)?;
                    collaborator |= target != agent;
                    agents.insert(target);
                }
                _ => return Err("Invalid collaborator in this assignment".into()),
            }
        }
        if !collaborator {
            return Err("The selected assignment has no collaborators".into());
        }
        let active = if let Some(runtime) = runtime {
            runtime
                .stand_in_store()
                .project_agent_names(project_id, &agents.iter().copied().collect::<Vec<_>>())
                .map_err(|error| error.to_string())?
                .len()
                == agents.len()
        } else {
            agents.iter().all(|key| self.agent_name(key).is_some())
        };
        if !active {
            return Err("The selected assignment references an unavailable project agent".into());
        }
        args["assignee_type"] = json!("group");
        args["assignee_id"] = json!(key);
        Ok(())
    }
}
