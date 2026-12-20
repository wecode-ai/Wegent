// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use brz_mysql::{Json, MysqlService};
use brz_redis::Redis;
use serde_json::{Value, json};
use wegent_execution_completion::delivery::{Delivery, DeviceStream};
use wegent_execution_runtime::delivery::attempt_notification_key;

use super::{reset_callback_state, terminal_callback};
use crate::internal_callback::{
    completion::{self, Completion},
    emitter,
    event::{EventType, ExecutionEvent},
};
use crate::socketio_emit::SOCKETIO_CHANNEL;
use crate::state::AppState;

const TASK: i64 = 12;
const SUBTASK: i64 = 43;
const DEVICE: DeviceStream<'static> = DeviceStream {
    owner: 7,
    devices: [Some("test"), None, None],
    attempt: "second",
};

pub(super) async fn verify_guidance_replay(
    writer: &MysqlService,
    app: &AppState,
) -> anyhow::Result<()> {
    for delivery in [Delivery::Callback, Delivery::Device(DEVICE)] {
        verify_replay(writer, app, delivery).await?;
    }
    Ok(())
}

async fn verify_replay(
    writer: &MysqlService,
    app: &AppState,
    delivery: Delivery<'_>,
) -> anyhow::Result<()> {
    reset_callback_state(writer, "RUNNING").await?;
    if let Delivery::Device(stream) = delivery {
        writer
            .execute(
                "UPDATE tasks SET json = JSON_SET(json, '$.status.executionAttempts', JSON_OBJECT('43', ?)) WHERE id = 12",
                (stream.attempt,),
            )
            .await?;
        writer.execute(
            "UPDATE subtasks SET executor_name = 'device-test', executor_namespace = 'user-7' WHERE id = 43",
            (),
        ).await?;
    }
    let blocks = json!([
        {"id": "guidance-1", "type": "guidance", "status": "completed", "content": "First guidance"},
        {"id": "guidance-2", "type": "guidance", "status": "completed", "content": "Second guidance"},
    ]);
    let metadata = json!({
        "blocks": blocks,
        "silent_exit": true,
        "silent_exit_reason": "max_steps",
        "_chat_metrics": {"shell": "Chat"},
    });
    writer
        .execute(
            "UPDATE subtasks SET result = ? WHERE id = 43",
            (Json(&metadata),),
        )
        .await?;
    writer
        .execute(
            "CREATE TRIGGER reject_full_result BEFORE UPDATE ON subtasks FOR EACH ROW \
             IF JSON_CONTAINS_PATH(NEW.result, 'one', '$.standalone_chat_workspace_path') THEN \
             SIGNAL SQLSTATE '22001' SET MYSQL_ERRNO = 1406, MESSAGE_TEXT = 'reject full result'; END IF",
            (),
        )
        .await?;
    let label = delivery.label(SUBTASK);
    let marker = format!("$.metadata.labels.\"{label}\"");
    writer
        .execute(
            format!(
                "CREATE TRIGGER reject_delivery_ack BEFORE UPDATE ON tasks FOR EACH ROW \
                 IF JSON_CONTAINS_PATH(OLD.json, 'one', '{marker}') AND \
                 NOT JSON_CONTAINS_PATH(NEW.json, 'one', '{marker}') THEN \
                 SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'reject delivery ack'; END IF",
            ),
            (),
        )
        .await?;

    let redis = app.redis.as_ref().expect("Redis fixture");
    let attempt = match delivery {
        Delivery::Callback => None,
        Delivery::Device(stream) => Some(stream.attempt),
    };
    let keys = ["result", "status", "guidance:0", "guidance:1", "callback"]
        .map(|step| attempt_notification_key(TASK, SUBTASK, step, attempt));
    redis
        .del_many(keys.iter().map(String::as_str).collect::<Vec<_>>())
        .await?;
    let mut socketio = redis.subscribe(SOCKETIO_CHANNEL).await?;
    let ctx = Completion {
        app: Some(app),
        mysql: writer,
        redis,
        tables: crate::internal_callback::tables(app),
        executor_manager: &app.executor_manager,
    };
    let mut done = ExecutionEvent::new(EventType::Done, TASK, SUBTASK);
    done.result = Some(json!({
        "value": "committed reply",
        "standalone_chat_workspace_path": "/workspace/replayed",
    }));
    let mut source = done.to_value();
    source["result"] = Value::Null;
    if matches!(delivery, Delivery::Device(_)) {
        // Force a chunk boundary inside a multibyte character.
        source = json!({"data": {"response": {"raw": "界".repeat(100_000)}}});
    }
    let committed = completion::complete_with_delivery(
        &ctx,
        &done,
        "COMPLETED",
        None,
        None,
        delivery,
        Some(&source),
    )
    .await?
    .unwrap_or_else(|| panic!("first terminal transaction commits for {label}"));
    let stored = committed.result.as_ref().expect("reply-only result");
    assert_eq!(stored["value"], "committed reply");
    assert!(stored.get("standalone_chat_workspace_path").is_none());
    assert!(
        stored
            .get("blocks")
            .is_none_or(|blocks| blocks == &json!([]))
    );
    for field in ["silent_exit", "silent_exit_reason", "_chat_metrics"] {
        assert_eq!(stored[field], metadata[field]);
    }
    assert_eq!(
        committed.guidance.as_deref(),
        blocks.as_array().map(Vec::as_slice)
    );
    // The first publication attempt cannot reach Redis. The MySQL transaction
    // is committed, and neither guidance frame has been accepted.
    assert!(
        emitter::emit_terminal_frames_once(
            &super::super::NoRedis,
            &done,
            committed.user_id,
            stored,
            &committed.task,
            None,
            attempt,
            committed.guidance,
        )
        .await
        .is_err()
    );
    for key in &keys {
        assert!(redis.get::<_, String>(key).await?.is_none());
    }

    let Json(task): Json<Value> = writer
        .fetch_one("SELECT json FROM tasks WHERE id = 12", ())
        .await?;
    let snapshot_label = format!("{label}-snapshot");
    let snapshot = task["metadata"]["labels"][&snapshot_label]
        .as_str()
        .expect("terminal delivery snapshot");
    let chunks =
        async || -> anyhow::Result<i64> {
            Ok(writer.fetch_one(
            "SELECT COUNT(*) FROM kinds WHERE name = ? AND kind = 'TerminalDeliverySnapshot'",
            (snapshot,),
        ).await?)
        };
    assert_eq!(chunks().await?, if attempt.is_some() { 3 } else { 1 });
    // Recovery receives a replay without guidance or the committed reply.
    done.result = None;
    let replay = async || -> anyhow::Result<()> {
        if let Delivery::Callback = delivery {
            terminal_callback(app, "done", "uncommitted replay input")
                .await
                .map_err(|error| anyhow::anyhow!("callback returned {}", error.status()))?;
            return Ok(());
        }
        let replay = completion::complete_with_delivery(
            &ctx,
            &done,
            "COMPLETED",
            None,
            None,
            delivery,
            None,
        )
        .await?
        .expect("terminal delivery is pending");
        assert_eq!(replay.replay_source.as_ref(), Some(&source));
        let result = replay.result.as_ref().expect("committed result");
        emitter::emit_terminal_frames_once(
            redis,
            &done,
            replay.user_id,
            result,
            &replay.task,
            None,
            attempt,
            replay.guidance,
        )
        .await?;
        completion::acknowledge_delivery(&ctx.storage(), TASK, SUBTASK, delivery).await?;
        Ok(())
    };
    assert!(replay().await.is_err(), "first acknowledgement is rejected");
    assert!(
        chunks().await? > 0,
        "failed acknowledgement rolled back snapshot deletion"
    );

    writer
        .execute("DROP TRIGGER reject_delivery_ack", ())
        .await?;
    replay().await?;
    assert_eq!(chunks().await?, 0);
    let Json(task): Json<Value> = writer
        .fetch_one("SELECT json FROM tasks WHERE id = 12", ())
        .await?;
    assert!(task["metadata"]["labels"].get(&label).is_none());
    assert!(task["metadata"]["labels"].get(&snapshot_label).is_none());

    // Both replays finished. The sentinel flushes all queued frames so a
    // duplicate guidance or result frame before it fails the assertion.
    let sentinel = format!("test guidance replay complete: {label}");
    redis.publish(SOCKETIO_CHANNEL, sentinel.as_str()).await?;
    let observed = tokio::time::timeout(Duration::from_secs(2), async {
        let mut observed = Vec::<(String, Value)>::new();
        loop {
            let message = socketio.next_message().await?.expect("Socket.IO message");
            if &*message.payload == sentinel.as_bytes() {
                return Ok::<_, anyhow::Error>(observed);
            }
            let frame: Value = serde_json::from_slice(&message.payload)?;
            let name = frame["event"].as_str().unwrap_or_default();
            let payload = &frame["data"][0];
            if payload["subtask_id"] == SUBTASK
                && matches!(name, "chat:block_created" | "chat:done")
            {
                observed.push((name.to_owned(), payload.clone()));
            }
        }
    })
    .await??;
    assert_eq!(
        observed
            .iter()
            .map(|(event, _)| event.as_str())
            .collect::<Vec<_>>(),
        ["chat:block_created", "chat:block_created", "chat:done"],
    );
    assert_eq!(observed[0].1["block"], blocks[0]);
    assert_eq!(observed[1].1["block"], blocks[1]);
    assert_eq!(&observed[2].1["result"], stored);
    writer
        .execute("DROP TRIGGER reject_full_result", ())
        .await?;
    socketio.unsubscribe().await?;
    Ok(())
}
