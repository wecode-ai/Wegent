// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Deployment extension point for the `userReader` service
//! (`app/services/readers/users.py`): `userReader.get_by_id` and
//! `userReader.get_by_name`.
//!
//! The public reader (`UserReader.get_by_id` / `get_by_name`) performs
//! direct SQL lookups. An application whose source deployment replaces the
//! reader (for example with the Redis read-through cache behind
//! `SERVICE_EXTENSION`) registers its implementation through
//! `AppState::user_reader` before route construction. The lite task
//! projection does not consume the returned row, so only the call topology
//! and side effects are observable through that endpoint; the responses API
//! authentication consumes the auth fields of both lookups.
use async_trait::async_trait;

use crate::auth::UserRow;
use crate::request_sql::{RequestSql, RouteKey};
use crate::sql_support::StatementArg;

/// The `users` model a `userReader` lookup returns: `UserReader.get_by_id`
/// and `get_by_name` hand back the complete mapped `User`, so the record
/// carries every column of the source's `db.query(User)` projection in table
/// order. A deployment reader that replaces the public one therefore derives
/// the same values the source reader returns; consumers that only need
/// `id`, `user_name`, and `is_active` ignore the rest.
#[derive(Debug, Clone)]
pub struct UserRecord {
    pub id: i64,
    pub user_name: String,
    pub password_hash: String,
    pub email: Option<String>,
    /// `users.git_info`: the decoded JSON document (`JSON` columns restore
    /// Python `None` as JSON `null`).
    pub git_info: serde_json::Value,
    pub is_active: bool,
    pub role: String,
    pub auth_source: String,
    pub preferences: String,
    pub created_at: chrono::NaiveDateTime,
    pub updated_at: chrono::NaiveDateTime,
}

impl UserRecord {
    /// Decode one `users` projection row (columns labeled `users_<column>`)
    /// into the record.
    pub fn from_mysql_row(row: &brz_mysql::MysqlRow) -> brz_mysql::MysqlResult<Self> {
        Ok(Self {
            id: row.get_required::<i64>("users_id")?,
            user_name: row.get_required::<String>("users_user_name")?,
            password_hash: row.get_required::<String>("users_password_hash")?,
            email: row.get::<String>("users_email")?,
            git_info: row
                .get::<serde_json::Value>("users_git_info")?
                .unwrap_or(serde_json::Value::Null),
            is_active: row.get_required::<i8>("users_is_active")? != 0,
            role: row.get_required::<String>("users_role")?,
            auth_source: row.get_required::<String>("users_auth_source")?,
            preferences: row.get_required::<String>("users_preferences")?,
            created_at: row.get_required::<chrono::NaiveDateTime>("users_created_at")?,
            updated_at: row.get_required::<chrono::NaiveDateTime>("users_updated_at")?,
        })
    }
}

/// `userReader.get_by_id(db, user_id)` and `userReader.get_by_name(db,
/// user_name)`: the complete deployment-specific read paths, including any
/// cache. `Err` is an infrastructure failure.
#[async_trait]
pub trait UserByIdReader: Send + Sync {
    /// `userReader.get_by_id` (`db.query(User).filter(User.id == user_id)
    /// .first()`).
    async fn get_by_id(&self, user_id: i64) -> anyhow::Result<Option<UserRecord>>;

    /// `userReader.get_by_name` (`db.query(User).filter(User.user_name ==
    /// user_name).first()`).
    async fn get_by_name(&self, user_name: &str) -> anyhow::Result<Option<UserRecord>>;

    /// `db.get(User, user_id)`: the `Session.get` entity lookup with the
    /// unlabeled column projection and no `LIMIT`. Unlike
    /// [`Self::get_by_id`], this is the ORM identity-map read the item and
    /// agent projections use, and its statement shape must match the
    /// recorded exchange for replay.
    async fn get_entity_by_id(&self, user_id: i64) -> anyhow::Result<Option<UserRecord>>;

    /// `userReader.get_by_id(db, user_id)` where `db` is the request's own
    /// session.
    ///
    /// This is the same deployment read path as [`Self::get_by_id`] (a cache
    /// hit still hits the cache), but every SQL read it issues after a cache
    /// miss runs on `sql`, the caller's request transaction, so the read keeps
    /// the source's transaction membership.
    async fn get_by_id_on(
        &self,
        sql: &mut dyn RequestSql,
        user_id: i64,
    ) -> anyhow::Result<Option<UserRecord>>;

    /// `userReader.get_by_name(db, user_name)`; see [`Self::get_by_id_on`].
    async fn get_by_name_on(
        &self,
        sql: &mut dyn RequestSql,
        user_name: &str,
    ) -> anyhow::Result<Option<UserRecord>>;

    /// Drop any cached copy of the committed `users` row
    /// (`CachedUserReader.on_change`, driven by the source's SQLAlchemy
    /// `after_update` event on the `User` model). The public SQL reader keeps
    /// no cache, so the default is a no-op; a deployment whose reader is a
    /// read-through cache deletes `user:v2:data:{user_id}` and
    /// `user:v2:idx:name:{user_name}` here.
    async fn invalidate_user_cache(&self, _user_id: i64, _user_name: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// The public direct-SQL reader (`UserReader.get_by_id` / `get_by_name`).
pub struct PublicUserReader {
    mysql: brz_mysql::MysqlService,
}

impl PublicUserReader {
    pub fn new(mysql: brz_mysql::MysqlService) -> Self {
        Self { mysql }
    }
}

#[async_trait]
impl UserByIdReader for PublicUserReader {
    async fn get_by_id(&self, user_id: i64) -> anyhow::Result<Option<UserRecord>> {
        let row: Option<UserRow> = {
            self.mysql
                .fetch_optional(USER_BY_ID_QUERY, (user_id,))
                .await?
        };
        Ok(row.map(UserRecord::from))
    }

    async fn get_by_name(&self, user_name: &str) -> anyhow::Result<Option<UserRecord>> {
        let row: Option<UserRow> = self
            .mysql
            .fetch_optional(USER_BY_NAME_QUERY, (user_name,))
            .await?;
        Ok(row.map(UserRecord::from))
    }

    async fn get_entity_by_id(&self, user_id: i64) -> anyhow::Result<Option<UserRecord>> {
        // The source's pymysql driver sends `db.get(User, id)` as one
        // `COM_QUERY` with the identity key inlined; binding the id would make
        // brz-mysql prepend a `COM_STMT_PREPARE` the recorded session does not
        // contain. Inline the integer key so the read stays text-protocol.
        let row: Option<UserEntityRow> = self
            .mysql
            .fetch_optional(entity_by_id_text_query(user_id), ())
            .await?;
        Ok(row.map(UserRecord::from))
    }

    async fn get_by_id_on(
        &self,
        sql: &mut dyn RequestSql,
        user_id: i64,
    ) -> anyhow::Result<Option<UserRecord>> {
        fetch_user_on(sql, USER_BY_ID_QUERY, StatementArg::Int(user_id)).await
    }

    async fn get_by_name_on(
        &self,
        sql: &mut dyn RequestSql,
        user_name: &str,
    ) -> anyhow::Result<Option<UserRecord>> {
        fetch_user_on(
            sql,
            USER_BY_NAME_QUERY,
            StatementArg::Str(user_name.to_string()),
        )
        .await
    }
}

/// One `users` lookup on the caller's request transaction: the same statement
/// and bound value the pooled reader issues, so the read keeps its recorded
/// shape.
async fn fetch_user_on(
    sql: &mut dyn RequestSql,
    statement: &str,
    argument: StatementArg,
) -> anyhow::Result<Option<UserRecord>> {
    let row = sql
        .fetch_optional_row(RouteKey::None, statement, vec![argument])
        .await?;
    Ok(row.as_ref().map(UserRecord::from_mysql_row).transpose()?)
}

/// `db.query(User).filter(User.id == user_id).first()` on the caller's
/// transaction: the Source's direct ORM read.
///
/// Paths that read the ORM row directly (`chat_namespace.py`'s `on_chat_send`
/// qs148) must not go through the deployment `userReader`: a read-through
/// cache would issue its `user:v2:data:{id}` GETs, and the Source issues none
/// there. The statement is the public reader's, so the recorded projection is
/// unchanged.
pub async fn get_by_id_direct_on(
    sql: &mut dyn RequestSql,
    user_id: i64,
) -> anyhow::Result<Option<UserRecord>> {
    fetch_user_on(sql, USER_BY_ID_QUERY, StatementArg::Int(user_id)).await
}

impl From<UserRow> for UserRecord {
    fn from(row: UserRow) -> Self {
        Self {
            id: i64::from(row.id),
            user_name: row.user_name,
            password_hash: row.users_password_hash,
            email: row.email,
            git_info: row.git_info.0.to_value(),
            is_active: row.is_active != 0,
            role: row.role,
            auth_source: row.auth_source,
            preferences: row.preferences,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

/// One `db.get(User, id)` row: the unlabeled entity projection SQLAlchemy
/// renders for a `Session.get` lookup.
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct UserEntityRow {
    id: i64,
    user_name: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    password_hash: String,
    email: Option<String>,
    #[allow(dead_code, reason = "selected to match the source column list")]
    git_info: Option<brz_mysql::Json<brz_json::OpaqueJson>>,
    is_active: i8,
    #[allow(dead_code, reason = "selected to match the source column list")]
    role: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    auth_source: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    preferences: String,
    #[allow(dead_code, reason = "selected to match the source column list")]
    created_at: chrono::NaiveDateTime,
    #[allow(dead_code, reason = "selected to match the source column list")]
    updated_at: chrono::NaiveDateTime,
}

impl From<UserEntityRow> for UserRecord {
    fn from(row: UserEntityRow) -> Self {
        Self {
            id: row.id,
            user_name: row.user_name,
            password_hash: row.password_hash,
            email: row.email,
            git_info: row
                .git_info
                .map_or(serde_json::Value::Null, |value| value.0.to_value()),
            is_active: row.is_active != 0,
            role: row.role,
            auth_source: row.auth_source,
            preferences: row.preferences,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

/// `db.get(User, user_id)`: the primary-key read
/// `_find_model_with_namespace`'s public-Model branch issues directly through
/// the session (`app/services/chat/config/model_lookup.py:376`), not through
/// `userReader`. It keeps the bare entity projection and no `LIMIT`, so a
/// caller must not substitute the `db.query(User)...first()` shape that other
/// adapters use.
pub async fn user_entity_by_id<M: brz_mysql::Mysql>(
    mysql: &M,
    user_id: i64,
) -> brz_mysql::MysqlResult<Option<UserRecord>> {
    let row: Option<UserEntityRow> = mysql
        .fetch_optional(USER_ENTITY_BY_ID_QUERY, (user_id,))
        .await?;
    Ok(row.map(UserRecord::from))
}

/// The by-id ORM statement SQLAlchemy renders for `UserReader.get_by_id`'s
/// `db.query(User).filter(User.id == user_id).first()`: every mapped
/// column, aliased `users_<column>`.
pub const USER_BY_ID_QUERY: &str = "SELECT users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at \
     FROM users \
     WHERE users.id = ? \
     LIMIT 1";

/// The labeled `users_<column>` projection shared verbatim by every
/// `db.query(User)` rendering. Derived from [`USER_BY_ID_QUERY`] so the full
/// mapped column list stays defined once for joins that embed the `users`
/// projection (for example the cloud-project member read).
pub fn users_projection() -> &'static str {
    USER_BY_ID_QUERY
        .strip_prefix("SELECT ")
        .and_then(|rest| rest.split(" FROM users").next())
        .expect("the by-id statement carries the users projection")
}

/// The `Session.get(User, id)` statement SQLAlchemy renders for the ORM
/// identity-map lookup: the bare entity columns with no labels and no
/// `LIMIT`. The `?` is a template: `entity_by_id_text_query` inlines the
/// integer key so the read goes out as the single `COM_QUERY` the source
/// records.
pub const USER_ENTITY_BY_ID_QUERY: &str = "SELECT users.id, users.user_name, users.password_hash, \
     users.email, users.git_info, users.is_active, users.`role`, users.auth_source, \
     users.preferences, users.created_at, users.updated_at \
     FROM users \
     WHERE users.id = ?";

/// Render the `db.get(User, id)` template with the integer key inlined.
///
/// The source's pymysql driver sends this keyed read as one `COM_QUERY` per
/// lookup. Binding the id would make the driver emit a `COM_STMT_PREPARE`
/// first, which the recorded session does not contain, so the statement is
/// built with no placeholders and sent on the text-protocol path with no
/// bound arguments. An integer needs no quoting or escaping.
fn entity_by_id_text_query(user_id: i64) -> String {
    USER_ENTITY_BY_ID_QUERY.replacen('?', &user_id.to_string(), 1)
}

/// The by-name ORM statement SQLAlchemy renders for `UserReader.get_by_name`'s
/// `db.query(User).filter(User.user_name == user_name).first()`: every mapped
/// column, aliased `users_<column>`.
pub const USER_BY_NAME_QUERY: &str = "SELECT users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at \
     FROM users \
     WHERE users.user_name = ? \
     LIMIT 1";

/// `db.refresh(user)`'s ORM refresh read: the labeled projection without the
/// `LIMIT` a `.first()` query renders.
pub const USER_BY_ID_REFRESH_QUERY: &str = "SELECT users.id AS users_id, users.user_name AS users_user_name, \
     users.password_hash AS users_password_hash, users.email AS users_email, \
     users.git_info AS users_git_info, users.is_active AS users_is_active, \
     users.`role` AS users_role, users.auth_source AS users_auth_source, \
     users.preferences AS users_preferences, users.created_at AS users_created_at, \
     users.updated_at AS users_updated_at \
     FROM users \
     WHERE users.id = ?";

/// One direct labeled `users` refresh on the pool handle, bypassing the
/// deployment `userReader` cache (`db.refresh(user)` issues no cache read).
pub async fn get_by_id_refresh<M: brz_mysql::Mysql>(
    mysql: &M,
    user_id: i64,
) -> brz_mysql::MysqlResult<Option<UserRecord>> {
    let row: Option<brz_mysql::MysqlRow> = mysql
        .fetch_optional(USER_BY_ID_REFRESH_QUERY, (user_id,))
        .await?;
    row.map(|row| UserRecord::from_mysql_row(&row)).transpose()
}

/// `db.get(User, user_id)` on a session that has not loaded the caller.
///
/// The Source's transcript reauthorization opens a fresh `get_db_session()`
/// per packet, so there is no identity-map entry: SQLAlchemy issues the
/// labeled `users_<column>` entity select (no `LIMIT`) and the MySQL driver
/// inlines the integer key as one text `COM_QUERY`. Mirrors
/// `collaboration_permission_service.workspace_role`'s first read. Returns
/// `None` when the row is missing; callers gate the workspace branch on it.
pub async fn user_entity_fresh_session_is_active<M: brz_mysql::Mysql>(
    mysql: &M,
    user_id: i64,
) -> brz_mysql::MysqlResult<Option<bool>> {
    let statement = USER_BY_ID_REFRESH_QUERY.replacen('?', &user_id.to_string(), 1);
    let row: Option<brz_mysql::MysqlRow> = mysql.fetch_optional(statement, ()).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(row.get_required::<i8>("users_is_active")? != 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn by_id_query_matches_the_source_projection() {
        // Every mapped column keeps its SQLAlchemy label and the statement
        // binds exactly one parameter.
        for label in [
            "users_id",
            "users_user_name",
            "users_password_hash",
            "users_email",
            "users_git_info",
            "users_is_active",
            "users_role",
            "users_auth_source",
            "users_preferences",
            "users_created_at",
            "users_updated_at",
        ] {
            assert!(USER_BY_ID_QUERY.contains(label), "missing {label}");
        }
        assert_eq!(USER_BY_ID_QUERY.matches('?').count(), 1);
        assert!(USER_BY_ID_QUERY.contains("WHERE users.id = ? LIMIT 1"));
    }

    #[test]
    fn entity_by_id_query_matches_the_session_get_projection() {
        // `Session.get(User, id)` renders the bare entity columns with no
        // labels and no LIMIT; the template carries one placeholder that the
        // reader replaces with the inlined key.
        assert!(!USER_ENTITY_BY_ID_QUERY.contains(" AS users_"));
        assert_eq!(USER_ENTITY_BY_ID_QUERY.matches('?').count(), 1);
        assert!(USER_ENTITY_BY_ID_QUERY.contains("WHERE users.id = ?"));
        assert!(!USER_ENTITY_BY_ID_QUERY.to_uppercase().contains("LIMIT"));
        for column in [
            "users.id, users.user_name, users.password_hash, users.email,",
            "users.git_info, users.is_active, users.`role`, users.auth_source,",
            "users.preferences, users.created_at, users.updated_at",
        ] {
            assert!(USER_ENTITY_BY_ID_QUERY.contains(column), "missing {column}");
        }
    }

    #[test]
    fn entity_by_id_read_inlines_the_id_for_the_text_protocol() {
        // The recorded `db.get(User, id)` is a single COM_QUERY with the key
        // inlined; the reader must carry no placeholder and no bound argument.
        let sql = entity_by_id_text_query(1302);
        assert!(!sql.contains('?'), "{sql}");
        assert!(sql.contains("WHERE users.id = 1302"), "{sql}");
        assert!(!sql.to_uppercase().contains("LIMIT"), "{sql}");
    }

    #[test]
    fn by_name_query_matches_the_source_projection() {
        for label in [
            "users_id",
            "users_user_name",
            "users_password_hash",
            "users_email",
            "users_git_info",
            "users_is_active",
            "users_role",
            "users_auth_source",
            "users_preferences",
            "users_created_at",
            "users_updated_at",
        ] {
            assert!(USER_BY_NAME_QUERY.contains(label), "missing {label}");
        }
        assert_eq!(USER_BY_NAME_QUERY.matches('?').count(), 1);
        assert!(USER_BY_NAME_QUERY.contains("WHERE users.user_name = ? LIMIT 1"));
    }

    /// Records the statements issued through the request handle.
    #[derive(Default)]
    struct RecordingSql {
        calls: std::sync::Mutex<Vec<(crate::request_sql::RouteKey, String, usize)>>,
    }

    #[async_trait::async_trait]
    impl RequestSql for RecordingSql {
        async fn execute_statement(
            &mut self,
            _: crate::request_sql::RouteKey,
            _: &str,
            _: crate::request_sql::StatementArgs,
        ) -> brz_mysql::MysqlResult<brz_mysql::MysqlExecution> {
            panic!("the reader must not write")
        }

        async fn fetch_optional_row(
            &mut self,
            route: crate::request_sql::RouteKey,
            sql: &str,
            arguments: crate::request_sql::StatementArgs,
        ) -> brz_mysql::MysqlResult<Option<brz_mysql::MysqlRow>> {
            self.calls
                .lock()
                .unwrap()
                .push((route, sql.to_string(), arguments.len()));
            Ok(None)
        }

        async fn fetch_all_rows(
            &mut self,
            _: crate::request_sql::RouteKey,
            _: &str,
            _: crate::request_sql::StatementArgs,
        ) -> brz_mysql::MysqlResult<Vec<brz_mysql::MysqlRow>> {
            panic!("the reader reads at most one row")
        }
    }

    /// `userReader.get_by_*(db, ...)` with the request's session: the public
    /// reader issues its recorded statements on that handle, binding the id
    /// and the name exactly like the pooled reads.
    #[tokio::test]
    async fn the_public_reader_reads_on_the_caller_transaction() {
        let mysql = brz_mysql::MysqlService::connect_lazy("mysql://test:test@127.0.0.1:1/test")
            .expect("lazy pool");
        let reader = PublicUserReader::new(mysql);
        let mut sql = RecordingSql::default();
        assert!(reader.get_by_id_on(&mut sql, 509).await.unwrap().is_none());
        assert!(
            reader
                .get_by_name_on(&mut sql, "yingeng")
                .await
                .unwrap()
                .is_none()
        );
        let calls = sql.calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![
                (
                    crate::request_sql::RouteKey::None,
                    USER_BY_ID_QUERY.to_string(),
                    1
                ),
                (
                    crate::request_sql::RouteKey::None,
                    USER_BY_NAME_QUERY.to_string(),
                    1
                ),
            ]
        );
    }

    /// `db.query(User)` paths (`chat_namespace.py` `on_chat_send`'s qs148)
    /// read the ORM row directly on the caller's handle: one users-by-id
    /// statement and no deployment reader, so no `user:v2:*` cache lookup can
    /// occur there.
    #[tokio::test]
    async fn the_direct_reader_reads_without_the_deployment_cache() {
        let mut sql = RecordingSql::default();
        assert!(get_by_id_direct_on(&mut sql, 6501).await.unwrap().is_none());
        let calls = sql.calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![(
                crate::request_sql::RouteKey::None,
                USER_BY_ID_QUERY.to_string(),
                1
            )]
        );
    }
}
