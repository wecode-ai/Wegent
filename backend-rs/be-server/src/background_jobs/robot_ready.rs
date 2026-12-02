//! Per-device indexes over durable queued executions.

use anyhow::Result;
use brz_redis::{Redis, RedisService};

const WINDOW: usize = 8;

fn key(device: i64) -> String {
    format!("wegent:robot-ready:device:{device}")
}

fn prefix(environment: &str, protocol: u64) -> String {
    format!("{environment}:{protocol}:")
}

pub(super) fn member(
    environment: &str,
    protocol: u64,
    priority: i32,
    queued_at: chrono::NaiveDateTime,
    id: i64,
    version: i64,
) -> String {
    let descending_priority = i64::from(i32::MAX) - i64::from(priority);
    let timestamp = i128::from(queued_at.and_utc().timestamp_micros()) - i128::from(i64::MIN);
    format!(
        "{}{descending_priority:010}{timestamp:020}:{id:020}:{version}",
        prefix(environment, protocol)
    )
}

pub(super) async fn insert(redis: &RedisService, device: i64, members: &[String]) -> Result<()> {
    let _: i64 = redis
        .eval(
            "for _, member in ipairs(ARGV) do redis.call('ZADD', KEYS[1], 0, member) end return 1",
            [key(device)],
            members,
        )
        .await?;
    Ok(())
}

pub(super) async fn remove(redis: &RedisService, device: i64, members: &[String]) -> Result<()> {
    if !members.is_empty() {
        let _: i64 = redis
            .eval(
                "return redis.call('ZREM', KEYS[1], unpack(ARGV))",
                [key(device)],
                members,
            )
            .await?;
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct Window {
    device: i64,
    members: Vec<String>,
}

impl Window {
    pub(crate) fn device(&self) -> i64 {
        self.device
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.members.is_empty()
    }

    pub(crate) fn executions(&self) -> impl Iterator<Item = (i64, i64)> + '_ {
        self.members.iter().filter_map(|member| {
            let (_, id, version) = fields(member)?;
            Some((id.parse().ok()?, version.parse().ok()?))
        })
    }

    pub(crate) async fn discard(&self, redis: Option<&RedisService>, ids: &[i64]) {
        let Some(redis) = redis else { return };
        let members: Vec<_> = self
            .members
            .iter()
            .filter(|member| {
                fields(member)
                    .and_then(|(_, id, _)| id.parse().ok())
                    .is_some_and(|id| ids.contains(&id))
            })
            .cloned()
            .collect();
        if let Err(error) = remove(redis, self.device, &members).await {
            tracing::warn!(%error, "Could not discard stale Runtime queue entries");
        }
    }
}

fn fields(member: &str) -> Option<(&str, &str, &str)> {
    let mut tail = member.rsplit(':');
    let version = tail.next()?;
    let id = tail.next()?;
    let rank = tail.next()?;
    Some((rank, id, version))
}

pub(crate) async fn window(
    redis: Option<&RedisService>,
    device: i64,
    environment: &str,
    protocol: u64,
) -> Result<Window> {
    let Some(redis) = redis else {
        return Ok(Window::default());
    };
    let mut args = vec![WINDOW.to_string()];
    args.extend((0..=protocol.min(2)).map(|version| prefix(environment, version)));
    let mut members: Vec<String> = redis.eval(
        r#"
        local result = {}
        for i = 2, #ARGV do
            local prefix = ARGV[i]
            local entries = redis.call('ZRANGEBYLEX', KEYS[1], '[' .. prefix, '[' .. prefix .. string.char(255), 'LIMIT', 0, ARGV[1])
            for _, entry in ipairs(entries) do table.insert(result, entry) end
        end
        return result
        "#,
        [key(device)], args,
    ).await?;
    members.sort_unstable_by(|a, b| fields(a).cmp(&fields(b)));
    members.truncate(WINDOW);
    Ok(Window { device, members })
}

#[cfg(test)]
pub(crate) async fn verify_window(redis: &RedisService) {
    let now = chrono::Utc::now().naive_utc();
    let members: Vec<_> = (0..40)
        .map(|rank| {
            member(
                "local",
                1 + (rank % 2) as u64,
                -rank,
                now,
                i64::from(rank) + 1,
                1,
            )
        })
        .chain([member("cloud", 1, 100, now, 501, 1)])
        .collect();
    insert(redis, 42, &members).await.unwrap();
    let other = [member("local", 1, 100, now, 500, 1)];
    insert(redis, 43, &other).await.unwrap();
    let old = window(Some(redis), 42, "local", 1).await.unwrap();
    assert_eq!(
        old.executions().map(|(id, _)| id).collect::<Vec<_>>(),
        (1..16).step_by(2).collect::<Vec<_>>()
    );
    let current = window(Some(redis), 42, "local", 2).await.unwrap();
    assert_eq!(
        current.executions().map(|(id, _)| id).collect::<Vec<_>>(),
        (1..=8).collect::<Vec<_>>()
    );
    current
        .discard(Some(redis), &(1..=8).collect::<Vec<_>>())
        .await;
    let next = window(Some(redis), 42, "local", 2).await.unwrap();
    assert_eq!(
        next.executions().map(|(id, _)| id).collect::<Vec<_>>(),
        (9..=16).collect::<Vec<_>>()
    );
    remove(redis, 42, &members).await.unwrap();
    remove(redis, 43, &other).await.unwrap();
}
