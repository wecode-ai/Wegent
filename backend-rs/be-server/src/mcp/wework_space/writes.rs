// SPDX-License-Identifier: Apache-2.0

//! Standalone board writes use the same service paths and post-commit effects as HTTP.
use super::*;
use crate::{
    cloud_projects::issue_creation::{Creator, create_board_item},
    http_compat::FastApiError,
};
use std::sync::Arc;
mod reorder;

fn target<'a>(context: &'a Context, args: &'a Value) -> ToolResult<&'a str> {
    let bound = context
        .board_scope
        .as_ref()
        .and_then(|s| s["item_id"].as_str())
        .filter(|s| !s.is_empty());
    let item = args["item_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or(bound)
        .ok_or("item_id is required")?;
    if context.executor && Some(item) != bound {
        return Err("This operation requires the delegated Issue");
    }
    Ok(item)
}

fn result(error: FastApiError) -> ToolResult<Value> {
    board_error(error, false)
}

fn board_error(error: FastApiError, update: bool) -> ToolResult<Value> {
    let mut body = match error.status() {
        StatusCode::CONFLICT | StatusCode::UNPROCESSABLE_ENTITY => error.body_json(),
        _ => Value::Null,
    };
    if error.status() == StatusCode::CONFLICT
        && matches!(
            body["detail"]["code"].as_str(),
            Some("automation_selection_required" | "automation_selection_stale")
        )
    {
        let mut detail = body["detail"].take();
        detail["retryable"] = json!(false);
        return Ok(json!({"error":detail}));
    }
    if update
        && let Some(hint) =
            wegent_protocol::issue_update::error_hint(error.status().as_u16(), &body)
    {
        return Err(hint);
    }
    match error.status() {
        StatusCode::NOT_FOUND | StatusCode::FORBIDDEN => Err("Target is unavailable"),
        StatusCode::CONFLICT => Err("Target changed; read it again before submitting"),
        StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST => {
            Err("Invalid board operation")
        }
        _ => Err("Board data unavailable"),
    }
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn execute(
    projects: &wegent_project_coordination::ProjectState,
    scan: &Arc<QueueScan>,
    automation: &AutomationGateway,
    issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    user: UserRow,
    context: &Context,
    name: &str,
    args: &Value,
) -> ToolResult<Value> {
    if name == batch::COMMENT_NAME {
        return Box::pin(batch::execute(
            scan,
            &projects.user_reader,
            &user,
            context,
            name,
            args.clone(),
        ))
        .await;
    }
    if context.executor && name != "add_board_item_comment" {
        return Ok(member_error(
            "scope_violation",
            "Executor cannot call management or discovery tools",
        ));
    }
    let project = context.project_id(args["space_id"].as_str().unwrap_or_default())?;
    if let Some(project) = context.project.as_deref()
        && matches!(name, "create_board_item" | "update_board_item")
    {
        crate::issue_assignment::hierarchy::require_scope(
            &mut &projects.mysql,
            project,
            args["item"]["parent_id"].as_str(),
        )
        .await
        .map_err(|_| "Target is unavailable")?;
    }
    match name {
        "create_board_item" => {
            wegent_protocol::issue_creation::check_creation_envelope(args)?;
            wegent_protocol::issue_creation::creation_assignee(
                args["item"].as_object().ok_or("item is required")?,
            )?;
            let ctx = brz_http_server::Context::current();
            let http = projects.attachment_http.with_context(&ctx);
            match Box::pin(create_board_item(
                automation,
                &projects.user_reader,
                issue_notices,
                &http,
                project,
                Creator::User(Arc::new(user)),
                args["item"].clone(),
            ))
            .await
            {
                Ok(item) => serde_json::to_value(item).map_err(unavailable),
                Err(e) => result(e),
            }
        }
        "reorder_board_items" => {
            Box::pin(reorder::execute(
                &projects.mysql,
                &scan.queue.auth,
                &projects.user_reader,
                &projects.attachment_http,
                &user,
                project,
                &args["reorder"],
            ))
            .await
        }
        "add_board_item_comment" => {
            let item = target(context, args)?;
            access(&projects.mysql, project, user.id).await?;
            let mut body = json!({"body":args["body"]});
            if !args["mentions"].is_null() {
                body["mentions"] = args["mentions"].clone();
            }
            Box::pin(crate::project_activity_comments::board_comment(
                &projects.mysql,
                projects.redis.as_ref(),
                scan.queue.socketio_redis.as_ref(),
                &scan.queue.auth,
                &projects.attachment_http,
                &user,
                project,
                item,
                body,
            ))
            .await
            .or_else(result)
        }
        "assign_board_item" | "update_board_item" => {
            let item = target(context, args)?;
            let current = Box::pin(reads::get_item(
                projects, scan, &user, context, project, item,
            ))
            .await?;
            let assignment = name == "assign_board_item";
            let body = if assignment {
                json!({"version":current["version"],"assignee_type":args["assignee_type"],"assignee_id":args["assignee_id"],"notify_assignee":args.get("notify_assignee").unwrap_or(&Value::Bool(true))})
            } else {
                if !args["item"].is_object() {
                    return Err("item is required");
                }
                args["item"].clone()
            };
            Box::pin(crate::issue_assignment::write_board_item(
                scan,
                automation,
                &projects.user_reader,
                user,
                project,
                item,
                assignment,
                context.device_manager_execution_id.map(|execution| {
                    crate::issue_assignment::Manager {
                        execution,
                        task: context.task_id,
                        batch: context.subtask_id,
                    }
                }),
                body,
            ))
            .await
            .or_else(|error| board_error(error, !assignment))
        }
        _ => Err("Unknown board operation"),
    }
}

#[test]
fn delegated_comments_cannot_target_another_issue() {
    let context = Context {
        executor: true,
        board_scope: Some(json!({"item_id":"bound"})),
        ..Context::default()
    };
    assert_eq!(target(&context, &json!({})), Ok("bound"));
    assert!(target(&context, &json!({"item_id":"parent"})).is_err());
    assert!(target(&Context::default(), &json!({})).is_err());
}

#[test]
fn creation_conflicts_preserve_automation_choices() {
    let detail =
        json!({"code":"automation_selection_required","candidates":[{"id":"a"},{"id":"b"}]});
    let outcome = result(FastApiError::json_body(
        StatusCode::CONFLICT,
        json!({"detail":detail}),
    ))
    .unwrap();
    assert_eq!(outcome["error"]["candidates"], detail["candidates"]);
    assert_eq!(outcome["error"]["retryable"], false);
    assert!(result(FastApiError::detail(StatusCode::CONFLICT, "stale")).is_err());
}
