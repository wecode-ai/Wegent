//! Device-independent installation leases and their shared parent CAS.

use super::*;
use serde_json::Value;
use std::collections::HashMap;

#[derive(FromMysqlRow)]
struct InstallationIdentity {
    id: i64,
    name: String,
}

#[derive(FromMysqlRow)]
struct LeasedInstallation {
    id: Option<i64>,
    name: Option<String>,
    json: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginRevision {
    pub(super) id: i64,
    pub(super) name: String,
    pub(super) revision: i64,
}

pub(crate) fn installation_write_revision(document: &Value) -> MysqlResult<i64> {
    if !document.is_object() || document.get("spec").is_some_and(|spec| !spec.is_object()) {
        return Err(coordination_error("plugin_write_conflict"));
    }
    match document.pointer("/spec/writeRevision") {
        None => Ok(0),
        Some(value) => value
            .as_i64()
            .filter(|value| *value >= 0 && *value < i64::MAX)
            .ok_or_else(|| coordination_error("plugin_write_conflict")),
    }
}

impl<'a, R: Redis> PluginWriteLease<'a, R> {
    /// Keep a read-only history scan alive without extending installation writers.
    pub(crate) async fn renew_background(&mut self) -> MysqlResult<()> {
        if self.name != "@builtin-history" || !self.additional.is_empty() {
            return Err(coordination_error("plugin_write_conflict"));
        }
        if Instant::now() >= self.deadline {
            return Err(coordination_error("plugin_write_lease_lost"));
        }
        let ttl = OPERATION_BUDGET.as_millis().to_string();
        let renewed = tokio::time::timeout_at(
            self.deadline,
            self.redis.eval::<_, _, _, i64>(
                "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end",
                [self.key.as_str()],
                [self.token.as_str(), ttl.as_str()],
            ),
        )
        .await
        .map_err(|_| coordination_error("plugin_write_lease_lost"))?
        .map_err(|_| coordination_error("plugin_write_unavailable"))?;
        if renewed != 1 {
            return Err(coordination_error("plugin_write_lease_lost"));
        }
        self.deadline = Instant::now() + OPERATION_BUDGET;
        Ok(())
    }

    pub async fn acquire_names(
        redis: Option<&'a R>,
        user_id: i64,
        names: Vec<String>,
    ) -> MysqlResult<Self> {
        Self::acquire_names_wait(redis, user_id, names, ACQUIRE_WAIT).await
    }

    pub async fn acquire_names_wait(
        redis: Option<&'a R>,
        user_id: i64,
        names: Vec<String>,
        wait: Duration,
    ) -> MysqlResult<Self> {
        let deadline = Instant::now()
            + if names.len() > 1 {
                OPERATION_BUDGET
            } else if wait.is_zero() {
                Duration::from_secs(1)
            } else {
                wait
            };
        Self::acquire_names_until(redis, user_id, names, wait, deadline).await
    }

    /// Stop acquiring new keys at the shared deadline, then drain owned leases.
    pub(super) async fn acquire_names_until(
        redis: Option<&'a R>,
        user_id: i64,
        names: Vec<String>,
        wait: Duration,
        deadline: Instant,
    ) -> MysqlResult<Self> {
        let wait_deadline = (!wait.is_zero()).then(|| (Instant::now() + wait).min(deadline));
        Self::acquire_names_in_window(redis, user_id, names, wait_deadline, deadline).await
    }

    async fn acquire_names_in_window(
        redis: Option<&'a R>,
        user_id: i64,
        mut names: Vec<String>,
        wait_deadline: Option<Instant>,
        deadline: Instant,
    ) -> MysqlResult<Self> {
        let redis = redis.ok_or_else(|| coordination_error("plugin_write_unavailable"))?;
        normalize_names(&mut names);
        let wait_deadline = wait_deadline.filter(|_| names.len() == 1);
        let mut acquired: Option<Self> = None;
        for name in names {
            let outcome = async {
                let mut random = [0u8; 16];
                getrandom::getrandom(&mut random)
                    .map_err(|_| coordination_error("plugin_write_unavailable"))?;
                let token = random.iter().map(|byte| format!("{byte:02x}")).collect();
                let attempt_deadline = wait_deadline
                    .unwrap_or_else(|| (Instant::now() + Duration::from_secs(1)).min(deadline));
                Self::acquire_named_token(
                    redis,
                    user_id,
                    &name,
                    token,
                    attempt_deadline,
                    wait_deadline.is_none(),
                )
                .await
            }
            .await;
            match outcome {
                Ok(lease) => {
                    if let Some(group) = acquired.as_mut() {
                        group.additional.push((lease.key, lease.token));
                    } else {
                        acquired = Some(lease);
                    }
                }
                Err(error) => {
                    if let Some(group) = acquired {
                        group.release().await;
                    }
                    return Err(error);
                }
            }
        }
        acquired.ok_or_else(|| coordination_error("plugin_write_conflict"))
    }

    pub(crate) fn include(&mut self, other: Self) {
        self.deadline = self.deadline.min(other.deadline);
        self.additional.push((other.key, other.token));
        self.additional.extend(other.additional);
        match (&mut self.installations, other.installations) {
            (Some(owned), Some(more)) => {
                owned.extend(more);
                owned.sort();
                owned.dedup();
            }
            _ => self.installations = None,
        }
    }

    pub(crate) fn for_installations(mut self, ids: Vec<i64>) -> Self {
        self.installations = Some(ids);
        self
    }

    pub(crate) fn installation_ids(&self) -> Option<&[i64]> {
        self.installations.as_deref()
    }

    pub(crate) fn owns_installation(&self, id: i64) -> bool {
        self.installations
            .as_ref()
            .is_none_or(|ids| ids.contains(&id))
    }

    pub async fn acquire_installed<M: Mysql>(
        mysql: &M,
        redis: Option<&'a R>,
        user_id: i64,
        ids: Option<&[i64]>,
    ) -> MysqlResult<Self> {
        let started = Instant::now();
        let (names, ids) = mysql
            .with_transaction(async |tx| installation_scope(tx, user_id, ids).await)
            .await
            .inspect_err(|error| {
                log_write_stage_error(
                    error,
                    user_id,
                    "installation_acquire",
                    "scope_mysql",
                    started,
                    None,
                );
            })?;
        let started = Instant::now();
        Ok(Self::acquire_names(redis, user_id, names)
            .await
            .inspect_err(|error| {
                log_write_stage_error(
                    error,
                    user_id,
                    "installation_acquire",
                    "redis_group",
                    started,
                    None,
                );
            })?
            .for_installations(ids))
    }

    pub(crate) async fn acquire_installed_on<T: MysqlTransaction>(
        tx: &mut T,
        redis: Option<&'a R>,
        user_id: i64,
        ids: &[i64],
    ) -> MysqlResult<Self> {
        let (names, ids) = installation_scope(tx, user_id, Some(ids)).await?;
        Ok(Self::acquire_names(redis, user_id, names)
            .await?
            .for_installations(ids))
    }

    /// Local receipts share one request deadline across all installation IDs.
    pub(crate) async fn acquire_installed_until<M: Mysql>(
        mysql: &M,
        redis: Option<&'a R>,
        user_id: i64,
        ids: Option<&[i64]>,
        deadline: Instant,
    ) -> MysqlResult<Self> {
        let single_installation = matches!(ids, Some([_]));
        let started = Instant::now();
        let (names, ids) = tokio::time::timeout_at(
            deadline,
            mysql.with_transaction(async |tx| installation_scope(tx, user_id, ids).await),
        )
        .await
        .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))
        .inspect_err(|error| {
            log_write_stage_error(
                error,
                user_id,
                "installation_acquire",
                "scope_mysql",
                started,
                Some(deadline),
            );
        })?;
        let started = Instant::now();
        let lease = if single_installation {
            Self::acquire_receipt_names_until(redis, user_id, names, deadline).await
        } else {
            Self::acquire_names_until(redis, user_id, names, ACQUIRE_WAIT, deadline).await
        }
        .inspect_err(|error| {
            log_write_stage_error(
                error,
                user_id,
                "installation_acquire",
                "redis_group",
                started,
                Some(deadline),
            );
        })?;
        Ok(lease.for_installations(ids))
    }

    pub(in crate::plugins_installed) async fn acquire_receipt_names_until(
        redis: Option<&'a R>,
        user_id: i64,
        names: Vec<String>,
        deadline: Instant,
    ) -> MysqlResult<Self> {
        let wait_deadline = (Instant::now() + ACQUIRE_WAIT).min(deadline);
        let result =
            Self::acquire_names_in_window(redis, user_id, names, Some(wait_deadline), deadline)
                .await;
        if wait_deadline == deadline
            && result.as_ref().err().and_then(plugin_write_error_code) == Some("plugin_write_busy")
        {
            // Redis polling stops before the deadline when another SET would
            // overshoot it. Do not start another MySQL scope lookup in that gap.
            tokio::time::sleep_until(deadline).await;
        }
        result
    }

    pub async fn read_plugin_revisions<T: MysqlTransaction>(
        &self,
        tx: &mut T,
    ) -> MysqlResult<Vec<PluginRevision>> {
        let prefix = format!("wegent:plugin-write:{}:", self.user_id);
        let mut names = Vec::new();
        for key in std::iter::once(&self.key).chain(self.additional.iter().map(|(key, _)| key)) {
            let name = key
                .strip_prefix(&prefix)
                .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
            if matches!(name, "@account-policy" | "@sync-init" | "@empty") {
                continue;
            }
            names.push(name);
        }
        let mut revisions = Vec::new();
        let mut scope = self
            .installations
            .as_ref()
            .map(|ids| ids.iter().map(|&id| (id, false)).collect::<HashMap<_, _>>());
        // Keep each derived name list small enough for the MySQL 5.7 parser.
        for names in names.chunks(256) {
            let requested = (0..names.len())
                .map(|position| format!("SELECT {position} AS position, ? AS name"))
                .collect::<Vec<_>>()
                .join(" UNION ALL ");
            let args: Vec<String> = names
                .iter()
                .map(|name| (*name).to_owned())
                .chain(std::iter::once(self.user_id.to_string()))
                .collect();
            // The left join retains missing names and compares names using MySQL
            // collation, including aliases that differ only in case.
            let rows: Vec<LeasedInstallation> = tx
                .fetch_all(
                    format!(
                        "SELECT kinds.id,kinds.name,kinds.json FROM ({requested}) AS requested
                  LEFT JOIN kinds ON kinds.name=requested.name AND kinds.user_id=?
                    AND kinds.kind='InstalledPlugin' AND kinds.namespace='default'
                  ORDER BY requested.position,kinds.id"
                    ),
                    args,
                )
                .await?;
            for row in rows {
                let (Some(id), Some(name), Some(json)) = (row.id, row.name, row.json) else {
                    return Err(coordination_error("plugin_write_conflict"));
                };
                if let Some(scope) = &mut scope {
                    let Some(seen) = scope.get_mut(&id) else {
                        continue;
                    };
                    if std::mem::replace(seen, true) {
                        return Err(coordination_error("plugin_write_conflict"));
                    }
                }
                revisions.push(PluginRevision {
                    id,
                    name,
                    revision: installation_write_revision(&json)?,
                });
            }
        }
        if self
            .installations
            .as_ref()
            .is_some_and(|ids| ids.len() != revisions.len())
        {
            return Err(coordination_error("plugin_write_conflict"));
        }
        self.verify_owned().await?;
        Ok(revisions)
    }

    pub async fn commit_plugin_revisions<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        revisions: Vec<PluginRevision>,
    ) -> MysqlResult<()> {
        self.verify_owned().await?;
        for expected in revisions {
            let (current_name,): (String,) = tx.fetch_optional(
                "SELECT name FROM kinds WHERE id=? AND user_id=? AND kind='InstalledPlugin' AND namespace='default'", (expected.id, self.user_id),
            ).await?.ok_or_else(|| coordination_error("plugin_write_conflict"))?;
            self.commit_plugin_revision(tx, expected, &current_name)
                .await?;
        }
        Ok(())
    }

    pub(super) async fn commit_plugin_revision<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        expected: PluginRevision,
        current_name: &str,
    ) -> MysqlResult<()> {
        self.verify_owned().await?;
        let updated = tx.execute(
                "UPDATE kinds SET json=JSON_SET(json,'$.spec.writeRevision',?),updated_at=NOW() WHERE id=? AND user_id=? AND kind='InstalledPlugin' AND namespace='default' AND name=? AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.writeRevision')) AS SIGNED),0)=?",
                (expected.revision+1, expected.id, self.user_id, current_name, expected.revision),
            ).await?;
        if updated.rows_affected != 1 {
            return Err(coordination_error("plugin_write_conflict"));
        }
        Ok(())
    }
}

pub(super) fn normalize_names(names: &mut Vec<String>) {
    names.sort();
    names.dedup();
    if names.is_empty() {
        names.push("@empty".to_owned());
    }
}

pub(super) async fn installation_scope<T: MysqlTransaction>(
    tx: &mut T,
    user_id: i64,
    ids: Option<&[i64]>,
) -> MysqlResult<(Vec<String>, Vec<i64>)> {
    const QUERY: &str = "SELECT id,name FROM kinds WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default'";
    let rows: Vec<InstallationIdentity> = if let Some(ids) = ids {
        let mut ids = ids.to_vec();
        ids.sort_unstable();
        ids.dedup();
        let mut rows = Vec::new();
        for ids in ids.chunks(1024) {
            let markers = std::iter::repeat_n("?", ids.len())
                .collect::<Vec<_>>()
                .join(",");
            let args: Vec<i64> = std::iter::once(user_id)
                .chain(ids.iter().copied())
                .collect();
            rows.extend(
                tx.fetch_all::<_, _, InstallationIdentity>(
                    format!("{QUERY} AND id IN ({markers})"),
                    args,
                )
                .await?,
            );
        }
        rows
    } else {
        tx.fetch_all(QUERY, (user_id,)).await?
    };
    Ok(rows.into_iter().map(|row| (row.name, row.id)).unzip())
}
