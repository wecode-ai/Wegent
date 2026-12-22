// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! One process-local statistics snapshot. Forced refresh bypasses reads,
//! never evicts the previous snapshot on failure and never joins another load.
use super::*;

use std::sync::Mutex;
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(30);

#[derive(Clone, Default, Serialize)]
struct StatusCounts {
    online: usize,
    offline: usize,
    busy: usize,
}
#[derive(Clone, Default, Serialize)]
struct TypeCounts {
    local: usize,
    app: usize,
    cloud: usize,
    remote: usize,
}
#[derive(Clone, Default, Serialize)]
struct ShellCounts {
    claudecode: usize,
    openclaw: usize,
}
#[derive(Clone, Default, Serialize)]
struct Stats {
    total: usize,
    user_count: usize,
    by_status: StatusCounts,
    by_device_type: TypeCounts,
    by_bind_shell: ShellCounts,
}

fn summarize(devices: &[Device]) -> Stats {
    let mut stats = Stats {
        total: devices.len(),
        user_count: devices
            .iter()
            .map(|d| d.owner)
            .collect::<BrzHashSet<_>>()
            .len(),
        ..Stats::default()
    };
    for d in devices {
        match d.device_type() {
            "local" => stats.by_device_type.local += 1,
            "app" => stats.by_device_type.app += 1,
            "cloud" => stats.by_device_type.cloud += 1,
            "remote" => stats.by_device_type.remote += 1,
            _ => {}
        }
        match d.shell() {
            "claudecode" => stats.by_bind_shell.claudecode += 1,
            "openclaw" => stats.by_bind_shell.openclaw += 1,
            _ => {}
        }
        match d.status().as_str() {
            "online" => stats.by_status.online += 1,
            "busy" => stats.by_status.busy += 1,
            "offline" if d.device_type() == "cloud" => stats.by_status.offline += 1,
            _ => {}
        }
    }
    stats
}

#[derive(Default)]
struct Snapshot(Mutex<Option<(Instant, Stats)>>);
static CACHE: Snapshot = Snapshot(Mutex::new(None));
impl Snapshot {
    fn read(&self, now: Instant) -> Option<Stats> {
        self.0
            .lock()
            .expect("stats cache poisoned")
            .as_ref()
            .filter(|(start, _)| now.saturating_duration_since(*start) < TTL)
            .map(|(_, value)| value.clone())
    }
    fn store(&self, now: Instant, stats: Stats) {
        *self.0.lock().expect("stats cache poisoned") = Some((now, stats));
    }
}
#[derive(Deserialize)]
struct StatsQuery {
    refresh: Option<bool>,
}

#[brz_http_server::get("/api/admin/device-monitor/stats")]
async fn get_stats(
    #[inject(state)] state: &DevicesState,
    #[auth] _admin: AdminUser,
    query: brz_http_server::Query<StatsQuery>,
) -> Result<Stats, FastApiError> {
    let now = Instant::now();
    if !query.refresh.unwrap_or_default()
        && let Some(stats) = CACHE.read(now)
    {
        return Ok(stats);
    }
    let mut devices = read_devices(&state.mysql, base_query()).await?;
    presence(state.redis.as_ref(), &mut devices).await?;
    let stats = summarize(&devices);
    CACHE.store(now, stats.clone());
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cache_expires_from_read_start_and_replaces_on_success() {
        let cache = Snapshot::default();
        let now = Instant::now();
        assert!(cache.read(now).is_none());
        cache.store(
            now,
            Stats {
                total: 4,
                ..Stats::default()
            },
        );
        assert_eq!(
            cache
                .read(now + TTL - Duration::from_millis(1))
                .unwrap()
                .total,
            4
        );
        assert!(cache.read(now + TTL).is_none());
        cache.store(
            now + TTL,
            Stats {
                total: 7,
                ..Stats::default()
            },
        );
        assert_eq!(cache.read(now + TTL).unwrap().total, 7);
    }
    #[test]
    fn counts_only_offline_cloud_and_deduplicates_owners() {
        let mut cloud = super::super::tests::device("cloud");
        let local = super::super::tests::device("local");
        let mut app = super::super::tests::device("app");
        app.online = Some(JsonProjection::from(json!({"status":"busy"})));
        cloud.owner = 2;
        let stats = summarize(&[cloud, local, app]);
        assert_eq!((stats.total, stats.user_count), (3, 2));
        assert_eq!((stats.by_status.offline, stats.by_status.busy), (1, 1));
        assert_eq!(stats.by_bind_shell.claudecode, 3);
    }
}
