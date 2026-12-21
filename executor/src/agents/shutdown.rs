// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};

// The desktop owner allows ten seconds, including IPC disconnect and process exit.
const AGENT_SHUTDOWN_BUDGET: Duration = Duration::from_secs(8);

pub fn agent_shutdown_deadline() -> Instant {
    static DEADLINE: OnceLock<Instant> = OnceLock::new();
    *DEADLINE.get_or_init(|| Instant::now() + AGENT_SHUTDOWN_BUDGET)
}

pub fn remaining_shutdown_budget(maximum: Duration) -> Duration {
    remaining_budget(agent_shutdown_deadline(), Instant::now(), maximum)
}

fn remaining_budget(deadline: Instant, now: Instant, maximum: Duration) -> Duration {
    deadline.saturating_duration_since(now).min(maximum)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn successive_shutdown_phases_share_one_deadline() {
        let started = Instant::now();
        let deadline = started + AGENT_SHUTDOWN_BUDGET;
        assert_eq!(
            remaining_budget(deadline, started, Duration::from_secs(5)),
            Duration::from_secs(5)
        );
        assert_eq!(
            remaining_budget(
                deadline,
                started + Duration::from_secs(5),
                Duration::from_secs(2)
            ),
            Duration::from_secs(2)
        );
        assert_eq!(
            remaining_budget(
                deadline,
                started + Duration::from_secs(7),
                Duration::from_secs(5)
            ),
            Duration::from_secs(1)
        );
        assert_eq!(
            remaining_budget(
                deadline,
                deadline + Duration::from_secs(1),
                Duration::from_secs(5)
            ),
            Duration::ZERO
        );
    }
}
