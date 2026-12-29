// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Redis lease protocols used alongside the Python scheduler.
use brz_redis::{ErrorKind, Redis, RedisService, SetExpiration, SetOptions};
use brz_schedule::{Error, Lease, LockProvider, Result};
#[cfg(test)]
use std::time::Duration;
use wegent_backend_persistence::redis_lock::{RELEASE_SCRIPT, RELEASE_SHA};

pub(super) struct SourceLocks(RedisService);

/// Request-scoped watchdogs use the same owner-checked Redis protocol even
/// when the process has no background workers configured.
pub fn request_locks(redis: &RedisService) -> impl LockProvider + use<> {
    SourceLocks(redis.clone())
}

// tasks/video_tasks.py uses an owner-checked EVAL for queued poll reservations.
const VIDEO_POLL_RELEASE: &str = r#"
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
end
return 0
"#;

fn provider(error: brz_redis::RedisError) -> Error {
    Error::Provider(error.to_string())
}

// redis-py watchdog locks use a unique token and PX. Plain cache locks
// use a fixed marker and EX, with no owner token in the release command.
fn marker(key: &str) -> Option<&'static str> {
    match key {
        "repository_update_lock" | "daily_notification_lock" | "hourly_notification_lock" => {
            Some("true")
        }
        "openclaw_token_monitor:lock"
        | "cloud_device_monitor:lock"
        | "wegent:lock:video_recovery"
        | "wegent:lock:scan_robot_queue"
        | "wegent:lock:check_due_subscriptions" => Some("1"),
        _ => None,
    }
}

// redis-py Lock.LUA_EXTEND_SCRIPT. ARGV[3] selects replacement rather than
// addition. Keep the exact script bytes for Redis servers with a cold cache.
const EXTEND_SHA: &str = "a4e8783852e6b949f9ef3a97212805108459a890";
const EXTEND_SCRIPT: &str = r#"
        local token = redis.call('get', KEYS[1])
        if not token or token ~= ARGV[1] then
            return 0
        end
        local expiration = redis.call('pttl', KEYS[1])
        if not expiration then
            expiration = 0
        end
        if expiration < 0 then
            return 0
        end

        local newttl = ARGV[2]
        if ARGV[3] == "0" then
            newttl = ARGV[2] + expiration
        end
        redis.call('pexpire', KEYS[1], newttl)
        return 1
    "#;

#[async_trait::async_trait]
impl LockProvider for SourceLocks {
    async fn try_acquire(&self, key: &str, token: &str, lease_ms: u64) -> Result<Option<Lease>> {
        let sampled;
        let (value, ttl) = match marker(key) {
            Some(value) => (value, SetExpiration::Seconds(lease_ms.div_ceil(1000))),
            None if key.starts_with("video_poll_scheduled:") => {
                // The submitted job carries the same UUID as its Redis reservation.
                (token, SetExpiration::Seconds(lease_ms.div_ceil(1000)))
            }
            None => {
                sampled = token.to_owned();
                (sampled.as_str(), SetExpiration::Milliseconds(lease_ms))
            }
        };
        let acquired = self
            .0
            .set_with(
                key,
                value,
                SetOptions::default().with_expiration(ttl).if_absent(),
            )
            .await
            .map_err(provider)?;
        Ok(acquired.then(|| Lease {
            key: key.into(),
            token: value.into(),
            expires_at_ms: brz_schedule::now_ms().saturating_add_unsigned(lease_ms),
        }))
    }
    async fn renew_lock(&self, lease: &Lease, lease_ms: u64) -> Result<bool> {
        let key = lease.key.as_str();
        let ttl = lease_ms.to_string();
        let args = [lease.token.as_str(), ttl.as_str(), "1"];
        let result = match self
            .0
            .evalsha::<_, _, _, i64>(EXTEND_SHA, [key], args)
            .await
        {
            Err(e) if e.kind() == ErrorKind::NoScript => {
                self.0.eval(EXTEND_SCRIPT, [key], args).await
            }
            other => other,
        };
        result.map(|count| count == 1).map_err(provider)
    }

    async fn release(&self, lease: &Lease) -> Result<bool> {
        let key = lease.key.as_str();
        if marker(key).is_some() {
            // Python acquire_context ignores the DEL count. A fixed marker
            // has no ownership token and may already have expired.
            self.0.del(key).await.map_err(provider)?;
            return Ok(true);
        }
        let args = [lease.token.as_str()];
        if key.starts_with("video_poll_scheduled:") {
            return self
                .0
                .eval::<_, _, _, i64>(VIDEO_POLL_RELEASE, [key], args)
                .await
                .map(|deleted| deleted == 1)
                .map_err(provider);
        }
        let result = match self
            .0
            .evalsha::<_, _, _, i64>(RELEASE_SHA, [key], args)
            .await
        {
            Err(e) if e.kind() == ErrorKind::NoScript => {
                self.0.eval(RELEASE_SCRIPT, [key], args).await
            }
            other => other,
        };
        result.map(|count| count == 1).map_err(provider)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn only_explicit_cache_locks_use_fixed_markers() {
        for key in [
            "repository_update_lock",
            "daily_notification_lock",
            "hourly_notification_lock",
        ] {
            assert_eq!(super::marker(key), Some("true"));
        }
        assert_eq!(super::marker("wegent:lock:scan_robot_queue"), Some("1"));
        assert_eq!(super::marker("wegent:lock:executor_cleanup_lock"), None);
        assert_eq!(super::marker("other"), None);
    }

    async fn lock_server() -> (
        String,
        tokio::sync::mpsc::Receiver<Vec<String>>,
        std::sync::Arc<tokio::sync::Notify>,
        tokio::task::JoinHandle<()>,
    ) {
        use brz_redis::{
            resp::{ParseResult, parse_reply},
            types::Value,
        };
        use std::sync::Arc;
        use tokio::sync::{Notify, mpsc};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let (send, commands) = mpsc::channel(8);
        let finish = Arc::new(Notify::new());
        let ready = finish.clone();
        let server = tokio::spawn(async move {
            let mut peers = tokio::task::JoinSet::new();
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let send = send.clone();
                let ready = ready.clone();
                peers.spawn(async move {
                    let mut buffer = Vec::new();
                    let mut renewals = 0;
                    while stream.read_buf(&mut buffer).await.unwrap() != 0 {
                        while let ParseResult::Complete { value, consumed } =
                            parse_reply(&buffer.clone().into()).unwrap()
                        {
                            buffer.drain(..consumed);
                            let Value::Array(args) = value else {
                                panic!("missing RESP array")
                            };
                            let args: Vec<_> = args
                                .into_iter()
                                .map(|item| {
                                    let Value::BulkString(v) = item else {
                                        panic!("invalid command")
                                    };
                                    String::from_utf8(v.to_vec()).unwrap()
                                })
                                .collect();
                            let response: &[u8] = match args[0].as_str() {
                                "PING" => {
                                    stream.write_all(b"+PONG\r\n").await.unwrap();
                                    continue;
                                }
                                "SET" => b"+OK\r\n",
                                "DEL" => b":0\r\n",
                                "EVALSHA" if args.len() == 7 => {
                                    renewals += 1;
                                    if renewals == 2 {
                                        ready.notify_one();
                                    }
                                    b"-ERR script failed\r\n"
                                }
                                "EVALSHA" | "EVAL" => b":1\r\n",
                                _ => panic!("unexpected Redis command"),
                            };
                            send.send(args).await.unwrap();
                            stream.write_all(response).await.unwrap();
                        }
                    }
                });
            }
        });
        (address, commands, finish, server)
    }

    #[tokio::test]
    async fn expired_scan_marker_does_not_fail_completed_work() {
        let (address, mut commands, _, server) = lock_server().await;
        let locks = SourceLocks(RedisService::single(address).await.unwrap());
        let key = "wegent:lock:scan_robot_queue";
        let lease = locks
            .try_acquire(key, "scan-owner", 120_000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(commands.recv().await.unwrap()[0], "SET");
        assert!(locks.release(&lease).await.unwrap());
        assert_eq!(commands.recv().await.unwrap(), ["DEL", key]);
        server.abort();
    }

    #[tokio::test]
    async fn poll_reservation_preserves_the_job_token_and_releases_with_eval() {
        let (address, mut commands, _, server) = lock_server().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            let locks = SourceLocks(RedisService::single(address).await.unwrap());
            let key = "video_poll_scheduled:7";
            let lease = locks
                .try_acquire(key, "poll-owner", 13_000)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(lease.token, "poll-owner");
            assert_eq!(
                commands.recv().await.unwrap(),
                ["SET", key, "poll-owner", "EX", "13", "NX"]
            );
            assert!(locks.release(&lease).await.unwrap());
            assert_eq!(
                commands.recv().await.unwrap(),
                ["EVAL", VIDEO_POLL_RELEASE, "1", key, "poll-owner"]
            );
            assert!(commands.is_empty());
        })
        .await
        .unwrap();
        server.abort();
    }
}
