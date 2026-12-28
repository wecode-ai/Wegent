// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::sync::{LazyLock, OnceLock};
use wegent_protocol::issue_update;

pub(super) fn listing() -> &'static Value {
    static LIST: LazyLock<Value> = LazyLock::new(|| {
        let mut tools: Vec<Value> =
            serde_json::from_str(include_str!("standalone.json")).expect("board schemas");
        let shared: Value = serde_json::from_str(include_str!(
            "../../../../../shared/protocol/wework_space_tools_v2.json"
        ))
        .expect("board protocol");
        for mut tool in shared["tools"]
            .as_array()
            .expect("shared tools")
            .iter()
            .cloned()
        {
            let mut doc = format!(
                "Tool: {}\n\n{}\n\nArgs:\n",
                tool["name"].as_str().unwrap(),
                tool["description"].as_str().unwrap()
            );
            let schema = &tool["inputSchema"];
            for (key, property) in schema["properties"].as_object().unwrap() {
                let kind = property["type"].as_str().unwrap_or("string");
                let mode = if schema["required"]
                    .as_array()
                    .is_some_and(|v| v.iter().any(|x| x == key))
                {
                    "required"
                } else {
                    "optional"
                };
                doc.push_str(&format!("    {key} ({kind}, {mode})\n"));
            }
            doc.push_str("\nReturns:\n    JSON string with the following structure:");
            tool["description"] = json!(doc);
            tools.push(tool);
        }
        for tool in &mut tools {
            if tool["name"] == "update_board_item" {
                tool["inputSchema"]["properties"]["item"] = issue_update::item_schema(true);
                tool["description"] = json!(format!(
                    "{}\n\n{}",
                    tool["description"].as_str().unwrap(),
                    issue_update::GUIDE
                ));
            }
            let title = format!("{}Output", tool["name"].as_str().expect("tool name"));
            tool["outputSchema"] = json!({"properties":{"result":{"title":"Result","type":"string"}},"required":["result"],"title":title,"type":"object"});
        }
        json!({"tools":tools})
    });
    &LIST
}
pub(super) fn validate(name: &str, args: &Value) -> Result<(), String> {
    static VALIDATORS: LazyLock<Vec<OnceLock<jsonschema::Validator>>> = LazyLock::new(|| {
        listing()["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|_| OnceLock::new())
            .collect()
    });
    let (index, tool) = listing()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find(|(_, t)| t["name"] == name)
        .ok_or_else(|| format!("Unknown tool: {name}"))?;
    if name == "update_board_item" {
        issue_update::check_version(&args["item"])?;
    }
    let validator = VALIDATORS[index]
        .get_or_init(|| jsonschema::validator_for(&tool["inputSchema"]).expect("valid schema"));
    if !validator.is_valid(args) {
        return Err(format!("Invalid arguments for tool: {name}"));
    }
    Ok(())
}
pub(super) enum Group {
    Reads,
    Writes,
    Files,
    Spaces,
    Notify,
    Workflow,
}
pub(super) fn group(name: &str) -> Option<Group> {
    Some(match name {
        "list_spaces"
        | "search_board_items"
        | "aggregate_board_items"
        | "batch_get_board_items"
        | "batch_list_board_item_comments"
        | "batch_get_assignment_candidates"
        | "get_board_item"
        | "get_assignment_candidates"
        | "list_board_item_comments" => Group::Reads,
        "create_board_item"
        | "update_board_item"
        | "assign_board_item"
        | "reorder_board_items"
        | "add_board_item_comment"
        | "batch_add_board_item_comments" => Group::Writes,
        "list_space_files"
        | "read_space_file"
        | "list_item_attachments"
        | "upload_item_attachment"
        | "read_item_attachment"
        | "delete_item_attachment"
        | "create_delivery"
        | "upload_delivery_asset"
        | "list_deliveries"
        | "read_delivery"
        | "download_delivery_asset"
        | "finalize_delivery"
        | "discard_delivery_draft" => Group::Files,
        "create_space" | "update_space" | "update_space_member" | "remove_space_member" => {
            Group::Spaces
        }
        "send_notification" => Group::Notify,
        "get_current_context" | "submit_workflow_plan" | "update_issue_status" => Group::Workflow,
        _ => return None,
    })
}
pub(super) async fn execute(
    resources: &BoardResources,
    user: UserRow,
    c: &Context,
    name: &str,
    a: &Value,
) -> ToolResult<Value> {
    let group = group(name).ok_or("Unknown tool")?;
    if c.executor
        && !matches!(group, Group::Files)
        && !matches!(
            name,
            "get_current_context"
                | "batch_add_board_item_comments"
                | "batch_list_board_item_comments"
                | "batch_get_board_items"
                | "get_board_item"
                | "list_board_item_comments"
                | "add_board_item_comment"
        )
    {
        return Err("Dispatch role cannot perform this operation");
    }
    let project = &resources.project;
    let scan = &resources.scan;
    match group {
        Group::Reads => Box::pin(reads::execute(project, scan, &user, c, name, a)).await,
        Group::Writes => {
            Box::pin(writes::execute(
                project,
                scan,
                &resources.automation,
                &resources.issue_notices,
                user,
                c,
                name,
                a,
            ))
            .await
        }
        Group::Files => Box::pin(files::execute(project, scan, &user, c, name, a)).await,
        Group::Spaces => spaces::execute(project, &user, c, name, a).await,
        Group::Notify => {
            notify::send(
                &project.mysql,
                project.redis.as_ref(),
                &scan.queue.auth,
                &project.attachment_http,
                scan.queue.socketio_redis.as_ref(),
                &user,
                c,
                a,
            )
            .await
        }
        Group::Workflow => {
            workflow::execute(
                project,
                scan,
                &resources.task_store,
                &resources.frontend_url,
                &user,
                c,
                name,
                a,
            )
            .await
        }
    }
}
