// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::json;

use super::{
    tests::{append_file, builder, write_file},
    *,
};

#[test]
fn non_ascii_tool_titles_do_not_panic_and_never_match_coordination() {
    for title in [
        "\"中文搜索\" on Web",
        "读取文件",
        "运行 invoke_subagent",
        "ab中cd",
        "abcdefg中h",
        "搜索：测试",
    ] {
        assert_eq!(coordination_tool_name(&json!({ "title": title })), None);
    }
}

#[test]
fn reused_session_historical_swarm_board_posts_do_not_reproject_stopped_workers() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "swarm-reused";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    let parent_transcript = brain
        .join(session_id)
        .join(".system_generated/logs/transcript.jsonl");
    append_file(
        &parent_transcript,
        &format!(
            "{}\n{}\n",
            json!({"step_index": 0, "type": "USER_INPUT", "content": "turn 1"}),
            json!({"step_index": 10, "type": "USER_INPUT", "content": "turn 2"})
        ),
    );
    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/old-worker.json"),
        &json!({
            "conversationId": "old-worker",
            "subagentDescriptor": {"typeName": "self", "role": "Swarm Worker (old)"},
            "state": "SUBAGENT_STATE_ALIVE",
            "spawnStepIndex": 2
        })
        .to_string(),
    );
    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/new-worker.json"),
        &json!({
            "conversationId": "new-worker",
            "subagentDescriptor": {"typeName": "self", "role": "Swarm Worker (fresh)"},
            "state": "SUBAGENT_STATE_ALIVE",
            "spawnStepIndex": 12
        })
        .to_string(),
    );
    let board_path = brain
        .join(session_id)
        .join(".system_generated/swarm/board.jsonl");
    append_file(
        &board_path,
        &format!(
            "{}\n{}\n",
            json!({"seq": 1, "agent": "coordinator", "kind": "brief", "text": "@old Old task"}),
            json!({"seq": 2, "agent": "old", "kind": "post", "text": "Old turn 1 result"})
        ),
    );
    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/swarm/members.json"),
        &json!({
            "members": {
                "coordinator": {"conversation_id": session_id, "role": "coordinator", "phase": "RUNNING"},
                "old": {"conversation_id": "old-worker", "role": "worker", "phase": "WAITING"},
                "fresh": {"conversation_id": "new-worker", "role": "worker", "phase": "RUNNING"}
            }
        })
        .to_string(),
    );

    let first = core.poll(false);
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].data["block"]["id"], "subagent-new-worker");
    assert_eq!(first[0].data["block"]["title"], "fresh");

    // A genuinely new board post in Turn 2 wakes and projects the prior-turn worker.
    append_file(
        &board_path,
        &format!(
            "{}\n",
            json!({"seq": 3, "agent": "old", "kind": "post", "text": "Turn 2 update"})
        ),
    );
    let second = core.poll(false);
    assert!(
        second
            .iter()
            .any(|event| event.event_type == "response.block.created"
                && event.data["block"]["id"] == "subagent-old-worker"),
        "expected Turn 2 board post to project old-worker, got {second:?}"
    );
    assert!(second
        .iter()
        .any(|event| event.event_type == "response.block.updated"
            && event.data["block_id"] == "subagent-old-worker"
            && event.data["updates"]["summary"] == "Turn 2 update"));
}

#[test]
fn send_message_reactivates_completed_regular_child_in_same_turn() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "same-turn-reactivate";
    let child_id = "child-reactivate";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/child-reactivate.json"),
        &json!({
            "conversationId": child_id,
            "subagentDescriptor": {"typeName": "self", "role": "Reusable Worker"},
            "state": "SUBAGENT_STATE_ALIVE",
            "spawnStepIndex": 1
        })
        .to_string(),
    );
    assert_eq!(core.poll(false).len(), 1);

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
                "content": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T02:44:00Z sender=system priority=HIGH content=Subagent child-reactivate has gone idle. This was the subagent's most recent response: first reply\n</SYSTEM_MESSAGE>"
            })
        ),
    );
    let completed = core.poll(false);
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].data["updates"]["status"], "done");

    // Parent wakes the same child again in the same turn via send_message.
    core.record_coordination_tool("send_message", &json!({"Recipient": child_id}));
    append_file(
        &brain
            .join(child_id)
            .join(".system_generated/logs/transcript.jsonl"),
        &format!(
            "{}\n",
            json!({
                "step_index": 3,
                "type": "PLANNER_RESPONSE",
                "tool_calls": [{"name": "run_command", "args": {"CommandLine": "\"echo round2\""}}],
                "content": "Working on round 2"
            })
        ),
    );
    let woken = core.poll(false);
    assert_eq!(woken.len(), 3);
    assert_eq!(woken[0].event_type, "response.block.updated");
    assert_eq!(woken[0].data["block_id"], "subagent-child-reactivate");
    assert_eq!(woken[0].data["updates"]["status"], "streaming");
    assert_eq!(woken[0].data["updates"]["agent_status"], "running");
    assert_eq!(woken[1].data["block"]["type"], "tool");
    assert_eq!(woken[2].data["block"]["content"], "Working on round 2");

    // Cancelling during round 2 settles both the open child tool and the subagent to interrupted.
    let settled = core.settle(TerminalOutcome::Cancelled);
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[0].data["updates"]["status"], "error");
    assert_eq!(settled[1].data["block_id"], "subagent-child-reactivate");
    assert_eq!(settled[1].data["updates"]["status"], "error");
    assert_eq!(settled[1].data["updates"]["agent_status"], "interrupted");
}

#[test]
fn nul_byte_tool_args_and_output_stay_within_json_event_budget() {
    let root = tempfile::tempdir().unwrap();
    let brain = root.path().join("brain");
    let session_id = "nul-budget";
    let child_id = "child-nul";
    let mut core = ObserverCore::new(brain.clone(), session_id.into(), builder());

    write_file(
        &brain
            .join(session_id)
            .join(".system_generated/subagents/child-nul.json"),
        &json!({
            "conversationId": child_id,
            "subagentDescriptor": {"typeName": "self", "role": "Nul Writer"},
            "state": "SUBAGENT_STATE_ALIVE"
        })
        .to_string(),
    );
    assert_eq!(core.poll(false).len(), 1);

    let nuls_8k = "\0".repeat(8 * 1024);
    let nuls_32k = "\0".repeat(32 * 1024);
    append_file(
        &brain
            .join(child_id)
            .join(".system_generated/logs/transcript.jsonl"),
        &format!(
            "{}\n{}\n",
            json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "tool_calls": [{
                    "name": "write_file",
                    "args": {
                        "a": serde_json::to_string(&nuls_8k).unwrap(),
                        "b": serde_json::to_string(&nuls_8k).unwrap(),
                        "c": serde_json::to_string(&nuls_8k).unwrap(),
                        "d": serde_json::to_string(&nuls_8k).unwrap()
                    }
                }]
            }),
            json!({
                "step_index": 2,
                "type": "GENERIC",
                "status": "DONE",
                "content": nuls_32k
            })
        ),
    );

    let events = core.poll(false);
    assert_eq!(events.len(), 2);
    for event in &events {
        let serialized_len = serde_json::to_string(event).unwrap().len();
        assert!(
            serialized_len < 96 * 1024,
            "JSON-escaped tool event exceeded 96 KiB budget: {serialized_len}"
        );
    }
}
