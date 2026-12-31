// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl SpaceMcpRequestContext {
    // The transport is shared by concurrent tasks. Resolve against this task's
    // shell directory without ever changing the executor process directory.
    pub(super) fn resolve_file_path(&self, name: &str, arguments: &mut Value) {
        let field = match name {
            "read_space_file" | "read_item_attachment" | "download_delivery_asset" => "output_path",
            "upload_item_attachment" | "upload_delivery_asset" => "file_path",
            _ => return,
        };
        let (Some(directory), Some(Value::String(path))) =
            (&self.working_directory, arguments.get_mut(field))
        else {
            return;
        };
        if !path.trim().is_empty() && Path::new(path).is_relative() {
            *path = directory.join(&*path).to_string_lossy().into_owned();
        }
    }
}

pub(crate) fn is_independent_issue_origin(origin: &Value) -> bool {
    origin["type"] == "issue_dispatch" && origin["projectStore"] == "independent"
}

pub(super) fn space_context_grant(
    request: &ExecutionRequest,
) -> Result<Option<SpaceContextGrant>, String> {
    let origin = request.extra.get("origin").and_then(Value::as_object);
    let origin_value = |camel: &str, snake: &str| {
        origin.and_then(|value| value.get(camel).or_else(|| value.get(snake)))
    };
    let role_value = origin_value("dispatchRole", "dispatch_role");
    let has_role = role_value.is_some_and(|value| !value.is_null());
    let role = role_value
        .and_then(Value::as_str)
        .and_then(space_context_role);
    let dispatch_id = origin_value("dispatchId", "dispatch_id").and_then(id_value);
    // Stand-in identity is checked against the owned conversation before execution.
    // Assignment and dispatch IDs correlate work without defining its authority.
    let human_assignment = origin_value("humanAssignmentId", "human_assignment_id")
        .and_then(id_value)
        .is_some();
    // Match the canonical identity fields validated by the conversation handler.
    let stand_in_issue = origin
        .and_then(|value| value.get("initiatedBy"))
        .and_then(Value::as_str)
        == Some("stand_in")
        && origin
            .and_then(|value| value.get("standInId"))
            .and_then(id_value)
            .is_some()
        && origin
            .and_then(|value| value.get("userId"))
            .and_then(Value::as_i64)
            .is_some()
        && origin.is_some_and(|value| {
            value.get("type").and_then(Value::as_str) == Some("issue_dispatch")
        });
    let stand_in_conversation = stand_in_issue
        && origin.and_then(|value| value.get("publicConversation")) == Some(&Value::Bool(true));
    let dispatched = has_role
        || (!human_assignment
            && !stand_in_conversation
            && (dispatch_id.is_some()
                || origin.is_some_and(|value| {
                    value.get("type").and_then(Value::as_str) == Some("issue_dispatch")
                })));
    if dispatched && role.is_none() {
        return Err("Issue dispatch requires a valid manager or executor role".to_owned());
    }
    let space_id = request
        .extra
        .get("cloudProjectId")
        .or_else(|| request.extra.get("cloud_project_id"))
        .and_then(id_value)
        .or_else(|| origin_value("cloudProjectId", "cloud_project_id").and_then(id_value));
    let item_id = origin_value("loopItemId", "loop_item_id").and_then(id_value);
    if request
        .extra
        .get("origin")
        .is_some_and(is_independent_issue_origin)
    {
        // RuntimeWork revalidates the owned conversation and its current assignment or
        // comment scope. Independent Issue execution never carries a project capability.
        let assignment = origin_value("assignmentId", "assignment_id");
        let bound_assignment = stand_in_conversation
            && assignment.and_then(id_value)
                == origin_value("humanAssignmentId", "human_assignment_id").and_then(id_value);
        let bound_comment = stand_in_issue
            && origin.and_then(|value| value.get("publicConversation"))
                == Some(&Value::Bool(false))
            && origin.is_some_and(|value| {
                matches!(
                    value.get("trigger").and_then(Value::as_str),
                    Some("comment" | "mention")
                ) && value.get("triggerCommentId").and_then(id_value).is_some()
                    && matches!(
                        value.get("feedbackScope").and_then(Value::as_str),
                        Some("independent_all" | "independent_mention" | "independent_following")
                    )
            })
            && assignment.is_none_or(Value::is_null);
        if !(bound_assignment || bound_comment)
            || dispatched
            || dispatch_id.is_some()
            || space_id.is_some()
            || item_id.is_none()
            || !human_assignment
        {
            return Err(
                "Independent Issue dispatch requires its own bound assignment or comment"
                    .to_owned(),
            );
        }
        return Ok(None);
    }
    if (dispatched || stand_in_conversation) && (space_id.is_none() || item_id.is_none()) {
        return Err("Issue dispatch requires a bound project space and board item".to_owned());
    }
    let Some(space_id) = space_id else {
        return Ok(None);
    };
    let device_id = request
        .extra
        .get("executionDeviceId")
        .or_else(|| request.extra.get("execution_device_id"))
        .and_then(id_value)
        .or_else(|| {
            request
                .device_id
                .clone()
                .filter(|value| !value.trim().is_empty())
        });
    Ok(Some(SpaceContextGrant {
        version: 1,
        manager_turn_id: role
            .filter(|role| *role == SpaceContextRole::Manager)
            .and_then(|_| {
                // Connection deliveries have a separate operation ID for deduplication.
                let turn = request
                    .extra
                    .get("manager_event_turn")
                    .and_then(Value::as_str)
                    .unwrap_or(&request.subtask_id);
                (!turn.is_empty()).then(|| turn.to_owned())
            }),
        task_id: request.task_id.clone(),
        space_id: Some(space_id),
        item_id,
        device_id,
        dispatch_id,
        manager_agent_id: origin_value("managerAgentId", "manager_agent_id").and_then(id_value),
        automation_run_id: None,
        role,
        categories: role
            .map(role_categories)
            .unwrap_or_default()
            .iter()
            .copied()
            .collect(),
        expires_at_unix: Local::now().timestamp() + SPACE_CONTEXT_GRANT_TTL_SECONDS,
    }))
}

fn space_context_role(value: &str) -> Option<SpaceContextRole> {
    match value.trim() {
        "manager" | "leader" | "manager_review" => Some(SpaceContextRole::Manager),
        "executor" | "member" | "worker" => Some(SpaceContextRole::Executor),
        _ => None,
    }
}

pub(super) fn role_categories(role: SpaceContextRole) -> &'static [BoardToolCategory] {
    match role {
        SpaceContextRole::Manager => &[BoardToolCategory::Management, BoardToolCategory::Execution],
        SpaceContextRole::Executor => &[BoardToolCategory::Execution],
    }
}

pub(super) fn id_value(value: &Value) -> Option<String> {
    match value {
        Value::String(value) => Some(value.trim().to_owned()).filter(|value| !value.is_empty()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn independent_issue_dispatch_requires_its_assignment_and_grants_no_project_scope() {
        let origin = json!({
            "type":"issue_dispatch", "projectStore":"independent", "initiatedBy":"stand_in",
            "publicConversation":true, "standInId":"review", "userId":7,
            "loopItemId":"issue-1", "assignmentId":"assignment-1", "humanAssignmentId":"assignment-1",
        });
        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".into(), origin.clone());
        assert!(space_context_grant(&request).unwrap().is_none());
        assert!(crate::workbench_control::restricted_origin(Some(&origin)));
        for (field, value) in [
            ("initiatedBy", json!("user")),
            ("assignmentId", json!("other-assignment")),
            ("cloudProjectId", json!("another-project")),
            ("dispatchRole", json!("executor")),
            ("dispatchId", json!("project-dispatch")),
        ] {
            request.extra.insert("origin".into(), origin.clone());
            request.extra.get_mut("origin").unwrap()[field] = value;
            assert!(space_context_grant(&request).is_err(), "{field}");
        }
    }

    #[test]
    fn independent_issue_comment_dispatch_keeps_private_scope_without_assignment() {
        let origin = json!({
            "type":"issue_dispatch", "projectStore":"independent", "initiatedBy":"stand_in",
            "publicConversation":false, "standInId":"review", "userId":7,
            "loopItemId":"issue-1", "assignmentId":null, "humanAssignmentId":"feedback-id",
            "trigger":"comment", "triggerCommentId":"comment-1", "feedbackScope":"independent_all"
        });
        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".into(), origin.clone());
        assert!(space_context_grant(&request).unwrap().is_none());
        assert!(crate::workbench_control::restricted_origin(Some(&origin)));
        for (field, value) in [
            ("initiatedBy", json!("user")),
            ("standInId", Value::Null),
            ("userId", Value::Null),
            ("publicConversation", json!(true)),
            ("assignmentId", json!("feedback-id")),
            ("humanAssignmentId", Value::Null),
            ("trigger", json!("assignment")),
            ("triggerCommentId", Value::Null),
            ("feedbackScope", json!("project_all")),
            ("loopItemId", Value::Null),
            ("cloudProjectId", json!("another-project")),
            ("dispatchRole", json!("executor")),
            ("dispatchId", json!("project-dispatch")),
        ] {
            request.extra.insert("origin".into(), origin.clone());
            request.extra.get_mut("origin").unwrap()[field] = value;
            assert!(space_context_grant(&request).is_err(), "{field}");
        }
    }

    #[test]
    fn project_automation_null_dispatch_fields_do_not_declare_an_agent_role() {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({
                "type":"project_automation", "cloudProjectId":"space-1", "loopItemId":"issue-1",
                "dispatchId":null, "dispatchRole":null
            }),
        );
        let grant = space_context_grant(&request).unwrap().unwrap();
        assert_eq!(grant.space_id.as_deref(), Some("space-1"));
        assert_eq!(grant.item_id.as_deref(), Some("issue-1"));
        assert!(grant.role.is_none());
        assert!(grant.categories.is_empty());
    }

    #[test]
    fn human_assignments_keep_personal_authority_without_masking_agent_roles() {
        for role_key in ["dispatchRole", "dispatch_role"] {
            for human_key in ["humanAssignmentId", "human_assignment_id"] {
                let mut origin = json!({
                    "type":"issue_dispatch", "cloudProjectId":"space-1",
                    "loopItemId":"issue-1", "dispatchId":"dispatch-1",
                    human_key:"human-1"
                });
                for role in [
                    None,
                    Some(Value::Null),
                    Some(json!("executor")),
                    Some(json!("unknown")),
                ] {
                    origin.as_object_mut().unwrap().remove(role_key);
                    if let Some(role) = role {
                        origin[role_key] = role;
                    }
                    let mut request = ExecutionRequest::default();
                    request.extra.insert("origin".into(), origin.clone());
                    let grant = space_context_grant(&request);
                    if origin[role_key] == "unknown" {
                        assert!(grant.is_err());
                    } else {
                        let grant = grant.unwrap().unwrap();
                        assert_eq!(grant.space_id.as_deref(), Some("space-1"));
                        assert_eq!(grant.item_id.as_deref(), Some("issue-1"));
                        assert_eq!(
                            grant.role,
                            if origin[role_key] == "executor" {
                                Some(SpaceContextRole::Executor)
                            } else {
                                None
                            }
                        );
                        assert_eq!(grant.categories.is_empty(), grant.role.is_none());
                    }
                }
            }
        }
    }

    #[test]
    fn stand_in_conversations_keep_personal_scope_without_assignment() {
        let origin = json!({
            "type":"issue_dispatch", "initiatedBy":"stand_in", "publicConversation":true,
            "standInId":"review", "userId":7, "cloudProjectId":"space-1",
            "loopItemId":"issue-1", "dispatchId":"historical-dispatch"
        });
        for role in [
            Value::Null,
            json!("executor"),
            json!("manager"),
            json!("unknown"),
        ] {
            let mut request = ExecutionRequest::default();
            request.extra.insert("origin".into(), origin.clone());
            request.extra.get_mut("origin").unwrap()["dispatchRole"] = role.clone();
            let grant = space_context_grant(&request);
            if role == "unknown" {
                assert!(grant.is_err());
            } else {
                let grant = grant.unwrap().unwrap();
                assert_eq!(grant.space_id.as_deref(), Some("space-1"));
                assert_eq!(grant.item_id.as_deref(), Some("issue-1"));
                assert_eq!(grant.dispatch_id.as_deref(), Some("historical-dispatch"));
                assert_eq!(grant.role, role.as_str().and_then(space_context_role));
                assert_eq!(grant.categories.is_empty(), role.is_null());
                assert!(space_mcp_client_config(&request).is_ok());
            }
        }
        for field in [
            "publicConversation",
            "standInId",
            "userId",
            "cloudProjectId",
            "loopItemId",
        ] {
            let mut request = ExecutionRequest::default();
            let mut missing = origin.clone();
            missing.as_object_mut().unwrap().remove(field);
            request.extra.insert("origin".into(), missing);
            assert!(space_context_grant(&request).is_err(), "{field}");
        }
    }

    #[test]
    fn invalid_dispatch_context_never_becomes_a_personal_context() {
        for role in [
            json!("executor"),
            json!("manager"),
            json!("unknown"),
            Value::Null,
        ] {
            for (space, item) in [
                (None, None),
                (Some("space-1"), None),
                (None, Some("issue-1")),
            ] {
                let mut request = ExecutionRequest::default();
                request.extra.insert(
                    "origin".into(),
                    json!({
                        "type": "issue_dispatch", "dispatchRole": role,
                        "cloudProjectId": space, "loopItemId": item,
                    }),
                );
                assert!(
                    space_context_grant(&request).is_err(),
                    "{}",
                    request.extra["origin"]
                );
                assert!(space_mcp_client_config(&request).is_err());
            }
        }
        for origin in [
            json!({"type":"issue_dispatch", "cloudProjectId":"space-1", "loopItemId":"issue-1"}),
            json!({"dispatch_role":"unknown", "cloudProjectId":"space-1", "loopItemId":"issue-1"}),
            json!({"dispatch_id":"dispatch-1", "cloudProjectId":"space-1", "loopItemId":"issue-1"}),
        ] {
            let mut request = ExecutionRequest::default();
            request.extra.insert("origin".into(), origin);
            assert!(space_context_grant(&request).is_err());
        }
    }

    #[test]
    fn stand_in_identity_aliases_cannot_bypass_conversation_authorization() {
        for (canonical, alias) in [
            ("initiatedBy", "initiated_by"),
            ("publicConversation", "public_conversation"),
            ("standInId", "stand_in_id"),
            ("userId", "user_id"),
        ] {
            let mut origin = json!({
                "type":"issue_dispatch", "initiatedBy":"stand_in", "publicConversation":true,
                "standInId":"review", "userId":7, "cloudProjectId":"space-1", "loopItemId":"issue-1"
            });
            let value = origin.as_object_mut().unwrap().remove(canonical).unwrap();
            origin[alias] = value;
            let mut request = ExecutionRequest::default();
            request.extra.insert("origin".into(), origin);
            assert!(space_context_grant(&request).is_err(), "{alias}");
            assert!(space_mcp_client_config(&request).is_err(), "{alias}");
        }
    }
}
