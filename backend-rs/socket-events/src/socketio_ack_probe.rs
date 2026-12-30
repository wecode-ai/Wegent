// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Observe the Socket.IO adapter's real Redis publication and callback path.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use brz_redis::{Redis as _, RedisService};

use tokio::sync::watch;
use tokio::time::timeout;

use crate::socketio_emit::{SOCKETIO_CHANNEL, host_id};
use crate::socketio_rpc::{RpcError, SocketIoRpc};

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
pub(super) const FAILURE_THRESHOLD: u8 = 3;

pub(crate) fn sid() -> &'static str {
    static PROBE_SID: OnceLock<String> = OnceLock::new();
    PROBE_SID.get_or_init(|| format!("wegent-ack-probe:{}", host_id()))
}

pub(crate) fn is_ready(failures: &AtomicU8) -> bool {
    failures.load(Ordering::Relaxed) < FAILURE_THRESHOLD
}

pub(crate) async fn run(
    rpc: Weak<SocketIoRpc>,
    failures: Arc<AtomicU8>,
    redis: RedisService,
    interval: Duration,
    mut subscription: watch::Receiver<bool>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            outcome = timeout(PROBE_TIMEOUT, check(&rpc, &redis, &mut subscription)) => {
                let outcome = outcome.unwrap_or(Err(RpcError::Timeout));
                record_outcome(&failures, outcome);
            }
        }
        tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            () = tokio::time::sleep(interval) => {}
        }
    }
}

async fn check(
    rpc: &Weak<SocketIoRpc>,
    redis: &RedisService,
    subscription: &mut watch::Receiver<bool>,
) -> Result<(), RpcError> {
    subscription
        .wait_for(|ready| *ready)
        .await
        .map_err(|_| RpcError::Closed)?;
    // The task must not keep the process owner alive while awaiting Redis.
    let call = rpc.upgrade().ok_or(RpcError::Closed)?.begin(sid(), "/")?;
    let callback_id = call.id();
    let message = format!(
        "{{\"method\": \"callback\", \"host_id\": \"{}\", \"sid\": \"{}\", \
         \"namespace\": \"/\", \"id\": {callback_id}, \"args\": []}}",
        host_id(),
        sid(),
    );
    redis
        .publish(SOCKETIO_CHANNEL, message)
        .await
        .map_err(|error| {
            RpcError::Unavailable(format!("Redis publish failed ({:?})", error.kind()))
        })?;
    call.receive_probe().await?;
    Ok(())
}

fn record_outcome(failures: &AtomicU8, outcome: Result<(), RpcError>) {
    match outcome {
        Ok(()) => {
            if failures.swap(0, Ordering::Relaxed) >= FAILURE_THRESHOLD {
                tracing::info!("Socket.IO Redis ACK probe recovered");
            }
        }
        Err(error) => {
            let count = failures.load(Ordering::Relaxed).saturating_add(1);
            failures.store(count, Ordering::Relaxed);
            if count == FAILURE_THRESHOLD {
                tracing::warn!(count, %error, "Socket.IO Redis ACK probe unavailable");
            } else {
                tracing::debug!(count, %error, "Socket.IO Redis ACK probe failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_requires_consecutive_failures_and_recovers_on_acknowledgement() {
        let failures = AtomicU8::default();
        for _ in 0..2 {
            record_outcome(&failures, Err(RpcError::Timeout));
            assert!(is_ready(&failures));
        }
        record_outcome(&failures, Ok(()));
        for _ in 0..2 {
            record_outcome(&failures, Err(RpcError::Closed));
            assert!(is_ready(&failures));
        }
        record_outcome(&failures, Err(RpcError::Timeout));
        assert!(!is_ready(&failures));
        record_outcome(&failures, Ok(()));
        assert!(is_ready(&failures));
    }
}
