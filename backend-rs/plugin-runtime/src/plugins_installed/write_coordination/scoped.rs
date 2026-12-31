//! Device-independent installation leases and their shared parent CAS.

use super::*;
use serde_json::Value;

/// `select(Kind.id, Kind.json)` of `plugin_write_revision.read_plugin_revisions`.
#[derive(FromMysqlRow)]
struct InstallationRevision {
    id: i64,
    json: Value,
}

#[derive(FromMysqlRow)]
struct InstallationIdentity {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_name")]
    name: String,
}

#[derive(FromMysqlRow)]
struct ScopedRevision {
    id: i64,
    name: String,
    // MySQL may mark the JSON_UNQUOTE projection as a binary LONG_BLOB.
    write_revision: Vec<u8>,
}

#[derive(FromMysqlRow)]
struct InstallationName {
    #[mysql(rename = "kinds_name")]
    name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginRevision {
    pub(in crate::plugins_installed) id: i64,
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
                [self.key.as_deref().ok_or_else(|| coordination_error("plugin_write_lease_lost"))?],
                [self.token.as_deref().ok_or_else(|| coordination_error("plugin_write_lease_lost"))?, ttl.as_str()],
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
    pub(in crate::plugins_installed) async fn acquire_names_until(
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
            let attempt_deadline = wait_deadline
                .unwrap_or_else(|| (Instant::now() + Duration::from_secs(1)).min(deadline));
            let outcome = Self::acquire_single(
                redis,
                user_id,
                &name,
                wait_deadline.is_none(),
                attempt_deadline,
            )
            .await;
            match outcome {
                Ok(lease) => match acquired.as_mut() {
                    Some(group) => group.include(lease),
                    None => acquired = Some(lease),
                },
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

    /// One `_acquire_plugin_write_lock` step without its revision read.
    async fn acquire_single(
        redis: &'a R,
        user_id: i64,
        name: &str,
        one_attempt: bool,
        deadline: Instant,
    ) -> MysqlResult<Self> {
        let mut random = [0u8; 16];
        getrandom::getrandom(&mut random)
            .map_err(|_| coordination_error("plugin_write_unavailable"))?;
        let token = random.iter().map(|byte| format!("{byte:02x}")).collect();
        Self::acquire_named_token(redis, user_id, name, token, deadline, one_attempt).await
    }

    pub(crate) fn include(&mut self, mut other: Self) {
        self.deadline = self.deadline.min(other.deadline);
        match (other.key.take(), other.token.take()) {
            (Some(key), Some(token)) if self.key.is_none() => {
                self.key = Some(key);
                self.token = Some(token);
            }
            (Some(key), Some(token)) => self.additional.push((key, token)),
            _ => {}
        }
        self.additional.append(&mut other.additional);
        match (&mut self.installations, other.installations) {
            (Some(owned), Some(more)) => {
                owned.extend(more);
                owned.sort();
                owned.dedup();
            }
            _ => self.installations = None,
        }
    }

    /// A lease-less scope: the source `acquire_plugin_write_locks` returns
    /// without a Redis key when the account has no installations in scope.
    fn unleased(redis: &'a R, user_id: i64) -> Self {
        let deadline = Instant::now() + OPERATION_BUDGET;
        Self {
            redis,
            key: None,
            token: None,
            user_id,
            name: String::new(),
            additional: Vec::new(),
            installations: Some(Vec::new()),
            scoped_names: Vec::new(),
            verify_timing: None,
            deadline,
        }
    }

    pub(crate) fn for_installations(mut self, ids: Vec<i64>) -> Self {
        self.installations = Some(ids);
        self
    }

    pub(crate) fn installation_ids(&self) -> Option<&[i64]> {
        self.installations.as_deref()
    }

    pub(in crate::plugins_installed) fn owns_name(&self, name: &str) -> bool {
        self.name == name && self.key.is_some()
    }

    pub(crate) fn owns_installation(&self, id: i64) -> bool {
        self.installations.as_ref().is_none_or(|ids| {
            if self.scoped_names.is_empty() {
                ids.contains(&id)
            } else {
                ids.binary_search(&id).is_ok()
            }
        })
    }

    /// Convenience wrapper for callers (and public compatibility tests) that do
    /// not already hold a transaction. Request paths acquire in their session.
    #[allow(dead_code)]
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
        Self::acquire_installed_in(tx, redis, user_id, Some(ids)).await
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
        let (names, ids) = installation_scope_until(mysql, user_id, ids, deadline).await?;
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

    pub(in crate::plugins_installed) async fn install_revisions<T: MysqlTransaction>(
        &self,
        tx: &mut T,
    ) -> MysqlResult<Vec<PluginRevision>> {
        read_named_revisions(tx, self.user_id, &self.name, &None, true).await
    }

    pub async fn read_plugin_revisions<T: MysqlTransaction>(
        &self,
        tx: &mut T,
    ) -> MysqlResult<Vec<PluginRevision>> {
        if !self.scoped_names.is_empty() {
            // READ COMMITTED: refresh the version after policy initialization
            // and on replay. Only the identities are stable across these reads.
            let mut revisions = Vec::with_capacity(self.scoped_names.len());
            self.visit_scoped_revisions(tx, |row| revisions.push(row))
                .await?;
            // Preserve the lease order for CAS writes and replay comparisons.
            revisions.sort_unstable_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
            self.verify_owned().await?;
            return Ok(revisions);
        }
        let prefix = format!("wegent:plugin-write:{}:", self.user_id);
        let mut revisions = Vec::new();
        for key in self
            .key
            .iter()
            .chain(self.additional.iter().map(|(key, _)| key))
        {
            let name = key
                .strip_prefix(&prefix)
                .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
            if is_coordination_key(name) {
                continue;
            }
            revisions
                .extend(read_revisions_for(tx, self.user_id, name, &self.installations).await?);
        }
        check_revision_count(&self.installations, &revisions)?;
        self.verify_owned().await?;
        Ok(revisions)
    }

    pub async fn commit_plugin_revisions<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        revisions: Vec<PluginRevision>,
    ) -> MysqlResult<()> {
        self.verify_owned().await?;
        // All revision CAS writes share one transaction. Fence the entire batch
        // before and after the writes so a lost lease rolls back every row
        // without reading every Redis token again for each installation.
        for expected in &revisions {
            self.advance_plugin_revision(tx, expected).await?;
        }
        if !revisions.is_empty() {
            self.verify_owned().await?;
        }
        Ok(())
    }

    pub(in crate::plugins_installed) async fn commit_plugin_revision<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        expected: &PluginRevision,
    ) -> MysqlResult<()> {
        self.verify_owned().await?;
        self.advance_plugin_revision(tx, expected).await
    }

    /// `advance_plugin_revision`: the write-revision CAS without a lease read.
    pub(in crate::plugins_installed) async fn advance_plugin_revision<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        expected: &PluginRevision,
    ) -> MysqlResult<()> {
        let statement = format!(
            "UPDATE kinds SET json=json_set(kinds.json, '$.spec.writeRevision', {}), \
             updated_at=now() WHERE kinds.id = {} AND kinds.user_id = {} AND \
             kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.name = {} \
             AND coalesce(CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\\\"spec\\\"'), \
             '$.\\\"writeRevision\\\"') WHEN 'null' THEN NULL ELSE \
             CAST(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\\\"spec\\\"'), \
             '$.\\\"writeRevision\\\"') AS SIGNED INTEGER) END, 0) = {}",
            expected.revision + 1,
            expected.id,
            self.user_id,
            crate::plugins_installed::sql_text::quote(&expected.name),
            expected.revision
        );
        let updated = tx.execute(statement, ()).await?;
        if updated.rows_affected != 1 {
            return Err(coordination_error("plugin_write_conflict"));
        }
        Ok(())
    }
    /// Read identities once, then check the whole scope after acquiring its keys.
    pub(crate) async fn acquire_installed_in<T: MysqlTransaction>(
        tx: &mut T,
        redis: Option<&'a R>,
        user_id: i64,
        ids: Option<&[i64]>,
    ) -> MysqlResult<Self> {
        let (names, scoped) = installation_scope(tx, user_id, ids).await?;
        Self::acquire_scoped(tx, redis, user_id, names, scoped).await
    }

    async fn acquire_scoped<T: MysqlTransaction>(
        tx: &mut T,
        redis: Option<&'a R>,
        user_id: i64,
        names: Vec<String>,
        scoped: Vec<i64>,
    ) -> MysqlResult<Self> {
        let redis = redis.ok_or_else(|| coordination_error("plugin_write_unavailable"))?;
        if names.is_empty() {
            return Ok(Self::unleased(redis, user_id));
        }
        let scoped_names = names.clone();
        let mut lease = Self::acquire_names_until(
            Some(redis),
            user_id,
            names,
            ACQUIRE_WAIT,
            Instant::now() + OPERATION_BUDGET,
        )
        .await?
        .for_installations(scoped);
        lease.scoped_names = scoped_names;
        if let Err(error) = async {
            lease.verify_owned().await?;
            lease.visit_scoped_revisions(tx, |_| {}).await?;
            lease.verify_owned().await
        }
        .await
        {
            lease.release().await;
            return Err(error);
        }
        Ok(lease)
    }

    async fn visit_scoped_revisions<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        mut visit: impl FnMut(PluginRevision) + Send,
    ) -> MysqlResult<()> {
        let conflict = || coordination_error("plugin_write_conflict");
        let ids = self.installation_ids().ok_or_else(conflict)?;
        if ids.len() != self.scoped_names.len() {
            return Err(conflict());
        }
        for (ids, names) in ids
            .chunks(SCOPE_BATCH_SIZE)
            .zip(self.scoped_names.chunks(SCOPE_BATCH_SIZE))
        {
            let mut rows: Vec<ScopedRevision> = tx
                .fetch_all(scoped_revision_query(self.user_id, ids), ())
                .await?;
            if rows.len() != ids.len() {
                return Err(conflict());
            }
            rows.sort_unstable_by_key(|row| row.id);
            for ((id, name), row) in ids.iter().zip(names).zip(rows) {
                // Lease keys use exact bytes, even with case-insensitive MySQL collations.
                if row.id != *id || row.name != *name || is_coordination_key(name) {
                    return Err(conflict());
                }
                let revision = std::str::from_utf8(&row.write_revision)
                    .ok()
                    .and_then(|text| text.parse::<i64>().ok())
                    .filter(|value| (0..i64::MAX).contains(value))
                    .ok_or_else(conflict)?;
                visit(PluginRevision {
                    id: row.id,
                    name: row.name,
                    revision,
                });
            }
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

fn is_coordination_key(name: &str) -> bool {
    matches!(name, "@account-policy" | "@sync-init" | "@empty")
}

const SCOPE_BATCH_SIZE: usize = 1024;

fn id_list(ids: &[i64]) -> String {
    ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",")
}

// Mirror installation_write_revision without transferring the entire document.
// Missing fields default to zero. Explicit JSON null and malformed documents
// must fail validation. Parse the integer as text to avoid signed cast overflow.
fn scoped_revision_query(user_id: i64, ids: &[i64]) -> String {
    format!(
        "SELECT kinds.id, kinds.name, CASE WHEN JSON_TYPE(kinds.json) = 'OBJECT' AND \
         COALESCE(JSON_TYPE(JSON_EXTRACT(kinds.json,'$.spec')) = 'OBJECT',true) AND \
         COALESCE(JSON_TYPE(JSON_EXTRACT(kinds.json,'$.spec.writeRevision')) IN ('INTEGER','UNSIGNED INTEGER'),true) \
         THEN COALESCE(JSON_UNQUOTE(JSON_EXTRACT(kinds.json,'$.spec.writeRevision')),'0') \
         ELSE '-1' END AS write_revision FROM kinds WHERE kinds.user_id = {user_id} AND \
         kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.id IN ({})",
        id_list(ids)
    )
}

pub(in crate::plugins_installed) async fn installation_scope<T: MysqlTransaction>(
    tx: &mut T,
    user_id: i64,
    ids: Option<&[i64]>,
) -> MysqlResult<(Vec<String>, Vec<i64>)> {
    let ids_query = format!(
        "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name FROM kinds WHERE kinds.user_id = {user_id} AND \
         kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default'"
    );
    let mut rows: Vec<InstallationIdentity> = if let Some(ids) = ids {
        let mut ids = ids.to_vec();
        ids.sort_unstable();
        ids.dedup();
        let mut rows = Vec::new();
        for ids in ids.chunks(SCOPE_BATCH_SIZE) {
            let markers = id_list(ids);
            rows.extend(
                tx.fetch_all::<_, _, InstallationIdentity>(
                    format!("{ids_query} AND kinds.id IN ({markers})"),
                    (),
                )
                .await?,
            );
        }
        rows
    } else {
        tx.fetch_all(ids_query, ()).await?
    };
    rows.sort_unstable_by_key(|row| row.id);
    Ok(rows.into_iter().map(|row| (row.name, row.id)).unzip())
}

/// `installed_write_name`: one installation's name by its exact identity.
///
/// The source raises `HTTPException(404, "Installed plugin not found")` when
/// the row vanished between the scope read and the name read.
pub(in crate::plugins_installed) async fn installed_write_name<T: MysqlTransaction>(
    tx: &mut T,
    user_id: i64,
    installed_id: i64,
) -> MysqlResult<String> {
    let statement = format!(
        "SELECT kinds.name AS kinds_name FROM kinds WHERE kinds.id = {installed_id} AND \
         kinds.user_id = {user_id} AND kinds.kind = 'InstalledPlugin' AND \
         kinds.namespace = 'default'"
    );
    let row: Option<InstallationName> = tx.fetch_optional(statement, ()).await?;
    row.map(|row| row.name)
        .ok_or_else(|| coordination_error("installed_plugin_not_found"))
}

/// `read_plugin_revisions(db, user_id, name)`: the `select(Kind.id, Kind.json)`
/// rows for one leased identity, deduplicated by row id as the source dict is.
pub(super) async fn read_revisions_for<T: MysqlTransaction>(
    tx: &mut T,
    user_id: i64,
    name: &str,
    owned: &Option<Vec<i64>>,
) -> MysqlResult<Vec<PluginRevision>> {
    read_named_revisions(tx, user_id, name, owned, false).await
}

/// The parent row does not exist yet during first installation.
async fn read_named_revisions<T: MysqlTransaction>(
    tx: &mut T,
    user_id: i64,
    name: &str,
    owned: &Option<Vec<i64>>,
    allow_missing: bool,
) -> MysqlResult<Vec<PluginRevision>> {
    let statement = format!(
        "SELECT kinds.id, kinds.json FROM kinds WHERE kinds.user_id = {user_id} AND \
         kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.name = {}",
        crate::plugins_installed::sql_text::quote(name)
    );
    let rows: Vec<InstallationRevision> = tx.fetch_all(statement, ()).await?;
    if !allow_missing && rows.is_empty() {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let mut revisions = Vec::with_capacity(rows.len());
    for row in rows {
        if owned.as_ref().is_some_and(|ids| !ids.contains(&row.id)) {
            continue;
        }
        if revisions
            .iter()
            .any(|prior: &PluginRevision| prior.id == row.id)
        {
            continue;
        }
        revisions.push(PluginRevision {
            id: row.id,
            name: name.to_string(),
            revision: installation_write_revision(&row.json)?,
        });
    }
    Ok(revisions)
}

/// The lease keeps one revision per scoped installation.
pub(super) fn check_revision_count(
    installations: &Option<Vec<i64>>,
    revisions: &[PluginRevision],
) -> MysqlResult<()> {
    if installations
        .as_ref()
        .is_some_and(|ids| ids.len() != revisions.len())
    {
        return Err(coordination_error("plugin_write_conflict"));
    }
    Ok(())
}

async fn installation_scope_until<M: Mysql>(
    mysql: &M,
    user_id: i64,
    ids: Option<&[i64]>,
    deadline: Instant,
) -> MysqlResult<(Vec<String>, Vec<i64>)> {
    let started = Instant::now();
    tokio::time::timeout_at(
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
    })
}

// One poll window per installation write. Ownership alternates between the
// scheduler and its tracked attempt. No guard or acquired lease spans a delay.
#[derive(Default)]
pub(in crate::plugins_installed) struct BatchLeasePoll(std::sync::Mutex<Option<PendingLease>>);

pub(super) struct PendingLease {
    pub(super) name: String,
    pub(super) ids: Vec<i64>,
    pub(super) until: Instant,
}

impl BatchLeasePoll {
    pub(in crate::plugins_installed) fn next_poll(&self) -> Option<Instant> {
        let pending = self.0.lock().expect("exclusive batch poll");
        pending
            .as_ref()
            .map(|poll| (Instant::now() + ACQUIRE_RETRY).min(poll.until))
    }

    pub(in crate::plugins_installed) async fn acquire<'a, M: Mysql, R: Redis>(
        &self,
        mysql: &M,
        redis: Option<&'a R>,
        user_id: i64,
        ids: &[i64],
        deadline: Instant,
    ) -> MysqlResult<PluginWriteLease<'a, R>> {
        let pending = self.0.lock().expect("exclusive batch poll").take();
        let poll = if let Some(poll) = pending {
            if Instant::now() >= poll.until {
                return Err(coordination_error("plugin_write_busy"));
            }
            poll
        } else {
            let (mut names, ids) =
                installation_scope_until(mysql, user_id, Some(ids), deadline).await?;
            normalize_names(&mut names);
            if names.len() > 1 {
                return PluginWriteLease::acquire_names_until(
                    redis,
                    user_id,
                    names,
                    Duration::ZERO,
                    deadline,
                )
                .await
                .map(|lease| lease.for_installations(ids));
            }
            PendingLease {
                name: names.pop().expect("normalized scope has a name"),
                ids,
                until: (Instant::now() + ACQUIRE_WAIT).min(deadline),
            }
        };
        self.poll_single(redis, user_id, poll).await
    }

    pub(super) async fn poll_single<'a, R: Redis>(
        &self,
        redis: Option<&'a R>,
        user_id: i64,
        poll: PendingLease,
    ) -> MysqlResult<PluginWriteLease<'a, R>> {
        // Reuse the same scope as the blocking Redis loop. Once acquired,
        // read_plugin_revisions rechecks the name and IDs inside the transaction.
        let redis = redis.ok_or_else(|| coordination_error("plugin_write_unavailable"))?;
        match PluginWriteLease::acquire_single(redis, user_id, &poll.name, true, poll.until).await {
            Ok(lease) => Ok(lease.for_installations(poll.ids)),
            Err(error) => {
                if plugin_write_error_code(&error) == Some("plugin_write_busy")
                    && Instant::now() < poll.until
                {
                    *self.0.lock().expect("exclusive batch poll") = Some(poll);
                }
                Err(error)
            }
        }
    }
}
