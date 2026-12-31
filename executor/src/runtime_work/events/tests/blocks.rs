// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn maps_codex_process_text_deltas_to_one_block_stream() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "msg-commentary",
                "type": "agentMessage",
                "phase": "commentary",
                "text": ""
            }
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "itemId": "msg-commentary",
            "delta": "I will "
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "itemId": "msg-commentary",
            "delta": "inspect."
        }
    }));

    let created = event_rx
        .try_recv()
        .expect("created event should be emitted");
    let updated = event_rx
        .try_recv()
        .expect("updated event should be emitted");
    let block_id = created["payload"]["data"]["block"]["id"]
        .as_str()
        .expect("block id should be present");

    assert_eq!(created["event"], "response.block.created");
    assert_eq!(created["payload"]["data"]["block"]["content"], "I will ");
    assert_eq!(updated["event"], "response.block.updated");
    assert_eq!(updated["payload"]["data"]["block_id"], block_id);
    assert_eq!(
        updated["payload"]["data"]["updates"]["content_delta"],
        "inspect."
    );
    assert_eq!(updated["payload"]["data"]["updates"]["content_offset"], 7);

    for delta in ["a", "中文🙂", "next"] {
        send(json!({
            "method": "item/agentMessage/delta",
            "params": { "itemId": "msg-commentary", "delta": delta }
        }));
    }
    let buffered = event_rx.try_recv().unwrap();
    assert_eq!(
        buffered["payload"]["data"]["updates"]["content_delta"],
        "a中文🙂"
    );
    let next = event_rx.try_recv().unwrap();
    assert_eq!(next["payload"]["data"]["updates"]["content_offset"], 19);
}

#[test]
fn keeps_codex_process_text_stream_open_across_tool_start() {
    let (mut send, mut event_rx) = notification_stream(8, notification_request());

    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "msg-commentary",
                "type": "agentMessage",
                "phase": "commentary",
                "text": ""
            }
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "itemId": "msg-commentary",
            "delta": "I found "
        }
    }));
    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "call-1",
                "type": "commandExecution",
                "command": "pwd",
                "status": "inProgress"
            }
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "itemId": "msg-commentary",
            "delta": "the issue."
        }
    }));

    let created = event_rx
        .try_recv()
        .expect("process text created event should be emitted");
    let tool_created = event_rx
        .try_recv()
        .expect("tool created event should be emitted");
    let updated = event_rx
        .try_recv()
        .expect("process text updated event should be emitted");
    let block_id = created["payload"]["data"]["block"]["id"]
        .as_str()
        .expect("block id should be present");

    assert_eq!(created["event"], "response.block.created");
    assert_eq!(created["payload"]["data"]["block"]["type"], "text");
    assert_eq!(tool_created["event"], "response.block.created");
    assert_eq!(tool_created["payload"]["data"]["block"]["type"], "tool");
    assert_eq!(updated["event"], "response.block.updated");
    assert_eq!(updated["payload"]["data"]["block_id"], block_id);
    assert_eq!(
        updated["payload"]["data"]["updates"]["content_delta"],
        "the issue."
    );
}

#[test]
fn emits_codex_completed_plan_items_as_plan_blocks() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "turn-1-plan",
                "type": "plan",
                "text": "# Plan\n\n- Inspect the repo."
            }
        }
    }));

    let event = event_rx.try_recv().expect("event should be emitted");
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(event["payload"]["data"]["block"]["id"], "plan-turn-1-plan");
    assert_eq!(event["payload"]["data"]["block"]["type"], "plan");
    assert_eq!(event["payload"]["data"]["block"]["status"], "done");
    assert_eq!(
        event["payload"]["data"]["block"]["content"],
        "# Plan\n\n- Inspect the repo."
    );
}

#[test]
fn emits_codex_plan_deltas_as_streaming_plan_blocks() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/plan/delta",
        "params": {
            "itemId": "turn-1-plan",
            "delta": "# Plan\n"
        }
    }));
    send(json!({
        "method": "item/plan/delta",
        "params": {
            "itemId": "turn-1-plan",
            "delta": "\n- Inspect the repo."
        }
    }));
    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "turn-1-plan",
                "type": "plan",
                "text": "# Plan\n\n- Inspect the repo."
            }
        }
    }));

    let created = event_rx
        .try_recv()
        .expect("created event should be emitted");
    assert_eq!(created["event"], "response.block.created");
    assert_eq!(
        created["payload"]["data"]["block"]["id"],
        "plan-turn-1-plan"
    );
    assert_eq!(created["payload"]["data"]["block"]["type"], "plan");
    assert_eq!(created["payload"]["data"]["block"]["status"], "streaming");
    assert_eq!(created["payload"]["data"]["block"]["content"], "# Plan\n");

    let updated = event_rx
        .try_recv()
        .expect("updated event should be emitted");
    assert_eq!(updated["event"], "response.block.updated");
    assert_eq!(updated["payload"]["data"]["block_id"], "plan-turn-1-plan");
    assert_eq!(
        updated["payload"]["data"]["updates"]["content_delta"],
        "\n- Inspect the repo."
    );
    assert_eq!(updated["payload"]["data"]["updates"]["status"], "streaming");

    let completed = event_rx
        .try_recv()
        .expect("completed event should be emitted");
    assert_eq!(completed["event"], "response.block.updated");
    assert_eq!(completed["payload"]["data"]["block_id"], "plan-turn-1-plan");
    assert!(completed["payload"]["data"]["updates"]["content"].is_null());
    assert!(completed["payload"]["data"]["updates"]["content_delta"].is_null());
    assert_eq!(completed["payload"]["data"]["updates"]["status"], "done");
}

#[test]
fn maps_codex_request_user_input_to_interactive_tool_block() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/tool/requestUserInput",
        "params": {
            "request_id": 42,
            "thread_id": "thread-1",
            "turn_id": "turn-1",
            "item_id": "item-1",
            "questions": [
                {
                    "id": "goal",
                    "question": "What should I prioritize?",
                    "options": [
                        {
                            "label": "Work goal",
                            "description": "Focus on one concrete task."
                        }
                    ]
                }
            ]
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("request user input event should be emitted");
    let block = &event["payload"]["data"]["block"];
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(block["id"], "request-user-input-42");
    assert_eq!(block["type"], "tool");
    assert_eq!(block["tool_name"], "request_user_input");
    assert_eq!(block["status"], "pending");
    assert_eq!(block["render_payload"]["kind"], "request_user_input");
    assert_eq!(block["render_payload"]["questions"][0]["id"], "goal");
    assert_eq!(block["render_payload"]["interactionScope"], "8");
}

#[test]
fn maps_codex_async_questions_to_interactive_tool_block() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "call-question",
                "type": "agentMessage",
                "phase": "final_answer",
                "delivery": "async",
                "text": "Which state jitters?\n- Following\n- Reading",
                "questions": [
                    {
                        "title": "Which state jitters?",
                        "options": ["Following", "Reading"]
                    }
                ]
            }
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("async question should emit an interactive block");
    let block = &event["payload"]["data"]["block"];
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(block["type"], "tool");
    assert_eq!(block["tool_name"], "request_user_input");
    assert_eq!(block["status"], "pending");
    assert_eq!(block["id"], "request-user-input-call-question");
    assert_eq!(block["render_payload"]["kind"], "request_user_input");
    assert_eq!(block["render_payload"]["delivery"], "async");
    assert_eq!(block["render_payload"]["itemId"], "call-question");
    assert!(
        block["render_payload"].get("interactionScope").is_none(),
        "Async call identity must match the unscoped transcript payload"
    );
    assert_eq!(
        block["render_payload"]["questions"][0]["question"],
        "Which state jitters?"
    );
    assert_eq!(
        block["render_payload"]["questions"][0]["options"][1]["label"],
        "Reading"
    );
    // The plain-text fallback that accompanies the structured question must not
    // also land in the transcript as the final answer.
    assert!(event_rx.try_recv().is_err());
}

#[test]
fn maps_mcp_form_elicitation_to_interactive_tool_block() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "id": 73,
        "method": "mcpServer/elicitation/request",
        "params": {
            "serverName": "wegent-sites",
            "mode": "form",
            "message": "请选择内网访问范围。",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "audience": {
                        "type": "string",
                        "title": "访问范围",
                        "enum": ["all", "owner"],
                        "enumNames": ["所有人", "仅自己"]
                    }
                },
                "required": ["audience"]
            }
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("MCP form elicitation event should be emitted");
    let block = &event["payload"]["data"]["block"];
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(block["id"], "request-user-input-73");
    assert_eq!(block["tool_name"], "request_user_input");
    assert_eq!(block["status"], "pending");
    assert_eq!(block["render_payload"]["kind"], "request_user_input");
    assert_eq!(block["render_payload"]["serverName"], "wegent-sites");
    assert_eq!(
        block["render_payload"]["questions"][0]["options"][1],
        json!({"label": "仅自己", "description": "owner"})
    );
}

#[test]
fn maps_mcp_url_elicitation_with_zero_request_id_to_interactive_tool_block() {
    let (mut send, mut event_rx) = notification_stream(4, ExecutionRequest::default());
    send(
        json!({"id": 0, "method": "mcpServer/elicitation/request", "params": {
            "mode": "url", "serverName": "codex_apps", "threadId": "thread-1",
            "turnId": "turn-1", "message": "Connect GitHub", "elicitationId": "auth-1",
            "url": "https://chatgpt.com/connect/github"
        }}),
    );
    let event = event_rx.try_recv().unwrap();
    let payload = &event["payload"]["data"]["block"]["render_payload"];
    assert_eq!(payload["requestId"], 0);
    assert_eq!(payload["interactionKind"], "mcp_url");
    assert_eq!(payload["elicitationId"], "auth-1");
    assert_eq!(payload["url"], "https://chatgpt.com/connect/github");
    assert_eq!(payload["questions"], json!([]));
}

#[test]
fn maps_codex_command_approval_to_interactive_tool_block() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "id": 43,
        "method": "item/commandExecution/requestApproval",
        "params": {
            "threadId": "thread-1",
            "turnId": "turn-1",
            "itemId": "item-1",
            "command": "git push",
            "cwd": "/workspace",
            "availableDecisions": ["accept", "decline"]
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("approval request event should be emitted");
    let block = &event["payload"]["data"]["block"];
    assert_eq!(block["id"], "request-user-input-43");
    assert_eq!(block["tool_name"], "request_user_input");
    assert_eq!(block["render_payload"]["interactionKind"], "approval");
    assert_eq!(block["render_payload"]["approvalKind"], "command");
    assert_eq!(block["render_payload"]["interactionScope"], "turn-1");
    assert_eq!(
        block["render_payload"]["questions"][0]["id"],
        "__codex_approval"
    );
    assert_eq!(
        block["render_payload"]["questions"][0]["options"][0]["label"],
        "allow_once"
    );
    assert_eq!(
        block["render_payload"]["questions"][0]["options"][1]["label"],
        "decline"
    );
    assert_eq!(
        block["render_payload"]["questions"][0]["options"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn maps_structured_codex_command_approval_decisions() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "id": 44,
        "method": "item/commandExecution/requestApproval",
        "params": {
            "threadId": "thread-1",
            "turnId": "turn-1",
            "itemId": "item-1",
            "command": "curl https://example.com",
            "availableDecisions": [
                "accept",
                {
                    "acceptWithExecpolicyAmendment": {
                        "execpolicy_amendment": ["curl"]
                    }
                },
                {
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": {
                            "host": "example.com",
                            "action": "allow"
                        }
                    }
                },
                "cancel"
            ]
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("approval request event should be emitted");
    let options = event["payload"]["data"]["block"]["render_payload"]["questions"][0]["options"]
        .as_array()
        .expect("approval options");
    assert_eq!(options[0]["label"], "allow_once");
    assert_eq!(options[1]["label"], "allow_execpolicy:1");
    assert_eq!(options[1]["description"], "curl");
    assert_eq!(options[2]["label"], "apply_network_policy:2");
    assert_eq!(options[2]["description"], "allow:example.com");
    assert_eq!(options[3]["label"], "cancel");
}

#[test]
fn mirrors_codex_default_approval_decision_heuristics() {
    assert_eq!(
        codex_approval_options(
            "command",
            &json!({
                "proposedExecpolicyAmendment": ["git", "push"]
            }),
        ),
        json!([
            {"label": "allow_once", "description": ""},
            {"label": "allow_execpolicy", "description": "git push"},
            {"label": "cancel", "description": ""}
        ])
    );
    assert_eq!(
        codex_approval_options(
            "command",
            &json!({
                "networkApprovalContext": {"host": "example.com"},
                "proposedNetworkPolicyAmendments": [
                    {"host": "example.com", "action": "deny"},
                    {"host": "example.com", "action": "allow"}
                ]
            }),
        ),
        json!([
            {"label": "allow_once", "description": ""},
            {"label": "allow_session", "description": ""},
            {"label": "apply_network_policy:1", "description": "allow:example.com"},
            {"label": "cancel", "description": ""}
        ])
    );
    assert_eq!(
        codex_approval_options(
            "command",
            &json!({"additionalPermissions": {"network": {"enabled": true}}}),
        ),
        json!([
            {"label": "allow_once", "description": ""},
            {"label": "cancel", "description": ""}
        ])
    );
    assert_eq!(
        codex_approval_options("command", &json!({"availableDecisions": []})),
        json!([])
    );
    assert_eq!(
        codex_approval_options("file_change", &json!({})),
        json!([
            {"label": "allow_once", "description": ""},
            {"label": "allow_session", "description": ""},
            {"label": "cancel", "description": ""}
        ])
    );
    assert_eq!(
        codex_approval_options("permissions", &json!({})),
        json!([
            {"label": "allow_once", "description": ""},
            {"label": "allow_turn_strict_review", "description": ""},
            {"label": "allow_session", "description": ""},
            {"label": "decline", "description": ""}
        ])
    );
}

#[test]
fn completes_the_original_tool_across_interleaved_text_and_tool_events() {
    let (mut send, mut event_rx) = notification_stream(8, notification_request());

    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "command-item-1",
                "callId": "call-1",
                "type": "commandExecution",
                "command": "pwd",
                "status": "inProgress"
            }
        }
    }));
    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "message-1",
                "type": "agentMessage",
                "phase": "commentary",
                "text": ""
            }
        }
    }));
    send(json!({
        "method": "item/agentMessage/delta",
        "params": {
            "itemId": "message-1",
            "delta": "Checking another command."
        }
    }));
    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "command-item-2",
                "callId": "call-2",
                "type": "commandExecution",
                "command": "git status",
                "status": "inProgress"
            }
        }
    }));
    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "command-item-1",
                "callId": "call-1",
                "type": "commandExecution",
                "command": "pwd",
                "status": "completed",
                "aggregatedOutput": "/workspace\n",
                "exitCode": 0
            }
        }
    }));

    let first_tool = event_rx.try_recv().expect("first tool start");
    let process_text = event_rx.try_recv().expect("interleaved text");
    let second_tool = event_rx.try_recv().expect("second tool start");
    let first_tool_done = event_rx.try_recv().expect("first tool completion");

    assert_eq!(first_tool["event"], "response.block.created");
    assert_eq!(first_tool["payload"]["data"]["block"]["id"], "call-1");
    assert_eq!(process_text["event"], "response.block.created");
    assert_eq!(process_text["payload"]["data"]["block"]["type"], "text");
    assert_eq!(second_tool["event"], "response.block.created");
    assert_eq!(second_tool["payload"]["data"]["block"]["id"], "call-2");
    assert_eq!(first_tool_done["event"], "response.block.updated");
    assert_eq!(first_tool_done["payload"]["data"]["block_id"], "call-1");
    assert_eq!(
        first_tool_done["payload"]["data"]["updates"]["status"],
        "done"
    );
    assert_eq!(
        first_tool_done["payload"]["data"]["block"]["id"],
        first_tool_done["payload"]["data"]["block_id"]
    );
    assert_eq!(
        first_tool_done["payload"]["data"]["block"]["status"],
        "done"
    );
    assert_eq!(
        first_tool_done["payload"]["data"]["block"]["tool_output"],
        "/workspace\n"
    );
    assert!(event_rx.try_recv().is_err());
}

#[test]
fn limits_codex_exec_output_delta_event_size() {
    let (mut send, mut event_rx) = notification_stream(4, notification_request());

    send(json!({
        "type": "event_msg",
        "payload": {
            "type": "exec_command_output_delta",
            "call_id": "call-1",
            "stream": "stdout",
            "chunk": "x".repeat(MAX_TOOL_OUTPUT_DELTA_BYTES + 8)
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("large output delta should still update the tool block");
    let delta = event["payload"]["data"]["updates"]["tool_output_delta"]
        .as_str()
        .expect("delta should be a string");
    assert_eq!(delta.len(), MAX_TOOL_OUTPUT_DELTA_BYTES);
    assert_eq!(
        event["payload"]["data"]["updates"]["tool_output_truncated"],
        true
    );
}

#[test]
fn maps_codex_file_change_to_realtime_file_changes_block() {
    let (mut send, mut event_rx) = notification_stream(
        4,
        ExecutionRequest {
            task_id: "task-1".to_owned(),
            subtask_id: "turn-1".to_owned(),
            project_workspace_path: Some("/workspace/repo".to_owned()),
            ..ExecutionRequest::default()
        },
    );

    send(json!({
        "method": "item/completed",
        "params": {
            "item": {
                "id": "file-change-1",
                "type": "fileChange",
                "status": "completed",
                "changes": [
                    {
                        "path": "/workspace/repo/helloworld.html",
                        "kind": { "type": "add" },
                        "diff": "@@ -0,0 +1 @@\n+<h1>Hello</h1>\n"
                    }
                ]
            }
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("file changes event should be emitted");
    let block = &event["payload"]["data"]["block"];
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(block["type"], "file_changes");
    assert_eq!(block["file_changes"]["file_count"], 1);
    assert_eq!(block["file_changes"]["files"][0]["path"], "helloworld.html");
    assert!(event_rx.try_recv().is_err());
}

#[test]
fn maps_started_codex_file_change_to_pending_file_changes_block() {
    let (mut send, mut event_rx) = notification_stream(
        4,
        ExecutionRequest {
            task_id: "task-1".to_owned(),
            subtask_id: "turn-1".to_owned(),
            project_workspace_path: Some("/workspace/repo".to_owned()),
            ..ExecutionRequest::default()
        },
    );

    send(json!({
        "method": "item/started",
        "params": {
            "item": {
                "id": "file-change-1",
                "type": "fileChange",
                "status": "inProgress",
                "changes": [
                    {
                        "path": "/workspace/repo/helloworld.html",
                        "kind": { "type": "add" },
                        "diff": ""
                    }
                ]
            }
        }
    }));

    let event = event_rx
        .try_recv()
        .expect("started file changes event should be emitted");
    let block = &event["payload"]["data"]["block"];
    assert_eq!(event["event"], "response.block.created");
    assert_eq!(block["type"], "file_changes");
    assert_eq!(block["status"], "pending");
    assert_eq!(block["file_changes"]["additions"], 0);
    assert_eq!(block["file_changes"]["deletions"], 0);
}

#[test]
fn maps_codex_patch_updates_to_streaming_file_changes_block() {
    let (mut send, mut event_rx) = notification_stream(
        4,
        ExecutionRequest {
            task_id: "task-1".to_owned(),
            subtask_id: "turn-1".to_owned(),
            project_workspace_path: Some("/workspace/repo".to_owned()),
            ..ExecutionRequest::default()
        },
    );

    send(json!({
        "method": "item/fileChange/patchUpdated",
        "params": {
            "threadId": "thread-1",
            "turnId": "turn-1",
            "itemId": "call-1",
            "changes": [
                {
                    "path": "/workspace/repo/live.txt",
                    "kind": { "type": "add" },
                    "diff": "title\n- first\n- second\n"
                }
            ]
        }
    }));

    let updated = event_rx
        .try_recv()
        .expect("patch update should emit a block update");
    assert_eq!(updated["event"], "response.block.updated");
    assert_eq!(
        updated["payload"]["data"]["block_id"],
        "file-changes-call-1"
    );
    assert_eq!(
        updated["payload"]["data"]["updates"]["file_changes"]["additions"],
        3
    );
    assert_eq!(
        updated["payload"]["data"]["updates"]["file_changes"]["deletions"],
        0
    );
    assert_eq!(
        updated["payload"]["data"]["updates"]["file_changes"]["diff"],
        concat!(
            "diff --git a/live.txt b/live.txt\n",
            "--- /dev/null\n",
            "+++ b/live.txt\n",
            "@@ -0,0 +1,3 @@\n",
            "+title\n",
            "+- first\n",
            "+- second\n"
        )
    );

    let created = event_rx
        .try_recv()
        .expect("patch update should ensure a block exists");
    let block = &created["payload"]["data"]["block"];
    assert_eq!(created["event"], "response.block.created");
    assert_eq!(block["id"], "file-changes-call-1");
    assert_eq!(block["status"], "streaming");
}
