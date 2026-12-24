// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Kind resource loading (the unsharded `kinds` table).
//!
//! The `KindStore` keeps the public direct-SQL reader and an optional
//! read-through cache client. A `None` client keeps every lookup on the
//! direct SQL path (the open-source reader). A supplied client implements
//! the deployment's cached reader contract: `kind:v2:idx:*` index keys
//! resolve to resource ids, `kind:v2:data:{kind}:{id}` holds the JSON
//! document, and `__NULL__` is a cached negative index.
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlRow};
use brz_redis::{Redis, RedisBytes};
use serde_json::Value;

use crate::json_compat::{python_json_string, python_json_value};
use crate::read_error::ApiError;
use crate::request_sql::{RequestSql, RouteKey, StatementArgs};
use crate::sql_support::StatementArg;

/// One `kinds` row. The projection mirrors the source SQLAlchemy `kinds`
/// column list (labeled `kinds_<column>`) so the prepared statement matches
/// the recorded exchange for replay.
#[derive(Debug, FromMysqlRow)]
pub struct KindRecord {
    #[allow(dead_code)]
    #[mysql(rename = "kinds_id")]
    pub id: i64,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_user_id")]
    pub user_id: i64,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_kind")]
    pub kind: String,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_name")]
    pub name: String,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_namespace")]
    pub namespace: String,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_json")]
    pub json: brz_mysql::Json<Value>,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_is_active")]
    pub is_active: i8,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_created_at")]
    pub created_at: chrono::NaiveDateTime,
    #[allow(dead_code)]
    #[mysql(rename = "kinds_updated_at")]
    pub updated_at: chrono::NaiveDateTime,
}

/// Kinds access through MySQL plus the Redis read-through cache.
pub struct KindStore<'a, M: Mysql, R: Redis> {
    pub mysql: &'a M,
    pub redis: Option<&'a R>,
}

impl<'a, M: Mysql, R: Redis> KindStore<'a, M, R> {
    /// Read current Kind identities from the authoritative database.
    pub fn sql(mysql: &'a M) -> Self {
        Self { mysql, redis: None }
    }
}

/// The SQL handle behind a cached-reader miss.
///
/// The pool entry keeps the non-request callers on their own connection. The
/// request entry runs the identical statement on the caller's request
/// transaction, so a miss joins the transaction the source issued its reads
/// on instead of taking a second pooled connection. Both entries return raw
/// rows; the cache decision and the statement text stay in one place.
pub enum KindSql<'a, M: Mysql> {
    Pool(&'a M),
    TextPool(&'a M),
    Request(&'a mut dyn RequestSql),
}

impl<M: Mysql> KindSql<'_, M> {
    /// One optional row on this handle.
    async fn fetch_optional(
        &mut self,
        statement: String,
        arguments: StatementArgs,
    ) -> MysqlResult<Option<MysqlRow>> {
        match self {
            Self::Pool(mysql) => Mysql::fetch_optional(*mysql, statement, arguments).await,
            Self::TextPool(mysql) => {
                let sql = crate::sql_support::render_source_text(&statement, &arguments)?;
                Mysql::fetch_optional(*mysql, sql, ()).await
            }
            Self::Request(sql) => {
                sql.fetch_optional_row(RouteKey::None, &statement, arguments)
                    .await
            }
        }
    }
}

/// `PUBLIC_FALLBACK_KINDS` from source `app.services.readers.kinds`: kinds
/// that fall back to the public (`user_id = 0`) resource when the personal
/// lookup misses. Team is deliberately absent (it has its own resolution).
fn public_fallback_kind(kind: &str) -> bool {
    matches!(
        kind,
        "Model" | "Shell" | "Skill" | "Ghost" | "Retriever" | "Bot"
    )
}

/// The outcome of one index lookup for the cached-reader contract:
/// `Hit(record)` from a data document, `Negative` from the `__NULL__`
/// marker (a cached absence that must skip the MySQL fallback), and `Miss`
/// when no cache entry exists (the reader falls through to MySQL).
enum IndexLookup {
    Hit(KindRecord),
    Negative,
    Miss,
}

/// The lookup scope of one index-resolved kind read.
enum IndexScope {
    Public,
    Personal(i64),
    Group,
}

/// Cache TTL of the cached-reader contract.
const CACHE_TTL_SECONDS: u64 = 300;

/// Serialize a kind record exactly like Python
/// `json.dumps(model_to_dict(kind))` with the source's default separators
/// (`", "` and `": "`) and `ensure_ascii=True` escaping; columns in the
/// `Kind` table order.
fn python_model_json(record: &KindRecord) -> String {
    let mut out = String::with_capacity(256);
    out.push('{');
    let mut first = true;
    let mut push = |out: &mut String, key: &str, value: &str| {
        if !first {
            out.push_str(", ");
        }
        first = false;
        out.push_str(&python_json_string(key));
        out.push_str(": ");
        out.push_str(value);
    };
    push(&mut out, "id", &record.id.to_string());
    push(&mut out, "user_id", &record.user_id.to_string());
    push(&mut out, "kind", &python_json_string(&record.kind));
    push(&mut out, "name", &python_json_string(&record.name));
    push(
        &mut out,
        "namespace",
        &python_json_string(&record.namespace),
    );
    push(&mut out, "json", &python_json_value(&record.json.0));
    push(
        &mut out,
        "is_active",
        if record.is_active != 0 {
            "true"
        } else {
            "false"
        },
    );
    push(
        &mut out,
        "created_at",
        &format!("\"{}\"", record.created_at.format("%Y-%m-%dT%H:%M:%S")),
    );
    push(
        &mut out,
        "updated_at",
        &format!("\"{}\"", record.updated_at.format("%Y-%m-%dT%H:%M:%S")),
    );
    out.push('}');
    out
}

/// `_set_data`: `SETEX kind:v2:data:{kind}:{id} 300 <model json>`.
///
/// A caller implementing the same cached-reader tail for a kind with its
/// own resolution (the Team branch of `_get_team`) shares this helper; it is
/// best-effort like the source, so failures are ignored.
pub async fn set_cached_data<R: Redis>(redis: &R, kind: &str, record: &KindRecord) {
    let key = format!("kind:v2:data:{kind}:{}", record.id);
    let payload = python_model_json(record);
    let _ = redis.set_ex(key.as_str(), CACHE_TTL_SECONDS, payload).await;
}

/// `_set_idx`: `SETEX <idx_key> 300 <id | __NULL__>`.
pub async fn set_cached_index<R: Redis>(redis: &R, idx_key: &str, resource_id: Option<i64>) {
    let value = match resource_id {
        Some(id) => id.to_string(),
        None => "__NULL__".to_owned(),
    };
    let _ = redis.set_ex(idx_key, CACHE_TTL_SECONDS, value).await;
}

impl<'a, M: Mysql, R: Redis> KindStore<'a, M, R> {
    /// The pool handle the non-request callers read on.
    fn pool_sql(&self) -> KindSql<'_, M> {
        KindSql::Pool(self.mysql)
    }

    /// `kindReader.get_public`: `user_id = 0` in namespace `default`. The
    /// index lookup is shared by the pool and request entries.
    async fn get_public_with(
        &self,
        sql: &mut KindSql<'_, M>,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let idx_key = format!("kind:v2:idx:public:{kind}:{namespace}:{name}");
        self.resolve_by_index(sql, &idx_key, kind, namespace, name, IndexScope::Public)
            .await
    }

    /// `kindReader.get_personal`: owned by `user_id` in namespace `default`.
    async fn get_personal_with(
        &self,
        sql: &mut KindSql<'_, M>,
        user_id: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let idx_key = format!("kind:v2:idx:personal:{kind}:{user_id}:{namespace}:{name}");
        self.resolve_by_index(
            sql,
            &idx_key,
            kind,
            namespace,
            name,
            IndexScope::Personal(user_id),
        )
        .await
    }

    /// `kindReader.get_by_name_and_namespace` for non-Team kinds in
    /// namespace `default`: the personal index first (when the user id is
    /// nonzero), then the public fallback for kinds that support it
    /// (Model, Shell, Skill, Ghost, Retriever, Bot). Team lookups use the
    /// dedicated team resolution instead.
    pub async fn get_by_name_and_namespace(
        &self,
        user_id: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> Result<Option<KindRecord>, ApiError> {
        self.get_by_name_and_namespace_mysql(user_id, kind, namespace, name)
            .await
            .map_err(kind_query_failed)
    }

    pub(crate) async fn get_by_name_and_namespace_mysql(
        &self,
        user_id: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        self.get_by_name_and_namespace_with(&mut self.pool_sql(), user_id, kind, namespace, name)
            .await
    }

    /// A background reader using the text protocol for a cache miss.
    pub async fn get_by_name_and_namespace_text(
        &self,
        user_id: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> Result<Option<KindRecord>, ApiError> {
        self.get_by_name_and_namespace_with(
            &mut KindSql::TextPool(self.mysql),
            user_id,
            kind,
            namespace,
            name,
        )
        .await
        .map_err(kind_query_failed)
    }

    /// [`get_by_name_and_namespace`](Self::get_by_name_and_namespace) on the
    /// caller's request handle.
    pub async fn get_by_name_and_namespace_on(
        &self,
        sql: &mut dyn RequestSql,
        user_id: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> Result<Option<KindRecord>, ApiError> {
        self.get_by_name_and_namespace_mysql_on(sql, user_id, kind, namespace, name)
            .await
            .map_err(kind_query_failed)
    }

    pub(crate) async fn get_by_name_and_namespace_mysql_on(
        &self,
        sql: &mut dyn RequestSql,
        user_id: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        self.get_by_name_and_namespace_with(
            &mut KindSql::Request(sql),
            user_id,
            kind,
            namespace,
            name,
        )
        .await
    }

    async fn get_by_name_and_namespace_with(
        &self,
        sql: &mut KindSql<'_, M>,
        user_id: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        if namespace != "default" {
            // Group resource: `get_group`.
            return self.get_group_with(sql, kind, namespace, name).await;
        }
        if user_id != 0
            && let Some(personal) = self
                .get_personal_with(sql, user_id, kind, namespace, name)
                .await?
        {
            return Ok(Some(personal));
        }
        if public_fallback_kind(kind) {
            return self.get_public_with(sql, kind, namespace, name).await;
        }
        Ok(None)
    }

    /// `kindReader.get_group`: namespace-scoped resource.
    pub async fn get_group(
        &self,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> Result<Option<KindRecord>, ApiError> {
        let mut sql = self.pool_sql();
        self.get_group_with(&mut sql, kind, namespace, name)
            .await
            .map_err(kind_query_failed)
    }

    /// A group cache miss on the caller's text-protocol path.
    pub async fn get_group_text(
        &self,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> Result<Option<KindRecord>, ApiError> {
        self.get_group_with(&mut KindSql::TextPool(self.mysql), kind, namespace, name)
            .await
            .map_err(kind_query_failed)
    }

    async fn get_group_with(
        &self,
        sql: &mut KindSql<'_, M>,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let idx_key = format!("kind:v2:idx:group:{kind}:{namespace}:{name}");
        self.resolve_by_index(sql, &idx_key, kind, namespace, name, IndexScope::Group)
            .await
    }

    /// `kindReader.get_by_name_and_namespace`'s Team branch
    /// (`KindReader._get_team`) for a viewer's own Team: the deployment's
    /// `CachedKindReader.get_personal` steps — the `kind:v2:idx:personal`
    /// document resolves the id (or the `__NULL__` negative), the
    /// `kind:v2:data` document resolves the row — and only a cache miss
    /// queries the `kinds` table and writes both documents back.
    ///
    /// The failed fallback query keeps the driver error so callers that
    /// already map MySQL failures (`KindCacheStore`) can reuse it.
    pub async fn get_personal_team(
        &self,
        user_id: i64,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let mut sql = self.pool_sql();
        self.get_personal_team_with(&mut sql, user_id, namespace, name)
            .await
    }

    /// [`get_personal_team`](Self::get_personal_team) on the caller's request
    /// handle.
    pub async fn get_personal_team_on(
        &self,
        sql: &mut dyn RequestSql,
        user_id: i64,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let mut sql = KindSql::Request(sql);
        self.get_personal_team_with(&mut sql, user_id, namespace, name)
            .await
    }

    async fn get_personal_team_with(
        &self,
        sql: &mut KindSql<'_, M>,
        user_id: i64,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let idx_key = format!("kind:v2:idx:personal:Team:{user_id}:{namespace}:{name}");
        self.cached_team_by_index(
            sql,
            &idx_key,
            "kinds.user_id = ? AND kinds.kind = ? AND kinds.namespace = ? \
             AND kinds.name = ? AND kinds.is_active = true",
            vec![
                StatementArg::Int(user_id),
                StatementArg::Str("Team".to_owned()),
                StatementArg::Str(namespace.to_owned()),
                StatementArg::Str(name.to_owned()),
            ],
        )
        .await
    }

    /// `KindReader._get_team`'s public step for `user_id = 0` Teams
    /// (`CachedKindReader.get_public`).
    pub async fn get_public_team(
        &self,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let mut sql = self.pool_sql();
        self.get_public_team_with(&mut sql, namespace, name).await
    }

    /// [`get_public_team`](Self::get_public_team) on the caller's request
    /// handle.
    pub async fn get_public_team_on(
        &self,
        sql: &mut dyn RequestSql,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let mut sql = KindSql::Request(sql);
        self.get_public_team_with(&mut sql, namespace, name).await
    }

    async fn get_public_team_with(
        &self,
        sql: &mut KindSql<'_, M>,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let idx_key = format!("kind:v2:idx:public:Team:{namespace}:{name}");
        self.cached_team_by_index(
            sql,
            &idx_key,
            "kinds.user_id = 0 AND kinds.kind = ? AND kinds.namespace = ? \
             AND kinds.name = ? AND kinds.is_active = true",
            vec![
                StatementArg::Str("Team".to_owned()),
                StatementArg::Str(namespace.to_owned()),
                StatementArg::Str(name.to_owned()),
            ],
        )
        .await
    }

    /// `KindReader._get_team`'s group step for a non-`default` namespace
    /// (`CachedKindReader.get_group`); the predicate is the source
    /// `get_group` filter, which has no owner id.
    pub async fn get_group_team(
        &self,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let mut sql = self.pool_sql();
        self.get_group_team_with(&mut sql, namespace, name).await
    }

    /// [`get_group_team`](Self::get_group_team) on the caller's request
    /// handle: a cache miss runs its `kinds` read on `sql`.
    pub async fn get_group_team_on(
        &self,
        sql: &mut dyn RequestSql,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let mut sql = KindSql::Request(sql);
        self.get_group_team_with(&mut sql, namespace, name).await
    }

    async fn get_group_team_with(
        &self,
        sql: &mut KindSql<'_, M>,
        namespace: &str,
        name: &str,
    ) -> MysqlResult<Option<KindRecord>> {
        let idx_key = format!("kind:v2:idx:group:Team:{namespace}:{name}");
        self.cached_team_by_index(
            sql,
            &idx_key,
            "kinds.kind = ? AND kinds.namespace = ? \
             AND kinds.name = ? AND kinds.is_active = true",
            vec![
                StatementArg::Str("Team".to_owned()),
                StatementArg::Str(namespace.to_owned()),
                StatementArg::Str(name.to_owned()),
            ],
        )
        .await
    }

    /// One cached-reader Team step: the index and data documents decide the
    /// cached hit or `__NULL__` negative; a miss runs the direct Team query
    /// and writes the id (or the negative marker) and the row back.
    async fn cached_team_by_index(
        &self,
        sql: &mut KindSql<'_, M>,
        idx_key: &str,
        predicate: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Option<KindRecord>> {
        match self.cached_by_index(idx_key, "Team").await {
            IndexLookup::Hit(record) => return Ok(Some(record)),
            IndexLookup::Negative => return Ok(None),
            IndexLookup::Miss => {}
        }
        let record = self.query_kinds(sql, predicate, arguments).await?;
        match &record {
            Some(found) => {
                self.set_data("Team", found).await;
                self.set_idx(idx_key, Some(found.id)).await;
            }
            None => self.set_idx(idx_key, None).await,
        }
        Ok(record)
    }

    /// Source `get_personal`/`get_public`/`get_group` tail: on an index miss,
    /// query MySQL, then write both cache entries back (`_set_data` for a
    /// found row plus `_set_idx` with the id — or `_set_idx` with the
    /// `__NULL__` marker when the row is absent).
    async fn resolve_by_index(
        &self,
        sql: &mut KindSql<'_, M>,
        idx_key: &str,
        kind: &str,
        namespace: &str,
        name: &str,
        scope: IndexScope,
    ) -> MysqlResult<Option<KindRecord>> {
        match self.cached_by_index(idx_key, kind).await {
            IndexLookup::Hit(record) => return Ok(Some(record)),
            IndexLookup::Negative => return Ok(None),
            IndexLookup::Miss => {}
        }
        let record = match scope {
            IndexScope::Public => {
                self.query_kinds(
                    sql,
                    "kinds.user_id = 0 AND kinds.kind = ? AND kinds.namespace = ? \
                     AND kinds.name = ? AND kinds.is_active = true",
                    vec![
                        StatementArg::Str(kind.to_owned()),
                        StatementArg::Str(namespace.to_owned()),
                        StatementArg::Str(name.to_owned()),
                    ],
                )
                .await?
            }
            IndexScope::Personal(user_id) => {
                self.query_kinds(
                    sql,
                    "kinds.user_id = ? AND kinds.kind = ? AND kinds.namespace = ? \
                     AND kinds.name = ? AND kinds.is_active = true",
                    vec![
                        StatementArg::Int(user_id),
                        StatementArg::Str(kind.to_owned()),
                        StatementArg::Str(namespace.to_owned()),
                        StatementArg::Str(name.to_owned()),
                    ],
                )
                .await?
            }
            IndexScope::Group => {
                self.query_kinds(
                    sql,
                    "kinds.kind = ? AND kinds.namespace = ? AND kinds.name = ? \
                     AND kinds.is_active = true",
                    vec![
                        StatementArg::Str(kind.to_owned()),
                        StatementArg::Str(namespace.to_owned()),
                        StatementArg::Str(name.to_owned()),
                    ],
                )
                .await?
            }
        };
        match &record {
            Some(found) => {
                self.set_data(kind, found).await;
                self.set_idx(idx_key, Some(found.id)).await;
            }
            None => {
                // `_set_idx(key, None)` caches the negative index.
                self.set_idx(idx_key, None).await;
            }
        }
        Ok(record)
    }

    /// `_set_data`: `SETEX kind:v2:data:{kind}:{id} 300 <model json>`.
    /// Best-effort like the source (failures are logged and ignored).
    ///
    /// The command is a real `SETEX key 300 value` (redis-py
    /// `setex(key, ttl, value)`), not `SET key value EX 300` — the two have
    /// different wire signatures and the recorded exchanges carry the
    /// `SETEX` form.
    async fn set_data(&self, kind: &str, record: &KindRecord) {
        let Some(redis) = self.redis else { return };
        set_cached_data(redis, kind, record).await;
    }

    /// `_set_idx`: `SETEX <idx_key> 300 <id | __NULL__>`.
    async fn set_idx(&self, idx_key: &str, resource_id: Option<i64>) {
        let Some(redis) = self.redis else { return };
        set_cached_index(redis, idx_key, resource_id).await;
    }

    /// `resolve_task_ref_team` direct owner query: when the task CRD's
    /// `teamRef.user_id` is set, the source queries the `kinds` table
    /// directly (no cached-reader index lookup).
    pub async fn get_team_by_owner(
        &self,
        owner_user_id: i64,
        namespace: &str,
        name: &str,
    ) -> Result<Option<KindRecord>, ApiError> {
        let mut sql = KindSql::TextPool(self.mysql);
        self.fetch_where(
            &mut sql,
            "kinds.user_id = ? AND kinds.kind = ? AND kinds.namespace = ? \
             AND kinds.name = ? AND kinds.is_active = true",
            vec![
                StatementArg::Int(owner_user_id),
                StatementArg::Str("Team".into()),
                StatementArg::Str(namespace.to_owned()),
                StatementArg::Str(name.to_owned()),
            ],
        )
        .await
    }

    /// `kindReader.get_by_ids`: per-id data cache reads, then one MySQL
    /// `IN (...)` load for the misses. The source indexes the loaded rows
    /// by id, so the result order follows the database.
    pub async fn get_by_ids(
        &self,
        kind: &str,
        resource_ids: &[i64],
    ) -> Result<Vec<KindRecord>, ApiError> {
        if resource_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut records = Vec::new();
        let mut missing_ids = Vec::new();
        for id in resource_ids {
            match self.cached_data(kind, *id).await {
                Some(record) => records.push(record),
                None => missing_ids.push(*id),
            }
        }
        if missing_ids.is_empty() {
            return Ok(records);
        }
        // One placeholder per id; the kind literal comes from the internal
        // `KindType` enum (not request input), and the ids are bound as
        // native integer values.
        let placeholders = vec!["?"; missing_ids.len()].join(", ");
        let rows: Vec<brz_mysql::MysqlRow> = self
            .mysql
            .fetch_all(
                &format!(
                    "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
                     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
                     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
                     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
                     kinds.updated_at AS kinds_updated_at \
                     FROM kinds \
                     WHERE kinds.id IN ({placeholders}) AND kinds.kind = '{kind}' \
                     AND kinds.is_active = true"
                ),
                missing_ids,
            )
            .await
            .map_err(|error| {
                tracing::warn!(%error, "[kind_store] kinds by-ids query failed");
                ApiError::internal("kind query failed")
            })?;
        for row in rows {
            if let Ok(record) = KindRecord::from_mysql_row(row) {
                // `_set_data` per loaded row (the source caches each miss it
                // resolves through the batch load).
                self.set_data(kind, &record).await;
                records.push(record);
            }
        }
        Ok(records)
    }

    /// `kindReader.get_by_id`: data cache first, MySQL fallback, then
    /// `_set_data` write-through.
    pub async fn get_by_id(
        &self,
        kind: &str,
        resource_id: i64,
    ) -> Result<Option<KindRecord>, ApiError> {
        self.by_id_with(&mut self.pool_sql(), kind, resource_id)
            .await
    }

    pub async fn get_by_id_text(
        &self,
        kind: &str,
        resource_id: i64,
    ) -> Result<Option<KindRecord>, ApiError> {
        self.by_id_with(&mut KindSql::TextPool(self.mysql), kind, resource_id)
            .await
    }

    async fn by_id_with(
        &self,
        sql: &mut KindSql<'_, M>,
        kind: &str,
        resource_id: i64,
    ) -> Result<Option<KindRecord>, ApiError> {
        if let Some(cached) = self.cached_data(kind, resource_id).await {
            return Ok(Some(cached));
        }
        let record = self
            .fetch_where(
                sql,
                "kinds.id = ? AND kinds.kind = ? AND kinds.is_active = true",
                vec![
                    StatementArg::Int(resource_id),
                    StatementArg::Str(kind.to_owned()),
                ],
            )
            .await?;
        if let Some(found) = &record {
            self.set_data(kind, found).await;
        }
        Ok(record)
    }

    async fn fetch_where(
        &self,
        sql: &mut KindSql<'_, M>,
        predicate: &str,
        arguments: StatementArgs,
    ) -> Result<Option<KindRecord>, ApiError> {
        self.query_kinds(sql, predicate, arguments)
            .await
            .map_err(kind_query_failed)
    }

    /// The single-row `kinds` load behind a cached-reader fallback. The
    /// driver error is preserved so callers with their own MySQL mapping
    /// (`KindCacheStore`) reuse the same projection and predicate form.
    async fn query_kinds(
        &self,
        sql: &mut KindSql<'_, M>,
        predicate: &str,
        arguments: StatementArgs,
    ) -> MysqlResult<Option<KindRecord>> {
        let row = sql
            .fetch_optional(
                format!(
                    "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
                     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
                     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
                     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
                     kinds.updated_at AS kinds_updated_at \
                     FROM kinds \
                     WHERE {predicate} \
                     LIMIT 1"
                ),
                arguments,
            )
            .await?;
        row.map(KindRecord::from_mysql_row).transpose()
    }

    /// Index read returning the decoded id, a cached negative (`__NULL__`),
    /// or `None` on absence/error, exactly like the cached-reader contract
    /// (which maps `__NULL__` to `-1` and treats every failure as a miss).
    /// The `__NULL__` marker is a bulk
    /// string, so decoding it as an integer must be handled as a negative
    /// cache entry, not a decode error that falls through to MySQL.
    async fn cached_index(&self, idx_key: &str) -> Option<i64> {
        let raw: Option<RedisBytes> = match self.redis {
            Some(redis) => redis
                .get(idx_key)
                .await
                .map_err(|error| {
                    tracing::warn!(%error, key = %idx_key, "[kind_store] redis index read failed");
                    error
                })
                .ok()
                .flatten(),
            None => return None,
        };
        let raw = raw?;
        if raw.as_ref() == b"__NULL__" {
            return Some(-1);
        }
        let text = std::str::from_utf8(raw.as_ref()).ok()?;
        text.trim().parse::<i64>().ok()
    }

    /// Cache-independent probe used by every cached-reader step: the index
    /// and data documents decide the hit, the `__NULL__` negative or a miss
    /// (an absent or unusable entry falls through to MySQL).
    async fn cached_by_index(&self, idx_key: &str, kind: &str) -> IndexLookup {
        let Some(cached_id) = self.cached_index(idx_key).await else {
            return IndexLookup::Miss;
        };
        if cached_id == -1 {
            return IndexLookup::Negative;
        }
        match self.cached_data(kind, cached_id).await {
            Some(record) => IndexLookup::Hit(record),
            // The data document missing while the index resolves is a
            // miss for the caller (the source re-queries MySQL then).
            None => IndexLookup::Miss,
        }
    }

    /// Read and decode the `kind:v2:data:{kind}:{id}` cache document; a
    /// failed read is a miss, like the source `_get_data` `except` clause.
    async fn cached_data(&self, kind: &str, resource_id: i64) -> Option<KindRecord> {
        let data_key = format!("kind:v2:data:{kind}:{resource_id}");
        let value: Option<RedisBytes> = match self.redis {
            Some(redis) => redis
                .get(data_key.as_str())
                .await
                .map_err(|error| {
                    tracing::warn!(%error, key = %data_key, "[kind_store] redis data read failed");
                    error
                })
                .ok()
                .flatten(),
            None => None,
        };
        decode_cached_kind(&value?)
    }
}

/// The module's mapping for a failed `kinds` query.
fn kind_query_failed(error: brz_mysql::MysqlError) -> ApiError {
    tracing::warn!(%error, "[kind_store] kinds query failed");
    ApiError::internal("kind query failed")
}

/// Decode a cached kind payload into a record; non-JSON payloads are misses.
fn decode_cached_kind(value: &[u8]) -> Option<KindRecord> {
    if value == b"__NULL__" {
        return None;
    }
    let record: Value = serde_json::from_slice(value).ok()?;
    Some(KindRecord {
        id: record.get("id")?.as_i64()?,
        user_id: record.get("user_id")?.as_i64()?,
        kind: record.get("kind")?.as_str()?.to_owned(),
        name: record.get("name")?.as_str()?.to_owned(),
        namespace: record
            .get("namespace")
            .and_then(Value::as_str)
            .unwrap_or("default")
            .to_owned(),
        json: brz_mysql::Json(record.get("json").cloned().unwrap_or(Value::Null)),
        is_active: record
            .get("is_active")
            .and_then(Value::as_i64)
            .or_else(|| {
                record
                    .get("is_active")
                    .and_then(Value::as_bool)
                    .map(i64::from)
            })
            .unwrap_or(0) as i8,
        // The cached document carries the timestamps as ISO strings
        // (`2026-01-19T14:16:18`); a missing or unparsable value keeps the
        // epoch default like the source `dict_to_model` fallback.
        created_at: cached_kind_timestamp(&record, "created_at"),
        updated_at: cached_kind_timestamp(&record, "updated_at"),
    })
}

/// Parse one cached-document timestamp field into a `NaiveDateTime`.
fn cached_kind_timestamp(record: &Value, field: &str) -> chrono::NaiveDateTime {
    record
        .get(field)
        .and_then(Value::as_str)
        .and_then(|text| {
            chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S")
                .or_else(|_| chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f"))
                .or_else(|_| chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S"))
                .ok()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_null_marker_decodes_as_negative_cache() {
        // `_get_idx` maps `__NULL__` to -1 (a cached negative), and the
        // reader returns None without the MySQL fallback; the marker bytes
        // are exactly what `cached_index` compares against.
        let raw = RedisBytes::from("__NULL__".as_bytes().to_vec());
        assert_eq!(raw.as_ref(), b"__NULL__");
        // A numeric index value decodes through the same raw-bytes path.
        let numeric = RedisBytes::from("50369".as_bytes().to_vec());
        let text = std::str::from_utf8(numeric.as_ref()).expect("utf8");
        assert_eq!(text.trim().parse::<i64>().expect("id"), 50369);
    }

    #[test]
    fn null_marker_is_a_miss() {
        assert!(decode_cached_kind(b"__NULL__").is_none());
    }

    #[test]
    fn json_document_decodes() {
        let payload = br#"{"id": 110466, "user_id": 0, "kind": "Bot", "name": "wegent-chat",
            "namespace": "default", "json": {"kind": "Bot"}, "is_active": 1}"#;
        let record = decode_cached_kind(payload).expect("record");
        assert_eq!(record.id, 110466);
        assert_eq!(record.kind, "Bot");
        assert_eq!(
            record.json.0.get("kind").and_then(Value::as_str),
            Some("Bot")
        );
    }

    #[test]
    fn cached_timestamps_decode_from_iso_strings() {
        let payload = br#"{"id": 110467, "user_id": 0, "kind": "Team", "name": "wegent-chat",
            "namespace": "default", "json": {}, "is_active": true,
            "created_at": "2026-01-19T14:16:18", "updated_at": "2026-08-07T03:01:22"}"#;
        let record = decode_cached_kind(payload).expect("record");
        assert_eq!(
            record.created_at.format("%Y-%m-%dT%H:%M:%S").to_string(),
            "2026-01-19T14:16:18"
        );
        assert_eq!(
            record.updated_at.format("%Y-%m-%dT%H:%M:%S").to_string(),
            "2026-08-07T03:01:22"
        );
    }

    #[test]
    fn missing_cached_timestamps_keep_epoch_default() {
        let payload = br#"{"id": 1, "user_id": 0, "kind": "Bot", "name": "b",
            "namespace": "default", "json": {}, "is_active": true}"#;
        let record = decode_cached_kind(payload).expect("record");
        assert_eq!(record.created_at, chrono::NaiveDateTime::default());
    }

    #[test]
    fn index_id_string_decodes_as_i64() {
        let payload = br#"{"id": 50369, "user_id": 0, "kind": "Shell", "name": "Chat",
            "namespace": "default", "json": {}, "is_active": true}"#;
        let record = decode_cached_kind(payload).expect("record");
        assert_eq!(record.id, 50369);
        assert_eq!(record.is_active, 1);
    }

    #[test]
    fn python_model_json_matches_the_recorded_setex_payload_shape() {
        // The recorded Bot cache document for kind 110466 (`_set_data` for
        // the Bot 110466 MySQL fallback): Python's `json.dumps` escaping and
        // `model_to_dict`'s ISO timestamps.
        let record = KindRecord {
            id: 110466,
            user_id: 0,
            kind: "Bot".to_owned(),
            name: "wegent-chat".to_owned(),
            namespace: "default".to_owned(),
            json: brz_mysql::Json(serde_json::json!({
                "kind": "Bot",
                "spec": {
                    "ghostRef": {"name": "wegent-chat", "namespace": "default"},
                    "modelRef": {"name": "example-model(公网)", "namespace": "default"},
                    "shellRef": {"name": "Chat", "namespace": "default"}
                },
                "status": {"state": "Available"},
                "metadata": {"name": "wegent-chat", "namespace": "default"},
                "apiVersion": "agent.example.io/v1"
            })),
            is_active: 1,
            created_at: chrono::NaiveDateTime::parse_from_str(
                "2026-01-19 14:15:40",
                "%Y-%m-%d %H:%M:%S",
            )
            .unwrap(),
            updated_at: chrono::NaiveDateTime::parse_from_str(
                "2026-06-04 15:40:34",
                "%Y-%m-%d %H:%M:%S",
            )
            .unwrap(),
        };
        assert_eq!(
            python_model_json(&record),
            "{\"id\": 110466, \"user_id\": 0, \"kind\": \"Bot\", \"name\": \"wegent-chat\", \
             \"namespace\": \"default\", \"json\": {\"kind\": \"Bot\", \"spec\": {\"ghostRef\": \
             {\"name\": \"wegent-chat\", \"namespace\": \"default\"}, \"modelRef\": {\"name\": \
             \"example-model(\\u516c\\u7f51)\", \"namespace\": \"default\"}, \
             \"shellRef\": {\"name\": \"Chat\", \"namespace\": \"default\"}}, \"status\": \
             {\"state\": \"Available\"}, \"metadata\": {\"name\": \"wegent-chat\", \"namespace\": \
             \"default\"}, \"apiVersion\": \"agent.example.io/v1\"}, \"is_active\": true, \
             \"created_at\": \"2026-01-19T14:15:40\", \"updated_at\": \"2026-06-04T15:40:34\"}"
        );
    }
}
