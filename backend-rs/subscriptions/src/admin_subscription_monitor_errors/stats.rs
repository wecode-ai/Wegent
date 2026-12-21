// SPDX-License-Identifier: Apache-2.0
use super::{CountRow, FastApiError, SubscriptionState, count_errors, internal_error, parse_i64};
use crate::{auth::AdminUser, subscriptions_list::KindRow};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};

#[derive(Default, Deserialize)]
struct Window {
    hours: Option<String>,
}
#[derive(Serialize, Default)]
struct Stats {
    total_executions: i64,
    completed_count: i64,
    failed_count: i64,
    retrying_count: i64,
    cancelled_count: i64,
    running_count: i64,
    pending_count: i64,
    success_rate: f64,
    failure_rate: f64,
    retrying_rate: f64,
    active_subscriptions_count: i64,
    total_subscriptions_count: i64,
}
impl Stats {
    fn rates(&mut self) {
        let total =
            self.completed_count + self.failed_count + self.cancelled_count + self.retrying_count;
        let rate = |n: i64| {
            if total == 0 {
                0.0
            } else {
                format!("{:.2}", n as f64 / total as f64 * 100.0)
                    .parse()
                    .unwrap()
            }
        };
        self.success_rate = rate(self.completed_count);
        self.failure_rate = rate(self.failed_count);
        self.retrying_rate = rate(self.retrying_count);
    }
}
#[brz_http_server::get("/api/admin/subscription-monitor/stats")]
async fn get_subscription_monitor_stats(
    #[inject(state)] state: &SubscriptionState,
    #[auth] _admin: AdminUser,
    query: brz_http_server::Query<Window>,
) -> Result<Stats, FastApiError> {
    let hours = parse_i64(query.hours.as_deref(), "hours", 24, 1, 168)?;
    let now = Utc::now();
    let threshold = (now.naive_utc() - Duration::hours(hours))
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string();
    let filter = format!("background_executions.created_at >= '{threshold}'");
    let mysql = &state.mysql;
    let count = async |status: &str| {
        count_errors(
            mysql,
            &format!("{filter} AND background_executions.status = '{status}'"),
        )
        .await
        .map_err(internal_error)
    };
    let mut stats = Stats {
        total_executions: count_errors(mysql, &filter).await.map_err(internal_error)?,
        completed_count: count("COMPLETED").await?,
        failed_count: count("FAILED").await?,
        cancelled_count: count("CANCELLED").await?,
        running_count: count("RUNNING").await?,
        pending_count: count("PENDING").await?,
        retrying_count: count("RETRYING").await?,
        ..Default::default()
    };
    stats.rates();
    // Subscription totals are global, independent of the execution time window.
    let total: CountRow = mysql
        .fetch_one(
            format!(
                "SELECT count(*) AS count_1 FROM (SELECT {} FROM kinds WHERE kinds.kind = \
                 'Subscription') AS anon_1",
                KindRow::COLUMNS
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    let active: CountRow = mysql
        .fetch_one(
            "SELECT count(*) AS count_1 FROM (SELECT DISTINCT \
                 background_executions.subscription_id AS background_executions_subscription_id \
                 FROM background_executions WHERE background_executions.status IN ('RUNNING', \
                 'PENDING')) AS anon_1",
            (),
        )
        .await
        .map_err(internal_error)?;
    stats.total_subscriptions_count = total.count;
    stats.active_subscriptions_count = active.count;
    Ok(stats)
}
#[test]
fn denominator_includes_retries_and_cancellations_only_among_finished_runs() {
    let mut stats = Stats {
        running_count: 3,
        pending_count: 4,
        total_executions: 7,
        ..Default::default()
    };
    stats.rates();
    assert_eq!(stats.success_rate, 0.);
    stats.completed_count = 2;
    stats.cancelled_count = 2;
    stats.failed_count = 1;
    stats.retrying_count = 1;
    stats.rates();
    assert_eq!(
        (stats.success_rate, stats.failure_rate, stats.retrying_rate),
        (33.33, 16.67, 16.67)
    );
}
