// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use brz_redis::cmd;
use serde_json::json;
use tokio::sync::OnceCell;
use wegent_backend_test_support::mysql_rows::MysqlRows;
use wegent_execution_completion::pipeline_recovery;

use super::*;

async fn score(redis: &RedisService, key: &str, member: &str) -> Option<f64> {
    let mut command = cmd("ZSCORE");
    command.arg(key).arg(member);
    redis.command(command).await.unwrap()
}

async fn payload(redis: &RedisService, queue: &NativeQueue, member: &str) -> Option<String> {
    redis.hget(queue.events, member).await.unwrap()
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn claimed_chat_recovery_delivers_cancel_instead_of_discarding_the_terminal() {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await.unwrap();
    let mysql = MysqlRows::start_results(|sql| {
        use wegent_backend_test_support::mysql_rows::Value::I64;
        if sql.contains("SELECT is_active") {
            let row = vec![("is_active", I64(4))];
            return (row.clone(), vec![row]);
        }
        (
            vec![(
                "json",
                wegent_backend_test_support::mysql_rows::Value::Text("{}".into()),
            )],
            vec![],
        )
    })
    .await;
    let state = crate::app_test_support::app(mysql.mysql.clone());
    let (task_id, subtask_id) = (7151, 7152);
    let callback = format!("callback:channel:{subtask_id}");
    let mut subscriber = redis.subscribe(callback).await.unwrap();
    let mut pending =
        ExecutionEvent::new(super::super::event::EventType::Done, task_id, subtask_id).to_value();
    pending[EMBEDDED_CHAT] = json!(true);
    track(
        state.recovery_mode,
        &redis,
        task_id,
        subtask_id,
        Some(&pending),
    )
    .await
    .unwrap();

    recover_locked(state.dispatch_resources(), &redis, task_id, subtask_id)
        .await
        .unwrap();
    let message = tokio::time::timeout(Duration::from_secs(2), subscriber.next_message())
        .await
        .unwrap()
        .unwrap()
        .expect("cancel notification from recovery");
    let event: Value = serde_json::from_slice(&message.payload).unwrap();
    assert_eq!(event["type"], "cancelled");
    assert!(
        payload(&redis, &state.recovery_mode.native_queue(), "7151:7152")
            .await
            .is_none()
    );
    subscriber.unsubscribe().await.unwrap();
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn unified_recovery_reserves_mixed_work_and_keeps_failed_native_delivery() {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await.unwrap();
    let mysql = MysqlRows::start(|_| panic!("device dispatch recovery must not read MySQL")).await;
    let mut state = crate::app_test_support::app(mysql.mysql.clone());
    let state = Arc::get_mut(&mut state).unwrap();
    let mode = RecoveryMode::RustUnified;
    let old_mode = RecoveryMode::default();
    state.recovery_mode = mode;
    state.redis = Some(redis.clone());

    let queue = mode.native_queue();
    let historical = old_mode.native_queue();
    let (task_id, subtask_id) = (7141, 7142);
    let legacy = "7141:7142";
    let callback = "rust:7141:7142";
    let device = "rust:device-dispatch:7141:7142";
    let event = json!({"result": "recover me"});

    track(old_mode, &redis, task_id, subtask_id, Some(&event))
        .await
        .unwrap();
    let old_score = score(&redis, historical.key, legacy).await.unwrap();
    assert!(score(&redis, queue.key, legacy).await.is_none());
    assert_eq!(
        payload(&redis, &historical, legacy).await,
        Some(event.to_string())
    );

    track(mode, &redis, task_id, subtask_id, Some(&event))
        .await
        .unwrap();
    track_member(
        mode.native_queue(),
        &redis,
        &device_dispatch_member(task_id, subtask_id),
        Some(&event),
    )
    .await
    .unwrap();
    assert!(score(&redis, queue.key, callback).await.is_some());
    assert!(score(&redis, queue.key, device).await.is_some());
    assert_eq!(
        payload(&redis, &queue, callback).await,
        Some(event.to_string())
    );
    assert_eq!(
        payload(&redis, &queue, device).await,
        Some(event.to_string())
    );

    for member in [legacy, callback, device] {
        redis.zadd(queue.key, 100.0, member).await.unwrap();
    }
    let at = Duration::from_secs;
    let [legacy_job, callback_job, device_job] = pipeline_recovery::reserve_due(&redis, at(100), 4)
        .await
        .unwrap()
        .try_into()
        .unwrap();
    assert_eq!(legacy_job.member(), legacy);
    assert_eq!(callback_job.member(), callback);
    assert_eq!(device_job.member(), device);

    // A native payload failure occurs under the lease and leaves the reservation to retry.
    redis
        .hset(queue.events, device, "malformed JSON")
        .await
        .unwrap();
    let watchdog = OnceCell::new();
    assert!(
        legacy_pipeline::recover_reserved(state.dispatch_resources(), &watchdog, &device_job)
            .await
            .is_err()
    );
    assert!(watchdog.get().is_none());
    assert!(device_job.is_current(&redis).await.unwrap());
    assert_eq!(
        payload(&redis, &queue, device).await.as_deref(),
        Some("malformed JSON")
    );
    assert!(
        pipeline_recovery::reserve_due(&redis, at(104), 4)
            .await
            .unwrap()
            .is_empty()
    );

    retire(mode, &redis, task_id, subtask_id).await.unwrap();
    assert!(payload(&redis, &queue, callback).await.is_none());
    assert!(!callback_job.is_current(&redis).await.unwrap());
    assert!(legacy_job.is_current(&redis).await.unwrap());
    assert_eq!(score(&redis, historical.key, legacy).await, Some(old_score));
    assert_eq!(
        payload(&redis, &historical, legacy).await,
        Some(event.to_string())
    );

    let [_, retry] = pipeline_recovery::reserve_due(&redis, at(105), 4)
        .await
        .unwrap()
        .try_into()
        .unwrap();
    assert_eq!(retry.member(), device);
    legacy_pipeline::recover_reserved(state.dispatch_resources(), &watchdog, &device_job)
        .await
        .unwrap();
    assert!(retry.is_current(&redis).await.unwrap());
    assert!(watchdog.get().is_none());

    retire_member(
        mode.native_queue(),
        &redis,
        &device_dispatch_member(task_id, subtask_id),
    )
    .await
    .unwrap();
    retire(old_mode, &redis, task_id, subtask_id).await.unwrap();
    redis
        .eval::<_, _, _, i64>(
            "return redis.call('ZREM', KEYS[1], ARGV[1])",
            [queue.key],
            [legacy],
        )
        .await
        .unwrap();
}
