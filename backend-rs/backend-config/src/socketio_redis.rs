// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use crate::{ConfigError, env_or_dotenv};

/// Socket.IO Redis adapter timeouts shared by its publisher and subscriber.
#[derive(Clone, Copy)]
pub struct SocketIoRedisConfig {
    /// Budget for one Redis read or write.
    pub socket_timeout: Duration,
    /// Budget for establishing the Redis connection.
    pub connect_timeout: Duration,
    /// Interval between acknowledgement probes on the subscribed socket.
    pub ack_probe_interval: Duration,
}

impl SocketIoRedisConfig {
    /// Uses the same environment variables and defaults as the Python adapter.
    pub fn from_env() -> Result<Self, ConfigError> {
        let socket_timeout = positive_duration("SOCKETIO_REDIS_SOCKET_TIMEOUT", 30)?;
        let connect_timeout = positive_duration("SOCKETIO_REDIS_CONNECT_TIMEOUT", 5)?;
        // Keep the subscription active before its blocking read expires.
        let ack_probe_interval =
            positive_duration("SOCKETIO_REDIS_ACK_PROBE_INTERVAL_SECONDS", 30)?
                .min(socket_timeout / 2);
        if ack_probe_interval.is_zero() {
            return Err(ConfigError::Invalid(
                "SOCKETIO_REDIS_ACK_PROBE_INTERVAL_SECONDS",
            ));
        }
        Ok(Self {
            socket_timeout,
            connect_timeout,
            ack_probe_interval,
        })
    }
}

fn positive_duration(name: &'static str, default: u64) -> Result<Duration, ConfigError> {
    let Some(value) = env_or_dotenv(name) else {
        return Ok(Duration::from_secs(default));
    };
    value
        .trim()
        .parse::<f64>()
        .ok()
        .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
        .filter(|duration| !duration.is_zero())
        .ok_or(ConfigError::Invalid(name))
}
