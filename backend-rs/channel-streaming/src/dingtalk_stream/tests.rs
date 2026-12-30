use super::*;
use std::sync::Mutex;

use brz_redis::{
    Cmd, EncodeRedisArg, EncodeRedisArgs, FromRedisBulk, FromRedisValue, RedisResult,
    Value as RedisValue, cmd,
};
use serde_json::json;

/// Serves empty reads and records every command the stream issues.
#[derive(Default)]
struct StreamRedis {
    log: Mutex<Vec<String>>,
    /// Number of initial `SET ... NX` attempts to deny.
    deny_first: usize,
    written: Mutex<Vec<String>>,
    no_script: bool,
    script_loaded: Mutex<bool>,
    digests: Mutex<Vec<String>>,
    script_loads: Mutex<Vec<String>>,
    release_args: Mutex<Vec<Vec<String>>>,
    deleted: Mutex<Vec<Vec<String>>>,
}

impl StreamRedis {
    fn ops(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
    fn record(&self, name: &str) {
        self.log.lock().unwrap().push(name.to_string());
    }
}

impl Redis for StreamRedis {
    async fn mget<K, R>(&self, _keys: K) -> RedisResult<Vec<Option<R>>>
    where
        K: brz_redis::EncodeRedisArgs + Send,
        R: FromRedisBulk + Send,
    {
        Ok(Vec::new())
    }

    async fn pfcount<K>(&self, _keys: K) -> RedisResult<i64>
    where
        K: brz_redis::EncodeRedisArgs + Send,
    {
        Ok(0)
    }

    async fn hget<K, F, R>(&self, _key: K, _field: F) -> RedisResult<Option<R>>
    where
        K: EncodeRedisArg + Send,
        F: EncodeRedisArg + Send,
        R: FromRedisBulk + Send,
    {
        Ok(None)
    }

    async fn hmget<K, F, R>(&self, _key: K, _fields: F) -> RedisResult<brz_redis::RedisValues<R>>
    where
        K: EncodeRedisArg + Send,
        F: brz_redis::EncodeRedisArgs + Send,
        R: FromRedisBulk + Send,
    {
        Err(brz_redis::RedisError::new(
            brz_redis::ErrorKind::ClientError,
            "stub does not serve HMGET",
        ))
    }

    async fn get<K, R>(&self, key: K) -> RedisResult<Option<R>>
    where
        K: EncodeRedisArg + Send,
        R: FromRedisBulk + Send,
    {
        let _ = key;
        self.record("GET");
        Ok(None)
    }

    async fn set<K, V>(&self, _key: K, _value: V) -> RedisResult<()>
    where
        K: EncodeRedisArg + Send,
        V: EncodeRedisArg + Send,
    {
        self.record("SET");
        Ok(())
    }

    async fn set_with<K, V>(&self, key: K, value: V, _options: SetOptions) -> RedisResult<bool>
    where
        K: EncodeRedisArg + Send,
        V: EncodeRedisArg + Send,
    {
        let mut command = cmd("SET");
        command.arg_encoded(key)?.arg_encoded(value)?;
        let value = (0..)
            .map_while(|index| command.arg_at(index))
            .nth(2)
            .map(|value| String::from_utf8_lossy(value).into_owned())
            .unwrap_or_default();
        self.record("SET");
        let mut written = self.written.lock().unwrap();
        written.push(value);
        Ok(written.len() > self.deny_first)
    }

    async fn append<K, V>(&self, _key: K, _value: V) -> RedisResult<i64>
    where
        K: EncodeRedisArg + Send,
        V: EncodeRedisArg + Send,
    {
        self.record("APPEND");
        Ok(0)
    }

    async fn expire<K>(&self, _key: K, _seconds: u64) -> RedisResult<bool>
    where
        K: EncodeRedisArg + Send,
    {
        self.record("EXPIRE");
        Ok(true)
    }

    async fn del_many<K>(&self, keys: K) -> RedisResult<i64>
    where
        K: EncodeRedisArgs + Send,
    {
        let mut command = cmd("DEL");
        keys.encode_args(&mut command)?;
        let keys: Vec<String> = (1..)
            .map_while(|index| command.arg_at(index))
            .map(|value| String::from_utf8_lossy(value).into_owned())
            .collect();
        self.record("DEL");
        self.deleted.lock().unwrap().push(keys);
        Ok(0)
    }

    async fn evalsha<D, K, A, R>(&self, digest: D, keys: K, args: A) -> RedisResult<R>
    where
        D: EncodeRedisArg + Send,
        K: EncodeRedisArgs + Send,
        A: EncodeRedisArgs + Send,
        R: FromRedisValue + Send,
    {
        let mut command = cmd("EVALSHA");
        command.arg_encoded(digest)?.arg_encoded(keys.num_args())?;
        keys.encode_args(&mut command)?;
        args.encode_args(&mut command)?;
        let args: Vec<String> = (0..)
            .map_while(|index| command.arg_at(index))
            .map(|value| String::from_utf8_lossy(value).into_owned())
            .collect();
        let digest = args.get(1).cloned().unwrap_or_default();
        self.record("EVALSHA");
        self.digests.lock().unwrap().push(digest);
        self.release_args.lock().unwrap().push(args);
        if self.no_script && !*self.script_loaded.lock().unwrap() {
            return Err(brz_redis::RedisError::new(
                brz_redis::ErrorKind::NoScript,
                "script is not cached",
            ));
        }
        R::from_redis_value(&RedisValue::Int(1))
    }

    async fn eval<S, K, A, R>(&self, script: S, _keys: K, _args: A) -> RedisResult<R>
    where
        S: EncodeRedisArg + Send,
        K: EncodeRedisArgs + Send,
        A: EncodeRedisArgs + Send,
        R: FromRedisValue + Send,
    {
        let mut command = cmd("EVAL");
        command.arg_encoded(script)?;
        self.record("EVAL");
        match command.arg_at(1) {
            Some(script) if script == ACQUIRE_TERMINAL_WRITER.as_bytes() => {
                R::from_redis_value(&RedisValue::Int(1))
            }
            Some(script) if script == READ_PRIMARY.as_bytes() => {
                R::from_redis_value(&RedisValue::Nil)
            }
            _ => panic!("unexpected Redis script"),
        }
    }

    async fn command<R>(&self, command: Cmd) -> RedisResult<R>
    where
        R: FromRedisValue + Send,
    {
        let args: Vec<String> = (0..)
            .map_while(|index| command.arg_at(index))
            .map(|value| String::from_utf8_lossy(value).into_owned())
            .collect();
        assert_eq!(args.first().map(String::as_str), Some("SCRIPT"));
        self.record("SCRIPT LOAD");
        self.script_loads
            .lock()
            .unwrap()
            .push(args.get(2).cloned().unwrap_or_default());
        *self.script_loaded.lock().unwrap() = true;
        R::from_redis_value(&RedisValue::SimpleString("OK".to_string()))
    }
}

fn card_info() -> Value {
    json!({
        "channel_type": "dingtalk",
        "channel_id": 1001,
        "card_instance_id": "card-test-1",
        "chat_card": {"content_key": "content"},
        "incoming_message_data": {"msgId": "msg-test-1"},
    })
}

/// Records the card transport calls in order.
#[derive(Default)]
struct RecordingCard {
    calls: Mutex<Vec<&'static str>>,
}

impl RecordingCard {
    fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().unwrap().clone()
    }
}

impl CardStream for RecordingCard {
    async fn update(&self, card: &CardRef<'_>, _content: &str) -> Result<(), String> {
        assert_eq!(card.out_track_id, "card-test-1");
        assert_eq!(card.content_key, "content");
        self.calls.lock().unwrap().push("update");
        Ok(())
    }

    async fn finish(&self, _card: &CardRef<'_>, _content: &str) -> Result<(), String> {
        self.calls.lock().unwrap().push("finish");
        Ok(())
    }

    async fn fail(&self, _card: &CardRef<'_>, _content: &str) -> Result<(), String> {
        self.calls.lock().unwrap().push("fail");
        Ok(())
    }
}

fn chunk_event() -> ExecutionEvent {
    let mut event = ExecutionEvent::new(
        wegent_execution_events::event::EventType::Chunk,
        0,
        1357134546,
    );
    event.content = "stream-ok".into();
    event
}

#[tokio::test]
async fn initial_dispatch_updates_progress_without_appending_answer() {
    let redis = StreamRedis::default();
    let card = RecordingCard::default();
    assert!(display::show_initial(&redis, &card, "42", &card_info(), "已派发").await);
    assert_eq!(card.calls(), vec!["update"]);
    assert!(!redis.ops().iter().any(|op| op == "APPEND"));
    assert_eq!(redis.ops().last().map(String::as_str), Some("EVALSHA"));
    let written = redis.written.lock().unwrap();
    let state: Value = serde_json::from_str(&written[1]).unwrap();
    assert_eq!(state["mode"], "progress");
    assert_eq!(state["current"], "已派发");
}

#[tokio::test]
async fn a_chunk_takes_the_writer_lease_saves_progress_appends_and_releases() {
    let redis = StreamRedis::default();
    let card = RecordingCard::default();
    assert!(
        emit_event(
            &redis,
            &card,
            "runtime:dev:local",
            &card_info(),
            &chunk_event()
        )
        .await
    );
    assert_eq!(
        redis.ops(),
        vec![
            "GET", "SET", "GET", "GET", "SET", "APPEND", "EXPIRE", "SET", "GET", "EVALSHA"
        ]
    );
    // `_flush_pending` writes the displayed content while the lease is held.
    assert_eq!(card.calls(), vec!["update"]);
}

#[tokio::test]
async fn a_terminal_turn_repeats_the_lease_and_saves_final_state() {
    let redis = StreamRedis::default();
    let card = RecordingCard::default();
    let result = json!({"value": "stream-ok"});
    assert!(
        finish(
            &redis,
            &card,
            "runtime:dev:local",
            &card_info(),
            "COMPLETED",
            Some(&result),
            None
        )
        .await
    );
    assert_eq!(
        redis.ops(),
        vec![
            "EVAL", "SET", "EXPIRE", "GET", "SET", "DEL", "EVALSHA", "EVAL"
        ]
    );
    // `_finish_card` updates then finishes the card, then `mark_card_ready`
    // reads the binding before the terminal marker is written.
    assert_eq!(card.calls(), vec!["update", "finish"]);
    // A missing callback leaves the shared key alone.
    let deleted = redis.deleted.lock().unwrap().clone();
    assert_eq!(deleted.len(), 1);
    assert_eq!(
        deleted[0],
        vec![
            "channel:streaming_content:runtime:dev:local:card-test-1:card-test-1".to_string(),
            "channel:streaming_content:runtime:dev:local:card-test-1:card-test-1:progress"
                .to_string(),
            "channel:streaming_content:runtime:dev:local:card-test-1:card-test-1:display-lock"
                .to_string(),
        ]
    );
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn a_finishing_card_preserves_the_next_turn_registered_during_delivery() -> anyhow::Result<()>
{
    use brz_redis::RedisService;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct ReplacingCard<'a> {
        redis: &'a RedisService,
        callback_key: &'a str,
        next_callback: &'a str,
        fail_first_finish: AtomicBool,
    }

    impl CardStream for ReplacingCard<'_> {
        async fn update(&self, _: &CardRef<'_>, _: &str) -> Result<(), String> {
            Ok(())
        }

        async fn finish(&self, _: &CardRef<'_>, _: &str) -> Result<(), String> {
            if self.fail_first_finish.swap(false, Ordering::Relaxed) {
                return Err("temporary DingTalk failure".into());
            }
            self.redis
                .set(self.callback_key, self.next_callback)
                .await
                .map_err(|error| error.to_string())
        }

        async fn fail(&self, _: &CardRef<'_>, _: &str) -> Result<(), String> {
            panic!("expected successful completion")
        }
    }

    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let task_key = random_token();
    let callback_key = format!("channel:task_callback:dingtalk:{task_key}");
    let base_key = format!("channel:streaming_content:{task_key}");
    let mut finished = card_info();
    finished["card_subtask_id"] = json!(9_007_199_254_740_992_i64);
    let mut next = finished.clone();
    next["card_instance_id"] = json!("card-test-2");
    next["card_subtask_id"] = json!(9_007_199_254_740_993_i64);
    let stored_next = json!(serde_json::to_string(&next)?).to_string();
    let stored_finished = finished.to_string();
    redis.set(&callback_key, &stored_finished).await?;
    redis.set(&base_key, "ongoing").await?;

    let transport = ReplacingCard {
        redis: &redis,
        callback_key: &callback_key,
        next_callback: &stored_next,
        fail_first_finish: AtomicBool::new(true),
    };
    assert!(
        !finish(
            &redis,
            &transport,
            &task_key,
            &finished,
            "COMPLETED",
            None,
            None
        )
        .await
    );
    assert_eq!(
        redis.get::<_, String>(&callback_key).await?.as_deref(),
        Some(stored_finished.as_str())
    );
    assert!(
        finish(
            &redis,
            &transport,
            &task_key,
            &finished,
            "COMPLETED",
            None,
            None
        )
        .await
    );
    assert_eq!(
        redis.get::<_, String>(&callback_key).await?.as_deref(),
        Some(stored_next.as_str())
    );
    assert_eq!(
        redis.get::<_, String>(&base_key).await?.as_deref(),
        Some("ongoing")
    );

    let duplicate = RecordingCard::default();
    assert!(
        !finish(
            &redis,
            &duplicate,
            &task_key,
            &finished,
            "COMPLETED",
            None,
            None
        )
        .await
    );
    assert!(duplicate.calls().is_empty());
    assert_eq!(
        redis.get::<_, String>(&callback_key).await?,
        Some(stored_next)
    );

    clear_finished_callback(&redis, &task_key, &base_key, &next).await;
    assert_eq!(redis.get::<_, String>(&callback_key).await?, None);
    assert_eq!(redis.get::<_, String>(&base_key).await?, None);
    Ok(())
}

#[tokio::test]
async fn a_failed_terminal_turn_fails_the_card_after_updating_it() {
    let redis = StreamRedis::default();
    let card = RecordingCard::default();
    assert!(
        finish(
            &redis,
            &card,
            "runtime:dev:local",
            &card_info(),
            "FAILED",
            None,
            Some("boom")
        )
        .await
    );
    assert_eq!(card.calls(), vec!["update", "fail"]);
}

#[tokio::test(start_paused = true)]
async fn a_denied_writer_lease_never_enters_the_shared_write() {
    let redis = StreamRedis {
        deny_first: usize::MAX,
        ..StreamRedis::default()
    };
    let card = RecordingCard::default();
    assert!(
        !emit_event(
            &redis,
            &card,
            "runtime:dev:local",
            &card_info(),
            &chunk_event()
        )
        .await
    );
    // Every bounded retry reused the same generated token, and the
    // progress save, answer append, display write and card call never ran.
    let written = redis.written.lock().unwrap().clone();
    assert!(written.len() > 1);
    assert!(
        written.iter().all(|value| value == &written[0]),
        "retries must reuse the acquisition token: {written:?}"
    );
    assert!(card.calls().is_empty());
    let ops = redis.ops();
    assert_eq!(ops.first().map(String::as_str), Some("GET"));
    assert!(ops.iter().skip(1).all(|op| op == "SET"));
}

#[tokio::test(start_paused = true)]
async fn a_contended_writer_lease_retries_then_acquires_with_the_same_token() {
    let redis = StreamRedis {
        deny_first: 1,
        ..StreamRedis::default()
    };
    let token = acquire_writer(&redis, "writer")
        .await
        .expect("the second SET NX acquires the lease");
    assert_eq!(redis.ops(), vec!["SET", "SET"]);
    let written = redis.written.lock().unwrap().clone();
    assert_eq!(written, vec![token.clone(), token]);
}

#[tokio::test]
async fn release_uses_the_canonical_digest_and_only_loads_after_noscript() {
    let redis = StreamRedis {
        no_script: true,
        ..StreamRedis::default()
    };
    release_writer(&redis, "writer", "token").await;
    assert_eq!(redis.ops(), vec!["EVALSHA", "SCRIPT LOAD", "EVALSHA"]);
    assert_eq!(
        *redis.digests.lock().unwrap(),
        vec![RELEASE_SHA.to_string(), RELEASE_SHA.to_string()]
    );
    assert_eq!(
        *redis.script_loads.lock().unwrap(),
        vec![RELEASE_SCRIPT.to_string()]
    );
    // Both EVALSHA occurrences carry the acquisition key and token.
    let args = redis.release_args.lock().unwrap().clone();
    assert_eq!(args.len(), 2);
    assert!(
        args.iter()
            .all(|args| args.get(3).map(String::as_str) == Some("writer"))
    );
    assert!(
        args.iter()
            .all(|args| args.get(4).map(String::as_str) == Some("token"))
    );
}

#[tokio::test]
async fn a_cached_release_sends_only_the_canonical_evalsha() {
    let redis = StreamRedis::default();
    release_writer(&redis, "writer", "token").await;
    assert_eq!(redis.ops(), vec!["EVALSHA"]);
    assert!(redis.script_loads.lock().unwrap().is_empty());
    assert_eq!(
        *redis.digests.lock().unwrap(),
        vec![RELEASE_SHA.to_string()]
    );
    assert_eq!(redis.release_args.lock().unwrap()[0][4], "token");
}

#[test]
fn the_final_content_prefers_an_authoritative_result() {
    assert_eq!(
        final_content(Some(&json!({"value": "answer"})), "COMPLETED", None),
        "answer"
    );
    assert_eq!(
        final_content(
            Some(&json!({"value": "answer", "value_origin": "empty"})),
            "COMPLETED",
            None
        ),
        ""
    );
    assert_eq!(
        final_content(None, "FAILED", Some("boom")),
        "❌ 任务执行失败：boom"
    );
}
