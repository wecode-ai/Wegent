// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn only_pending_questions_for_the_current_session_block_legacy_chat() {
    let payload = json!({
        "kind":"request_user_input", "interactionScope":"scope", "requestId":"request",
        "questions":[{"id":"q", "question":"What should I use?"}],
    });
    let mut state = json!({
        "other": {"status":"pending","deliveries":{"foreign":{"q":"m"}},"payload":payload},
        "settled": {"status":"completed","deliveries":{"current":{"q":"m"}},"payload":payload},
    });
    assert!(!pending_question(&state, "current"));
    assert!(pending_question(&state, "foreign"));
    state["other"]["payload"]["approvalKind"] = json!("native");
    assert!(!pending_question(&state, "foreign"));
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn mirrors_private_chat_without_changing_mode_or_rounding_task_ids() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let conversation = Conversation {
        channel_id: 84241,
        user_id: 79531,
        conversation_id: Some("offline-dingtalk-conversation"),
        sender_id: "dingtalk-user",
        sender_staff_id: "staff-id",
        sender_name: "Local sender",
        is_group: false,
    };
    let session_key = conversation.session_key().unwrap();
    assert_eq!(
        session_key,
        "abf4013f51b5e9639fde76a10957a80cf7ac280ae306b334a134075e89f335e4"
    );

    let task_id = 9_007_199_254_740_993;
    let now = NaiveDateTime::parse_from_str("2026-11-23T18:00:01.234567", "%Y-%m-%dT%H:%M:%S%.f")?;
    conversation.remember(&redis, task_id, now, None).await?;
    let session = conversation.load_session(&redis, &session_key).await?;
    assert_eq!(session["chat_task_id"], task_id);
    assert_eq!(session["created_at"], "2026-11-23T18:00:01.234567");
    assert!(
        matches!(conversation.candidate(&redis).await?, Candidate::Cached(id) if id == task_id)
    );

    redis
        .del(conversation.conversation_key("offline-dingtalk-conversation"))
        .await?;
    assert!(
        matches!(conversation.candidate(&redis).await?, Candidate::Mirrored(id) if id == task_id)
    );
    let mode = format!("channel:private_session_mode:79531:{session_key}");
    redis.set(mode.as_str(), r#""stand_in""#).await?;
    conversation.touch(&redis).await?;
    assert!(
        matches!(conversation.candidate(&redis).await?, Candidate::Mirrored(id) if id == task_id)
    );
    let mirrored = Candidate::Mirrored(task_id);
    let lease = conversation.claim_recovery(&redis, mirrored).await?;
    lease.stage(123).await?;
    assert_eq!(
        redis.get::<_, i64>(lease.pending_key.as_str()).await?,
        Some(123)
    );
    assert!(conversation.claim_recovery(&redis, mirrored).await.is_err());
    conversation.forget(&redis).await?;
    assert!(lease.stage(124).await.is_err());
    conversation
        .remember(&redis, task_id + 1, now, Some(&lease))
        .await?;
    lease.release().await;
    assert!(matches!(
        conversation.candidate(&redis).await?,
        Candidate::New
    ));
    assert_eq!(cache_value(&redis, &mode).await?, "stand_in");

    // With only the mirror left, publishing must also recreate the primary.
    conversation.remember(&redis, task_id, now, None).await?;
    redis
        .del(conversation.conversation_key("offline-dingtalk-conversation"))
        .await?;
    let lease = conversation.claim_recovery(&redis, mirrored).await?;
    lease.stage(125).await?;
    conversation
        .remember(&redis, task_id + 1, now, Some(&lease))
        .await?;
    assert_eq!(redis.get::<_, i64>(lease.pending_key.as_str()).await?, None);
    lease.release().await;
    assert!(
        matches!(conversation.candidate(&redis).await?, Candidate::Cached(id) if id == task_id + 1)
    );
    assert_eq!(
        conversation.load_session(&redis, &session_key).await?["chat_task_id"],
        task_id + 1
    );
    conversation.forget(&redis).await?;

    // A cached legacy conversation may have no task in its private mirror.
    let conversation_id = conversation.conversation_id.unwrap();
    redis
        .set(
            conversation.conversation_key(conversation_id),
            task_id.to_string(),
        )
        .await?;
    let recovery = conversation
        .claim_recovery(&redis, Candidate::Cached(task_id))
        .await?;
    let replacement = task_id + 1;
    conversation
        .remember(&redis, replacement, now, Some(&recovery))
        .await?;
    recovery.release().await;
    let session = conversation.load_session(&redis, &session_key).await?;
    assert_eq!(session["chat_task_id"], replacement);

    conversation.forget(&redis).await?;
    conversation
        .save_session(
            &redis,
            conversation_id,
            &session_key,
            SessionUpdate::Recover(replacement),
            now,
        )
        .await?;
    let session = conversation.load_session(&redis, &session_key).await?;
    assert_eq!(session["chat_task_id"], Value::Null);

    // A matching primary alone cannot override a reset still fencing the mirror.
    let fence = conversation.no_restore_key(conversation_id);
    redis.set_ex(fence.as_str(), 300, "true").await?;
    redis
        .set(
            conversation.conversation_key(conversation_id),
            replacement.to_string(),
        )
        .await?;
    conversation
        .save_session(
            &redis,
            conversation_id,
            &session_key,
            SessionUpdate::Recover(replacement),
            now,
        )
        .await?;
    assert_eq!(
        conversation.load_session(&redis, &session_key).await?["chat_task_id"],
        Value::Null
    );
    conversation.remember(&redis, task_id, now, None).await?;
    assert_eq!(
        conversation.load_session(&redis, &session_key).await?["chat_task_id"],
        task_id
    );
    redis.del(fence.as_str()).await?;
    conversation.forget(&redis).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn failed_reset_keeps_the_no_restore_fence_until_a_new_turn_succeeds() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let conversation = Conversation {
        channel_id: 84241,
        user_id: 79531,
        conversation_id: Some("offline-dingtalk-conversation-reset-failure"),
        sender_id: "dingtalk-user",
        sender_staff_id: "staff-id",
        sender_name: "Local sender",
        is_group: false,
    };
    let session_key = conversation.session_key().context("session key")?;
    let now = NaiveDateTime::parse_from_str("2026-11-23T18:00:01.234567", "%Y-%m-%dT%H:%M:%S%.f")?;
    let task_id = 9_007_199_254_740_993;
    conversation.remember(&redis, task_id, now, None).await?;

    let session = private_session_key(&session_key);
    redis
        .set(session.as_str(), r#"{"session_key":"other"}"#)
        .await?;
    conversation.forget(&redis).await?;
    let fence = conversation.no_restore_key(conversation.conversation_id.unwrap());
    let mut ttl = brz_redis::cmd("TTL");
    ttl.arg(fence.as_str());
    let ttl: i64 = redis.command(ttl).await?;
    assert_eq!(ttl, -1);
    assert!(matches!(
        conversation.candidate(&redis).await?,
        Candidate::New
    ));

    redis.del(session.as_str()).await?;
    conversation
        .remember(&redis, task_id + 1, now, None)
        .await?;
    assert_eq!(redis.get::<_, String>(fence.as_str()).await?, None);
    assert!(matches!(
        conversation.candidate(&redis).await?,
        Candidate::Cached(id) if id == task_id + 1
    ));
    conversation.forget(&redis).await?;
    Ok(())
}
