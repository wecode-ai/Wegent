use super::*;
use crate::task_runtime::personal_stand_in::IssueIntakeTrigger;

#[cfg(test)]
#[path = "project_intake_boundary_tests.rs"]
mod tests;

#[derive(Debug)]
pub(super) struct AssignmentIntake {
    pub(super) config: Value,
    pub(super) issue: Value,
    pub(super) binding: Value,
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn read_assignment_intake(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        event: &Value,
    ) -> Result<AssignmentIntake, AppIpcError> {
        let storage = super::stand_in_tasks::required(event, "projectStore")?;
        let id = super::stand_in_tasks::required(event, "issueId")?;
        if storage == super::stand_in_personal_issues::INDEPENDENT {
            let config = super::stand_in_personal_issues::personal_issue_role(role, user)
                .ok_or_else(|| {
                    AppIpcError::new(
                        "source_removed",
                        "Independent Issues are no longer connected",
                    )
                })?;
            let assignment = super::stand_in_tasks::required(event, "assignmentId")?;
            let issue = self.current_personal_issue(user, id, assignment).await?;
            if !super::stand_in_personal_issues::personal_assignment_after_enable(&issue, &config)
                || super::personal_stand_in::automatic_assignment_roles(
                    std::slice::from_ref(&config),
                    &issue,
                )
                .is_empty()
            {
                return Err(AppIpcError::new(
                    "source_removed",
                    "Assignment predates or no longer matches this assistant connection",
                ));
            }
            let binding = issue["human_task_binding"].clone();
            return Ok(AssignmentIntake {
                config,
                issue,
                binding,
            });
        }
        let project = super::stand_in_tasks::required(event, "projectId")?;
        let config = self
            .issue_intake_roles(
                std::slice::from_ref(role),
                user,
                project,
                storage,
                id,
                Some(IssueIntakeTrigger::Assignment),
            )
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                AppIpcError::new(
                    "source_removed",
                    "Issue scope is no longer automatic or connected",
                )
            })?;
        match config["handlingPolicy"]["automatic"].as_bool() {
            Some(true) => {}
            Some(false) => {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "Project source is no longer automatic or connected",
                ));
            }
            None => {
                return Err(AppIpcError::new(
                    "source_removed",
                    "Issue scope is no longer automatic or connected",
                ));
            }
        }
        let (issue, binding) = if storage == "cloud" {
            self.read_cloud_assignment_intake(user, &config, event)
                .await?
        } else if storage == "local" {
            let issue = store.get_task(project, id).map_err(|error| match error {
                crate::task_runtime::TaskRuntimeError::TaskNotFound
                | crate::task_runtime::TaskRuntimeError::ProjectNotFound => {
                    AppIpcError::new("source_removed", "The assigned Issue no longer exists")
                }
                error => super::stand_in::settings_error(error),
            })?;
            let mut issue = serde_json::to_value(issue)
                .map_err(|e| AppIpcError::new("invalid_assignment", e.to_string()))?;
            issue["tags"] = issue["metadata"]["tags"].clone();
            let history = issue["metadata"]["assignment_history"]
                .as_array()
                .ok_or_else(|| {
                    AppIpcError::new("invalid_assignment", "Missing assignment history")
                })?;
            let assignment = history
                .last()
                .ok_or_else(|| AppIpcError::new("invalid_assignment", "Missing assignment"))?;
            let binding = json!({"humanAssignmentId":format!("{id}-{}",history.len())});
            let expected_user_id = user.to_string();
            if binding["humanAssignmentId"] != event["assignmentId"]
                || assignment["to_type"] != "user"
                || assignment["to_id"].as_str() != Some(expected_user_id.as_str())
                || !super::stand_in::issue_after_enable(
                    &json!({"created_at":assignment["at"]}),
                    &config,
                    &issue,
                )
            {
                return Err(AppIpcError::new("invalid_assignment", "Assignment changed"));
            }
            (issue, binding)
        } else {
            return Err(AppIpcError::new(
                "invalid_assignment",
                "Invalid project storage",
            ));
        };
        if super::stand_in::personal_task_claimed(&issue) {
            return Err(AppIpcError::new(
                "source_removed",
                "The user started this assignment personally",
            ));
        }
        if issue["assignee_user_id"] != user
            || issue["cloud_project_id"] != project
            || super::personal_stand_in::matching_personal_roles(
                std::slice::from_ref(&config),
                &issue,
            )
            .is_empty()
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "The Issue no longer belongs to this role or user",
            ));
        }
        Ok(AssignmentIntake {
            config,
            issue,
            binding,
        })
    }

    async fn read_cloud_assignment_intake(
        &self,
        user: i64,
        config: &Value,
        event: &Value,
    ) -> Result<(Value, Value), AppIpcError> {
        self.verify_runtime_user(&json!({"userId":user})).await?;
        let id = super::stand_in_tasks::required(event, "issueId")?;
        let issue = self
            .runtime_http(reqwest::Method::GET, &format!("/v1/loop-items/{id}"), None)
            .await?;
        let assignments = self
            .runtime_http(
                reqwest::Method::GET,
                &format!("/v1/loop-items/{id}/assignments"),
                None,
            )
            .await?;
        let active = assignments["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row["id"] == event["assignmentId"] && row["status"] == "active");
        if issue["human_task_binding"]["assignmentId"] != event["assignmentId"]
            || !active.is_some_and(|row| super::stand_in::issue_after_enable(row, config, &issue))
        {
            return Err(AppIpcError::new(
                "invalid_assignment",
                "Assignment changed or predates this connection",
            ));
        }
        let binding = issue["human_task_binding"].clone();
        Ok((issue, binding))
    }
}
