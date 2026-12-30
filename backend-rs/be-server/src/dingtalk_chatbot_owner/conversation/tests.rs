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
    conversation
        .remember(
            &redis,
            task_id,
            now,
            &conversation.snapshot(&redis).await?,
            None,
        )
        .await?;
    let session = conversation.load_session(&redis, &session_key).await?;
    assert_eq!(session["chat_task_id"], task_id);
    assert_eq!(session["created_at"], "2026-11-23T18:00:01.234567");
    assert!(
        matches!(conversation.snapshot(&redis).await?.candidate, Candidate::Cached(id) if id == task_id)
    );

    // A primary that disappears after the snapshot can still be restored while
    // the conversation generation is unchanged.
    let cached = conversation.snapshot(&redis).await?;
    assert!(matches!(cached.candidate, Candidate::Cached(id) if id == task_id));
    redis
        .del(conversation.conversation_key("offline-dingtalk-conversation"))
        .await?;
    conversation
        .remember(&redis, task_id + 2, now, &cached, None)
        .await?;
    assert!(
        matches!(conversation.snapshot(&redis).await?.candidate, Candidate::Cached(id) if id == task_id + 2)
    );
    // Losing the replacement must not let the old callback restore its task.
    redis
        .del(conversation.conversation_key("offline-dingtalk-conversation"))
        .await?;
    conversation
        .remember(&redis, task_id, now, &cached, None)
        .await?;
    let replacement = conversation.snapshot(&redis).await?;
    assert!(matches!(replacement.candidate, Candidate::Mirrored(id) if id == task_id + 2));
    let superseded = conversation
        .claim_recovery(&redis, replacement.candidate)
        .await?;
    superseded.stage(122).await?;
    conversation
        .remember(&redis, task_id, now, &replacement, None)
        .await?;
    redis
        .del(conversation.conversation_key("offline-dingtalk-conversation"))
        .await?;
    conversation
        .remember(&redis, task_id + 3, now, &replacement, Some(&superseded))
        .await?;
    superseded.release().await;
    assert!(
        matches!(conversation.snapshot(&redis).await?.candidate, Candidate::Mirrored(id) if id == task_id)
    );
    let mode = format!("channel:private_session_mode:79531:{session_key}");
    redis.set(mode.as_str(), r#""stand_in""#).await?;
    conversation.touch(&redis).await?;
    assert!(
        matches!(conversation.snapshot(&redis).await?.candidate, Candidate::Mirrored(id) if id == task_id)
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
        .remember(
            &redis,
            task_id + 1,
            now,
            &conversation.snapshot(&redis).await?,
            Some(&lease),
        )
        .await?;
    lease.release().await;
    assert!(matches!(
        conversation.snapshot(&redis).await?.candidate,
        Candidate::New
    ));
    assert_eq!(cache_value(&redis, &mode).await?, "stand_in");

    // With only the mirror left, publishing must also recreate the primary.
    conversation
        .remember(
            &redis,
            task_id,
            now,
            &conversation.snapshot(&redis).await?,
            None,
        )
        .await?;
    redis
        .del(conversation.conversation_key("offline-dingtalk-conversation"))
        .await?;
    let before_recovery = conversation.snapshot(&redis).await?;
    let lease = conversation.claim_recovery(&redis, mirrored).await?;
    lease.stage(125).await?;
    conversation
        .remember(
            &redis,
            task_id + 1,
            now,
            &conversation.snapshot(&redis).await?,
            Some(&lease),
        )
        .await?;
    assert_eq!(redis.get::<_, i64>(lease.pending_key.as_str()).await?, None);
    lease.release().await;
    assert!(
        matches!(conversation.snapshot(&redis).await?.candidate, Candidate::Cached(id) if id == task_id + 1)
    );
    assert_eq!(
        conversation.load_session(&redis, &session_key).await?["chat_task_id"],
        task_id + 1
    );
    redis
        .del(conversation.conversation_key("offline-dingtalk-conversation"))
        .await?;
    conversation
        .remember(&redis, task_id, now, &before_recovery, None)
        .await?;
    assert!(
        matches!(conversation.snapshot(&redis).await?.candidate, Candidate::Mirrored(id) if id == task_id + 1)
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
        .remember(
            &redis,
            replacement,
            now,
            &conversation.snapshot(&redis).await?,
            Some(&recovery),
        )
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
            SessionUpdate::Remember(replacement),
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
            SessionUpdate::Remember(replacement),
            now,
        )
        .await?;
    assert_eq!(
        conversation.load_session(&redis, &session_key).await?["chat_task_id"],
        Value::Null
    );
    conversation
        .remember(
            &redis,
            task_id,
            now,
            &conversation.snapshot(&redis).await?,
            None,
        )
        .await?;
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
    conversation
        .remember(
            &redis,
            task_id,
            now,
            &conversation.snapshot(&redis).await?,
            None,
        )
        .await?;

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
        conversation.snapshot(&redis).await?.candidate,
        Candidate::New
    ));

    let restored = json!({"session_key":session_key,"channel_id":84241,"user_id":79531,"channel_type":"dingtalk","conversation_id":conversation.conversation_id,"chat_task_id":task_id});
    redis.set(session.as_str(), restored.to_string()).await?;
    assert!(matches!(
        conversation.snapshot(&redis).await?.candidate,
        Candidate::New
    ));
    conversation
        .remember(
            &redis,
            task_id + 1,
            now,
            &conversation.snapshot(&redis).await?,
            None,
        )
        .await?;
    assert_eq!(redis.get::<_, String>(fence.as_str()).await?, None);
    assert!(matches!(
        conversation.snapshot(&redis).await?.candidate,
        Candidate::Cached(id) if id == task_id + 1
    ));
    conversation.forget(&redis).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn reset_invalidates_inflight_group_and_private_turns() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let now = chrono::Local::now().naive_local();
    for (id, is_group) in [("reset-group", true), ("reset-private", false)] {
        let chat = Conversation {
            channel_id: 84241,
            user_id: 79531,
            conversation_id: Some(id),
            sender_id: "sender",
            sender_staff_id: "staff",
            sender_name: "sender",
            is_group,
        };
        chat.forget(&redis).await?;
        let empty = chat.snapshot(&redis).await?;
        chat.remember(&redis, 101, now, &empty, None).await?;
        let cached = chat.snapshot(&redis).await?;
        assert!(matches!(cached.candidate, Candidate::Cached(101)));
        if is_group {
            let lease = chat.claim_recovery(&redis, cached.candidate).await?;
            lease.stage(123).await?;
            redis.del(chat.conversation_key(id)).await?;
            assert!(!lease.write(REPLACE_MAPPING, 102).await?);
            lease.release().await;
            let pending = chat.snapshot(&redis).await?;
            assert!(matches!(pending.candidate, Candidate::Pending(101)));
            let retry = chat.claim_recovery(&redis, pending.candidate).await?;
            assert_eq!(
                redis.get::<_, i64>(retry.pending_key.as_str()).await?,
                Some(123)
            );
            retry.release().await;
        }
        redis.del(chat.conversation_key(id)).await?;
        let mirrored = chat.snapshot(&redis).await?;
        if !is_group {
            assert!(matches!(mirrored.candidate, Candidate::Mirrored(101)));
        }
        chat.forget(&redis).await?;
        assert!(matches!(
            chat.snapshot(&redis).await?.candidate,
            Candidate::New
        ));
        for stale in [&empty, &cached, &mirrored] {
            chat.remember(&redis, 101, now, stale, None).await?;
            assert!(matches!(
                chat.snapshot(&redis).await?.candidate,
                Candidate::New
            ));
        }
        let fresh = chat.snapshot(&redis).await?;
        chat.remember(&redis, 102, now, &fresh, None).await?;
        chat.remember(&redis, 101, now, &cached, None).await?;
        assert!(matches!(
            chat.snapshot(&redis).await?.candidate,
            Candidate::Cached(102)
        ));
        if let Some(session) = chat.session_key() {
            chat.save_session(&redis, id, &session, SessionUpdate::Remember(101), now)
                .await?;
            chat.save_session(
                &redis,
                id,
                &session,
                SessionUpdate::Forget("stale".into()),
                now,
            )
            .await?;
            assert_eq!(
                chat.load_session(&redis, &session).await?["chat_task_id"],
                102
            );
        }
        chat.forget(&redis).await?;
    }
    Ok(())
}
