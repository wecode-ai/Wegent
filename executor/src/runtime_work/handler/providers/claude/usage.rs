// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

type Owner = Option<[u8; 32]>;

#[derive(Default)]
pub(super) struct ReportedQuota(Mutex<Option<Reading>>);

struct Reading {
    execution_id: u64,
    owner: Owner,
    five_hour: Option<Window>,
    seven_day: Option<Window>,
}

#[derive(Clone, Copy)]
struct Window {
    utilization: f64,
    resets_at: i64,
}

impl Window {
    fn parse(info: &Value, period: &str) -> Option<Self> {
        let data = info["unifiedWindows"]
            .get(period)
            .or_else(|| (info["rateLimitType"] == period).then_some(info))?;
        let utilization = data["utilization"].as_f64()?;
        let resets_at = data["resetsAt"].as_i64()?;
        (0.0..=1.0).contains(&utilization).then_some(Self {
            utilization,
            resets_at,
        })
    }

    fn display(self, now: i64, period_seconds: i64) -> Option<Value> {
        (self.resets_at > now && self.resets_at <= now + period_seconds).then(
            || json!({"remainingFraction": 1.0 - self.utilization, "resetsAt": self.resets_at}),
        )
    }
}

impl ReportedQuota {
    // The CLI can change accounts outside Wework. Never combine windows from different launches.
    pub(super) fn begin(&self, execution_id: u64, owner: Owner) {
        let Ok(mut slot) = self.0.lock() else { return };
        if slot
            .as_ref()
            .is_none_or(|last| last.execution_id < execution_id)
        {
            *slot = Some(Reading {
                execution_id,
                owner,
                five_hour: None,
                seven_day: None,
            });
        }
    }

    pub(super) fn observe(&self, execution_id: u64, info: &Value) {
        let Ok(mut slot) = self.0.lock() else { return };
        if let Some(report) = slot.as_mut().filter(|r| r.execution_id == execution_id) {
            report.five_hour = Window::parse(info, "five_hour");
            report.seven_day = Window::parse(info, "seven_day");
        }
    }

    fn read(&self, owner: Owner, now: i64) -> Value {
        let Ok(slot) = self.0.lock() else {
            return Value::Null;
        };
        let Some(report) = slot.as_ref().filter(|r| r.owner == owner) else {
            return Value::Null;
        };
        json!({
            "5h": report.five_hour.and_then(|w| w.display(now, 5 * 3600)),
            "7d": report.seven_day.and_then(|w| w.display(now, 7 * 86400)),
        })
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn read_claude_rate_limits(&self) -> Result<Value, AppIpcError> {
        let owner = self
            .backend_connection_snapshot()?
            .as_ref()
            .map(runtime_owner::connection_owner_key);
        Ok(self
            .claude_usage
            .read(owner, chrono::Utc::now().timestamp()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_only_current_account_windows_until_their_reset() {
        let quota = ReportedQuota::default();
        let owner = Some([1; 32]);
        quota.begin(1, owner);
        quota.observe(
            1,
            &json!({
                "unifiedWindows": {
                    "five_hour": {"utilization":0.25, "resetsAt":1400},
                    "seven_day": {"utilization":1.0, "resetsAt":2400},
                },
                "other": "private"
            }),
        );
        assert_eq!(
            quota.read(owner, 1000),
            json!({
                "5h":{"remainingFraction":0.75, "resetsAt":1400},
                "7d":{"remainingFraction":0.0, "resetsAt":2400},
            })
        );
        assert!(quota.read(None, 1000).is_null());
        assert!(quota.read(Some([2; 32]), 1000).is_null());
        assert!(quota.read(owner, 1400)["5h"].is_null());
        quota.begin(2, owner);
        quota.observe(
            2,
            &json!({"rateLimitType":"five_hour","utilization":0.5,"resetsAt":1500}),
        );
        quota.observe(
            1,
            &json!({"rateLimitType":"five_hour","utilization":0.8,"resetsAt":1600}),
        );
        assert_eq!(quota.read(owner, 1400)["5h"]["remainingFraction"], 0.5);
        assert!(quota.read(owner, 1400)["7d"].is_null());
        quota.observe(
            2,
            &json!({"rateLimitType":"five_hour","utilization":12,"resetsAt":1500}),
        );
        assert!(quota.read(owner, 1400)["5h"].is_null());
    }
}
