// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::{
    NormalizedAddress, RuntimeWorkState,
    http_compat::{
        FastApiError,
        validation::{Issue, Rule, optional, validate},
    },
    runtime_work::list_runtime_work,
    workspace_prepare::require_active_project,
};
use brz_http_server::StatusCode;
use serde_json::{Value, json};

fn positive_id(value: &mut Value) -> Result<(), Issue> {
    if value.as_i64().is_some_and(|id| id >= 1) {
        Ok(())
    } else {
        Err(Issue::new(
            "greater_than_equal",
            "Input should be greater than or equal to 1",
        )
        .context(json!({"ge":1})))
    }
}

fn selector(body: &mut Value) -> Result<(Option<i64>, Option<&str>), FastApiError> {
    let id = if body.get("projectId").is_some() {
        "projectId"
    } else {
        "project_id"
    };
    let key = if body.get("runtimeProjectKey").is_some() {
        "runtimeProjectKey"
    } else {
        "runtime_project_key"
    };
    validate(
        body,
        &[
            optional(id, Rule::After(&Rule::Integer, positive_id)),
            optional(key, Rule::Text),
        ],
    )?;
    let project_id = body[id].as_i64();
    let project_key = body[key].as_str().filter(|s| !s.is_empty());
    if project_id.is_none() && project_key.is_none() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "projectId or runtimeProjectKey is required",
        ));
    }
    Ok((project_id, project_key))
}

pub(super) async fn active_addresses(
    state: &RuntimeWorkState,
    user_id: i32,
    request_id: Option<&str>,
    mut body: Value,
) -> Result<Vec<NormalizedAddress>, FastApiError> {
    let (id, key) = selector(&mut body)?;
    if let Some(id) = id {
        require_active_project(&state.devices.mysql, i64::from(user_id), id).await?;
    }
    let work = list_runtime_work(state, user_id, request_id, None, false).await?;
    Ok(work.active_project_addresses(id, key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work_projection::{
        RuntimeDeviceWorkspace, RuntimeProjectRef, RuntimeProjectWork, RuntimeWorkListResponse,
        local_task_summary,
    };

    #[test]
    fn selector_checks_both_aliases_and_rejects_empty_scope() {
        assert_eq!(
            selector(&mut json!({"project_id":"3","runtime_project_key":"a"})).unwrap(),
            (Some(3), Some("a"))
        );
        assert_eq!(
            selector(&mut json!({"runtimeProjectKey":""}))
                .unwrap_err()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let error = selector(&mut json!({"projectId":"0","runtimeProjectKey": false})).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = error.body_json();
        assert_eq!(body["errors"][0]["type"], "greater_than_equal");
        assert_eq!(
            body["errors"][1]["loc"],
            json!(["body", "runtimeProjectKey"])
        );
    }

    #[test]
    fn project_scope_excludes_archived_tasks_chats_and_unrelated_workspaces() {
        let workspace = |device: &str| {
            let tasks = [("a", "running"), ("b", "archived"), ("c", "completed")]
                .into_iter()
                .map(|(id, status)| {
                    let task =
                        json!({"taskId":id,"title":"task","runtime":"codex","status":status});
                    local_task_summary(task.as_object().unwrap(), "/task").unwrap()
                })
                .collect();
            RuntimeDeviceWorkspace::build(
                device,
                None,
                "/project",
                "workspace".into(),
                None,
                tasks,
                None,
                None,
                None,
            )
        };
        let work = RuntimeWorkListResponse {
            projects: ["dev1", "dev2"]
                .into_iter()
                .map(|device| RuntimeProjectWork {
                    project: RuntimeProjectRef::from_workspace(device, "/project", None, None),
                    device_workspaces: vec![workspace(device)],
                })
                .collect(),
            chats: vec![workspace("dev2")],
            total_tasks: 9,
        };
        let key = Some("dev2:/project");
        assert!(work.active_project_addresses(Some(7), key).is_empty());
        let addresses = work.active_project_addresses(None, key);
        let selected = addresses
            .iter()
            .map(|a| {
                (
                    a.device_id.as_str(),
                    a.workspace_path.as_deref(),
                    a.task_id.as_str(),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            selected,
            [
                ("dev2", Some("/project"), "a"),
                ("dev2", Some("/project"), "c")
            ]
        );
    }
}
