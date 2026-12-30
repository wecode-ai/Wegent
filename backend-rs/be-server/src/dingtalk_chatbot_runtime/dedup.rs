// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Only a completed callback can acknowledge a redelivery as a duplicate.

use brz_redis::Redis;
use wegent_backend_persistence::redis_lock::{RELEASE_SCRIPT, lock_token};

use super::{CallbackOutcome, CallbackResponse, Duration, RedisService};

// Keep the existing "1" receipt compatible with previously accepted messages.
// A short renewable lease expires if dispatch is cancelled or the process dies.
const CLAIM: &str = r#"
local state = redis.call('GET', KEYS[1])
if state == '1' then return 2 end
if state then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', 30)
return 1
"#;
const RENEW: &str = r#"
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('EXPIRE', KEYS[1], 30)
"#;
const COMPLETE: &str = r#"
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], '1', 'EX', 300)
return 1
"#;

fn ack(code: u16, text: &str) -> CallbackOutcome {
    CallbackOutcome::Acknowledge(CallbackResponse {
        code,
        response: text.into(),
    })
}

pub(super) async fn accept(
    redis: &RedisService,
    id: Option<&str>,
    process: impl Future<Output = CallbackOutcome>,
) -> CallbackOutcome {
    let Some(id) = id else { return process.await };
    let key = format!("dingtalk:msg_dedup:{id}");
    let token = lock_token();
    let execute =
        |script: &'static str| redis.eval::<_, _, _, i64>(script, [key.as_str()], [token.as_str()]);
    match execute(CLAIM).await {
        Ok(1) => {}
        Ok(2) => return ack(200, "OK (duplicate)"),
        Ok(0) => return ack(503, "Message in progress"),
        _ => return ack(500, "Deduplication failed"),
    }
    tokio::pin!(process);
    let outcome = loop {
        tokio::select! {
            result = &mut process => break result,
            _ = tokio::time::sleep(Duration::from_secs(10)) => {
                if !matches!(execute(RENEW).await, Ok(1)) {
                    tracing::warn!("DingTalk message lease could not be renewed");
                    break ack(503, "Message lease lost");
                }
            }
        }
    };
    let accepted = match &outcome {
        CallbackOutcome::Acknowledge(response)
        | CallbackOutcome::DeliveryEnqueued { response, .. } => response.code == 200,
        CallbackOutcome::CardEnqueued(_) => true,
    };
    // Never erase a successor's lease or discard a committed delivery on a Redis error.
    let script = if accepted { COMPLETE } else { RELEASE_SCRIPT };
    if !matches!(execute(script).await, Ok(1)) {
        tracing::warn!(accepted, "DingTalk message lease could not be finalized");
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(outcome: CallbackOutcome) -> u16 {
        let CallbackOutcome::Acknowledge(response) = outcome else {
            panic!("expected ACK")
        };
        response.code
    }

    #[tokio::test]
    #[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
    async fn failed_callback_retries_and_only_success_suppresses_redelivery() -> anyhow::Result<()>
    {
        let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
        assert!(address.ip().is_loopback());
        let redis = RedisService::single(address.to_string()).await?;
        let id = lock_token();
        let message = Some(id.as_str());
        let first = accept(&redis, message, async {
            let busy = accept(&redis, message, async { panic!("concurrent callback") }).await;
            assert_eq!(code(busy), 503);
            ack(500, "failed")
        })
        .await;
        assert_eq!(code(first), 500);
        let retried = accept(&redis, message, async {
            CallbackOutcome::CardEnqueued("accepted".into())
        })
        .await;
        assert!(matches!(retried, CallbackOutcome::CardEnqueued(_)));
        let duplicate = accept(&redis, message, async { panic!("duplicate callback") }).await;
        assert_eq!(code(duplicate), 200);

        // Simulate another worker taking over while the first callback is pending.
        let id = lock_token();
        let key = format!("dingtalk:msg_dedup:{id}");
        let lost = tokio::time::timeout(
            Duration::from_secs(15),
            accept(&redis, Some(&id), async {
                redis.set(key.as_str(), "successor").await.unwrap();
                std::future::pending().await
            }),
        )
        .await?;
        assert_eq!(code(lost), 503);
        let owner: Option<String> = redis.get(key.as_str()).await?;
        assert_eq!(owner.as_deref(), Some("successor"));
        Ok(())
    }
}
