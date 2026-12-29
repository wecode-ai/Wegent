// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{fs, io::Write, path::Path};

use serde_json::json;

use super::*;

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn append_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap();
    file.write_all(content.as_bytes()).unwrap();
}

fn builder() -> ResponsesEventBuilder {
    ResponsesEventBuilder::new("task-1", "turn-1", "gemini")
}

#[test]
fn normal_subagent_lifecycle_projects_creation_children_and_completion() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "parent-session";
    let child_id = "child-1";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    core.record_coordination_tool(
        "invoke_subagent",
        &json!({
            "TypeName": "self",
            "Role": "Sleep 1s Worker",
            "Prompt": "Run sleep 1 and report result"
        }),
    );

    let subagent_path = brain
        .join(session_id)
        .join(".system_generated/subagents")
        .join(format!("{child_id}.json"));
    write_file(
        &subagent_path,
        &json!({
            "conversationId": child_id,
            "subagentDescriptor": {"typeName": "self", "role": "Sleep 1s Worker"},
            "state": "SUBAGENT_STATE_ALIVE",
            "spawnStepIndex": 1
        })
        .to_string(),
    );

    let created = core.poll(false);
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].event_type, "response.block.created");
    let block = &created[0].data["block"];
    assert_eq!(block["id"], "subagent-child-1");
    assert_eq!(block["type"], "subagent");
    assert_eq!(block["title"], "Sleep 1s Worker");
    assert_eq!(block["agent_type"], "self");
    assert_eq!(block["description"], "Run sleep 1 and report result");
    assert_eq!(block["status"], "streaming");
    assert_eq!(block["agent_status"], "running");

    // Second poll with no file changes emits nothing (stat short-circuit).
    assert!(core.poll(false).is_empty());

    let child_transcript = brain
        .join(child_id)
        .join(".system_generated/logs/transcript.jsonl");
    append_file(
        &child_transcript,
        &format!(
            "{}\n{}\n{}\n{}\n",
            json!({
                "step_index": 0,
                "type": "SYSTEM_MESSAGE",
                "content": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T00:00:00Z sender=parent-session priority=HIGH content=Run sleep 1\n</SYSTEM_MESSAGE>"
            }),
            json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "thinking": "Need to run sleep command",
                "tool_calls": [{
                    "name": "run_command",
                    "args": {"CommandLine": "\"sleep 1 && echo ok\"", "WaitMsBeforeAsync": "5000"}
                }]
            }),
            json!({
                "step_index": 2,
                "type": "GENERIC",
                "status": "DONE",
                "exit_code": 0,
                "content": "Created At: 2026-12-29\nCompleted At: 2026-12-29\nok"
            }),
            json!({
                "step_index": 3,
                "type": "PLANNER_RESPONSE",
                "content": "Finished with ok"
            })
        ),
    );

    let child_events = core.poll(false);
    assert_eq!(child_events.len(), 4);
    assert_eq!(child_events[0].data["block"]["type"], "thinking");
    assert_eq!(
        child_events[0].data["block"]["parent_tool_use_id"],
        "subagent-child-1"
    );
    assert_eq!(child_events[1].data["block"]["type"], "tool");
    assert_eq!(child_events[1].data["block"]["tool_name"], "run_command");
    assert_eq!(
        child_events[1].data["block"]["tool_input"]["CommandLine"],
        "sleep 1 && echo ok"
    );
    assert_eq!(
        child_events[1].data["block"]["tool_input"]["WaitMsBeforeAsync"],
        5000
    );
    assert_eq!(child_events[2].event_type, "response.block.updated");
    assert_eq!(child_events[2].data["updates"]["tool_output"], "ok");
    assert_eq!(child_events[2].data["updates"]["status"], "done");
    assert_eq!(child_events[3].data["block"]["type"], "text");
    assert_eq!(child_events[3].data["block"]["content"], "Finished with ok");

    let parent_transcript = brain
        .join(session_id)
        .join(".system_generated/logs/transcript.jsonl");
    append_file(
        &parent_transcript,
        &format!(
            "{}\n",
            json!({
                "step_index": 2,
                "type": "SYSTEM_MESSAGE",
                "content": "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T00:00:02Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Subagent child-1 has gone idle. This was the subagent's most recent response: ok1\n</SYSTEM_MESSAGE>"
            })
        ),
    );

    let completed = core.poll(false);
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].event_type, "response.block.updated");
    assert_eq!(completed[0].data["block_id"], "subagent-child-1");
    assert_eq!(completed[0].data["updates"]["status"], "done");
    assert_eq!(completed[0].data["updates"]["agent_status"], "done");
    assert_eq!(completed[0].data["updates"]["output"], "ok1");
}

#[test]
fn swarm_multi_worker_tracks_briefs_board_posts_and_phase_transitions() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "swarm-coord";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    let board = brain
        .join(session_id)
        .join(".system_generated/swarm/board.jsonl");
    let members = brain
        .join(session_id)
        .join(".system_generated/swarm/members.json");

    append_file(
        &board,
        &format!(
            "{}\n{}\n",
            json!({"seq": 1, "agent": "coordinator", "text": "@alpha Inspect backend", "kind": "brief"}),
            json!({"seq": 2, "agent": "coordinator", "text": "@beta Inspect frontend", "kind": "brief"})
        ),
    );
    write_file(
        &members,
        &json!({
            "title": "Audit",
            "members": {
                "coordinator": {"conversation_id": session_id, "role": "coordinator", "phase": "RUNNING", "killed": false},
                "alpha": {"conversation_id": "worker-a", "role": "worker", "phase": "RUNNING", "killed": false, "model": "gemini-fast"},
                "beta": {"conversation_id": "worker-b", "role": "worker", "phase": "RUNNING", "killed": false}
            }
        })
        .to_string(),
    );
    // Swarm workers also write subagents/<id>.json; they must not duplicate or overwrite members.json.
    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/worker-a.json"),
        &json!({
            "conversationId": "worker-a",
            "subagentDescriptor": {"typeName": "worker", "role": "Swarm Worker (alpha)"},
            "state": "SUBAGENT_STATE_ALIVE"
        })
        .to_string(),
    );

    let initial = core.poll(false);
    assert_eq!(initial.len(), 2);
    assert_eq!(initial[0].data["block"]["id"], "subagent-worker-a");
    assert_eq!(initial[0].data["block"]["title"], "alpha");
    assert_eq!(initial[0].data["block"]["description"], "Inspect backend");
    assert_eq!(initial[0].data["block"]["status"], "streaming");
    assert_eq!(initial[1].data["block"]["id"], "subagent-worker-b");
    assert_eq!(initial[1].data["block"]["title"], "beta");
    assert_eq!(initial[1].data["block"]["description"], "Inspect frontend");

    // Alpha posts to board and moves to WAITING; beta stays RUNNING.
    append_file(
        &board,
        &format!(
            "{}\n",
            json!({"seq": 3, "agent": "alpha", "text": "@coordinator [done] backend clean"})
        ),
    );
    write_file(
        &members,
        &json!({
            "members": {
                "coordinator": {"conversation_id": session_id, "role": "coordinator", "phase": "RUNNING", "killed": false},
                "alpha": {"conversation_id": "worker-a", "role": "worker", "phase": "WAITING", "killed": false},
                "beta": {"conversation_id": "worker-b", "role": "worker", "phase": "RUNNING", "killed": false}
            }
        })
        .to_string(),
    );

    let updates = core.poll(false);
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0].data["block_id"], "subagent-worker-a");
    assert_eq!(updates[0].data["updates"]["status"], "done");
    assert_eq!(updates[0].data["updates"]["agent_status"], "done");
    assert_eq!(
        updates[0].data["updates"]["summary"],
        "@coordinator [done] backend clean"
    );

    // Beta is killed after finishing.
    append_file(
        &board,
        &format!(
            "{}\n",
            json!({"seq": 4, "agent": "beta", "text": "@coordinator [done] frontend clean"})
        ),
    );
    write_file(
        &members,
        &json!({
            "members": {
                "coordinator": {"conversation_id": session_id, "role": "coordinator", "phase": "RUNNING", "killed": false},
                "alpha": {"conversation_id": "worker-a", "role": "worker", "phase": "KILLED", "killed": true},
                "beta": {"conversation_id": "worker-b", "role": "worker", "phase": "KILLED", "killed": true}
            }
        })
        .to_string(),
    );

    let final_updates = core.poll(false);
    assert_eq!(final_updates.len(), 1);
    assert_eq!(final_updates[0].data["block_id"], "subagent-worker-b");
    assert_eq!(final_updates[0].data["updates"]["status"], "done");
    assert_eq!(
        final_updates[0].data["updates"]["summary"],
        "@coordinator [done] frontend clean"
    );
}

#[test]
fn tolerates_partial_lines_and_corrupt_json_without_losing_subsequent_events() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "resilient-session";
    let child_id = "child-r";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    // Missing directories emit nothing and do not error.
    assert!(core.poll(false).is_empty());

    // Corrupt subagent JSON is skipped and retried once repaired.
    let subagent_path = brain
        .join(session_id)
        .join(".system_generated/subagents/child-r.json");
    write_file(&subagent_path, "{truncated");
    assert!(core.poll(false).is_empty());

    write_file(
        &subagent_path,
        &json!({
            "conversationId": child_id,
            "subagentDescriptor": {"typeName": "research", "role": "Researcher"},
            "state": "SUBAGENT_STATE_ALIVE"
        })
        .to_string(),
    );
    assert_eq!(core.poll(false).len(), 1);

    // Write a corrupt line + half of a valid JSON line (no newline yet).
    let child_transcript = brain
        .join(child_id)
        .join(".system_generated/logs/transcript.jsonl");
    let valid_line = json!({
        "step_index": 1,
        "type": "PLANNER_RESPONSE",
        "content": "Recovered text"
    })
    .to_string();
    let split_at = valid_line.len() / 2;
    append_file(
        &child_transcript,
        &format!("{{not valid json\n{}", &valid_line[..split_at]),
    );
    assert!(core.poll(false).is_empty());

    // Complete the second half + newline.
    append_file(&child_transcript, &format!("{}\n", &valid_line[split_at..]));
    let recovered = core.poll(false);
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].data["block"]["type"], "text");
    assert_eq!(recovered[0].data["block"]["content"], "Recovered text");
}

#[test]
fn cancelling_turn_marks_streaming_subagents_interrupted_and_closes_open_child_tools() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "cancel-session";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/child-c.json"),
        &json!({
            "conversationId": "child-c",
            "subagentDescriptor": {"typeName": "self", "role": "Long Worker"},
            "state": "SUBAGENT_STATE_ALIVE"
        })
        .to_string(),
    );
    append_file(
        &brain
            .join("child-c")
            .join(".system_generated/logs/transcript.jsonl"),
        &format!(
            "{}\n",
            json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "tool_calls": [{"name": "run_command", "args": {"CommandLine": "\"sleep 60\""}}]
            })
        ),
    );

    let polled = core.poll(false);
    assert_eq!(polled.len(), 2);

    let settled = core.settle(TerminalOutcome::Cancelled);
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[0].event_type, "response.block.updated");
    assert_eq!(settled[0].data["updates"]["status"], "error");
    assert_eq!(settled[1].data["block_id"], "subagent-child-c");
    assert_eq!(settled[1].data["updates"]["status"], "error");
    assert_eq!(settled[1].data["updates"]["agent_status"], "interrupted");
}

#[test]
fn coordination_tool_detection_matches_antigravity_dispatch_tools() {
    for name in [
        "invoke_subagent",
        "swarm",
        "swarm_wait",
        "read_board",
        "post_message",
        "manage_subagents",
        "send_message",
    ] {
        assert_eq!(
            coordination_tool_name(&json!({"title": name})),
            Some(name),
            "{name}"
        );
    }
    assert_eq!(
        coordination_tool_name(&json!({"title": "Invoke Subagent: researcher"})),
        Some("invoke_subagent")
    );
    assert_eq!(coordination_tool_name(&json!({"title": "read_file"})), None);
}

#[test]
fn direct_send_message_and_multi_turn_step_filter_work_cleanly() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "multi-turn-session";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    let parent_transcript = brain
        .join(session_id)
        .join(".system_generated/logs/transcript.jsonl");
    // Turn 1 user input at step 0, turn 2 user input at step 10.
    append_file(
        &parent_transcript,
        &format!(
            "{}\n{}\n",
            json!({"step_index": 0, "type": "USER_INPUT", "content": "turn 1"}),
            json!({"step_index": 10, "type": "USER_INPUT", "content": "turn 2"})
        ),
    );
    // Old subagent from turn 1 (spawnStepIndex = 2 < 10) must be ignored.
    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/old-child.json"),
        &json!({
            "conversationId": "old-child",
            "subagentDescriptor": {"typeName": "self", "role": "Old Worker"},
            "state": "SUBAGENT_STATE_ALIVE",
            "spawnStepIndex": 2
        })
        .to_string(),
    );
    // New subagent from turn 2 (spawnStepIndex = 12 >= 10) must be projected.
    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/new-child.json"),
        &json!({
            "conversationId": "new-child",
            "subagentDescriptor": {"typeName": "self", "role": "New Worker"},
            "state": "SUBAGENT_STATE_ALIVE",
            "spawnStepIndex": 12
        })
        .to_string(),
    );

    let created = core.poll(false);
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].data["block"]["id"], "subagent-new-child");

    // Subagent replies via send_message (sender=new-child).
    append_file(
        &parent_transcript,
        &format!(
            "{}\n",
            json!({
                "step_index": 14,
                "type": "SYSTEM_MESSAGE",
                "content": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T02:43:59Z sender=new-child priority=MESSAGE_PRIORITY_HIGH content=Done from send_message\n</SYSTEM_MESSAGE>"
            })
        ),
    );
    let completed = core.poll(false);
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].data["block_id"], "subagent-new-child");
    assert_eq!(completed[0].data["updates"]["status"], "done");
    assert_eq!(
        completed[0].data["updates"]["output"],
        "Done from send_message"
    );
}

#[tokio::test]
async fn async_observer_suppresses_repeated_dispatch_calls_and_settles_on_cancel_after_stop_requested(
) {
    let (handler, root) =
        super::super::super::tests::isolated_runtime_work_handler("ag-subagent-cancel");
    let brain = root.join("brain");
    let session_id = "async-session";
    let (cancel_tx, _cancel_rx) = tokio::sync::oneshot::channel();
    let (_stop_tx, stop_rx) = tokio::sync::oneshot::channel();
    let execution_id = handler.start_local_task_execution("task-async".into(), cancel_tx, stop_rx);
    let request = crate::protocol::ExecutionRequest {
        task_id: "task-async".into(),
        subtask_id: "turn-async".into(),
        ..Default::default()
    };
    let sink = ShellRuntimeEventSink::new(
        handler.clone(),
        "acp",
        "task-async".into(),
        execution_id,
        request,
    );
    let builder = ResponsesEventBuilder::new("task-async", "turn-async", "gemini");
    let mut observer = SubagentObserver::new(Some(brain.clone()), session_id);

    // Ordinary tool calls before activation do not get suppressed.
    assert!(!observer.handle_acp_update(
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "read-1",
            "title": "read_file",
            "rawInput": {"Path": "/tmp/a"}
        }),
        &builder,
        &sink,
    ));
    assert!(observer.active.is_none());

    // First invoke_subagent activates observer and suppresses both call and update.
    assert!(observer.handle_acp_update(
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-1",
            "title": "invoke_subagent",
            "rawInput": {"TypeName": "self", "Role": "Worker A", "Prompt": "Do A"}
        }),
        &builder,
        &sink,
    ));
    assert!(observer.active.is_some());
    assert!(observer.handle_acp_update(
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call-1",
            "status": "completed"
        }),
        &builder,
        &sink,
    ));
    // Second coordination call after activation is still suppressed.
    assert!(observer.handle_acp_update(
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-2",
            "title": "read_board",
            "rawInput": {"since": 1}
        }),
        &builder,
        &sink,
    ));

    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/child-a.json"),
        &json!({
            "conversationId": "child-a",
            "subagentDescriptor": {"typeName": "self", "role": "Worker A"},
            "state": "SUBAGENT_STATE_ALIVE",
            "spawnStepIndex": 1
        })
        .to_string(),
    );
    observer.nudge();

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if sink
                .snapshot_blocks()
                .iter()
                .any(|b| b["id"] == "subagent-child-a")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("observer must project subagent-child-a");

    // Simulate user cancellation setting stop_requested before finish() runs.
    handler
        .active_local_executions
        .lock()
        .unwrap()
        .get_mut("task-async")
        .unwrap()
        .stop_requested = true;

    observer
        .finish(&ExecutionOutcome::Cancelled {
            message: "cancelled".into(),
        })
        .await;

    let blocks = sink.finish_transcript();
    let subagent = blocks
        .iter()
        .find(|b| b["id"] == "subagent-child-a")
        .expect("persisted subagent block");
    assert_eq!(subagent["title"], "Worker A");
    assert_eq!(subagent["description"], "Do A");
    assert_eq!(subagent["status"], "error");
    assert_eq!(subagent["agent_status"], "interrupted");
}

#[test]
fn bounds_large_child_tool_args_and_handles_chunk_boundary_lines() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "large-session";
    let child_id = "child-big";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/child-big.json"),
        &json!({
            "conversationId": child_id,
            "subagentDescriptor": {"typeName": "self", "role": "Big Writer"},
            "state": "SUBAGENT_STATE_ALIVE"
        })
        .to_string(),
    );
    assert_eq!(core.poll(false).len(), 1);

    // Write > 80 KiB so the second line spans the 64 KiB read chunk boundary,
    // plus a huge >300 KiB tool arg that must stay well under the 256 KiB event cap.
    let huge = "x".repeat(300_000);
    let child_transcript = brain
        .join(child_id)
        .join(".system_generated/logs/transcript.jsonl");
    append_file(
        &child_transcript,
        &format!(
            "{}\n{}\n",
            json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "tool_calls": [{
                    "name": "write_file",
                    "args": {"Content": serde_json::to_string(&huge).unwrap()}
                }]
            }),
            json!({
                "step_index": 2,
                "type": "PLANNER_RESPONSE",
                "content": "After huge line"
            })
        ),
    );

    let events = core.poll(false);
    assert_eq!(events.len(), 2);
    let serialized_len = serde_json::to_string(&events[0]).unwrap().len();
    assert!(
        serialized_len < 64 * 1024,
        "tool event must stay bounded under 64 KiB, got {serialized_len}"
    );
    assert_eq!(events[1].data["block"]["content"], "After huge line");
}
