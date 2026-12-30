// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! MySQL data access for `GET /api/teams/{team_id}`.
//!
//! Every statement reproduces the recorded source SQLAlchemy rendering: the
//! full labeled column lists, the predicate order, and the `IS true` versus
//! `= true` forms the erased call sites render. Variable values are bound as
//! `?` parameters; the replay matcher materializes them against the recorded
//! inline literals, so the token stream must stay identical.
use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use chrono::NaiveDateTime;

use super::super::teams_repository::{KIND_COLUMNS, KindRow as ComponentRow};
use crate::bots::repository::BotRow;

use wegent_backend_persistence::sql_support::StatementArg;
use wegent_resource_store::kind_rows::{
    NamedKindRow, ReferencedCapabilityRow, named_kind_rows, named_kind_rows_statement,
    referenced_listing, referenced_user_listing_statement,
};

/// One `kinds` row with the full `db.query(Kind)` projection.
#[derive(Debug, Clone, FromMysqlRow)]
pub(crate) struct KindRow {
    #[mysql(rename = "kinds_id")]
    pub id: i64,
    #[mysql(rename = "kinds_user_id")]
    pub user_id: i64,
    #[mysql(rename = "kinds_name")]
    pub name: String,
    #[mysql(rename = "kinds_namespace")]
    pub namespace: String,
    #[mysql(rename = "kinds_json")]
    pub json: Json<OpaqueJson>,
    #[mysql(rename = "kinds_is_active")]
    pub is_active: i8,
    #[mysql(rename = "kinds_created_at")]
    pub created_at: NaiveDateTime,
    #[mysql(rename = "kinds_updated_at")]
    pub updated_at: NaiveDateTime,
}

impl KindRow {
    /// The five-column component projection `_convert_to_bot_dict` consumes.
    pub(crate) fn component(&self) -> ComponentRow {
        ComponentRow {
            kinds_id: self.id,
            kinds_user_id: self.user_id,
            kinds_name: self.name.clone(),
            kinds_namespace: self.namespace.clone(),
            kinds_json: self.json.clone(),
        }
    }

    /// The `BotRow` projection for `_convert_to_bot_dict`.
    pub(crate) fn bot(&self) -> BotRow {
        BotRow {
            id: self.id,
            user_id: self.user_id,
            name: self.name.clone(),
            namespace: self.namespace.clone(),
            json: self.json.clone(),
            is_active: self.is_active,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

/// `kindReader.get_by_id` / `TeamShareService._get_active_team`: one active
/// Team by id (`Kind.is_active.is_(True)` renders `IS true`).
pub(crate) async fn team_by_id<M: Mysql>(mysql: &M, team_id: i64) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \n\
                 WHERE kinds.id = ? AND kinds.kind = 'Team' AND kinds.is_active IS true \n LIMIT 1"
            )
            .as_str(),
            (team_id,),
        )
        .await
}

/// `BotKindsService.get_by_id_and_user`: one active Bot by id
/// (`Kind.is_active == True` renders `= true`).
pub(crate) async fn bot_by_id<M: Mysql>(mysql: &M, bot_id: i64) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \n\
                 WHERE kinds.id = ? AND kinds.kind = 'Bot' AND kinds.is_active = true \n LIMIT 1"
            )
            .as_str(),
            (bot_id,),
        )
        .await
}

/// `_get_bot_components`' Ghost read. A group Bot drops the owner filter, so
/// any owner's Ghost in the namespace resolves.
pub(crate) async fn ghost_by_ref<M: Mysql>(
    mysql: &M,
    name: &str,
    namespace: &str,
    owner_id: Option<i64>,
) -> MysqlResult<Option<KindRow>> {
    match owner_id {
        Some(owner_id) => {
            mysql
                .fetch_optional(
                    format!(
                        "SELECT {KIND_COLUMNS} \nFROM kinds \n\
                         WHERE kinds.kind = 'Ghost' AND kinds.name = ? \
                         AND kinds.namespace = ? AND kinds.is_active = true \
                         AND kinds.user_id = ? \n LIMIT 1"
                    )
                    .as_str(),
                    (name, namespace, owner_id),
                )
                .await
        }
        None => {
            mysql
                .fetch_optional(
                    format!(
                        "SELECT {KIND_COLUMNS} \nFROM kinds \n\
                         WHERE kinds.kind = 'Ghost' AND kinds.name = ? \
                         AND kinds.namespace = ? AND kinds.is_active = true \n LIMIT 1"
                    )
                    .as_str(),
                    (name, namespace),
                )
                .await
        }
    }
}

/// `bot_kinds._get_model_by_name` auto-detection: the owner's private Model.
pub(crate) async fn model_by_owner<M: Mysql>(
    mysql: &M,
    name: &str,
    namespace: &str,
    owner_id: i64,
) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \n\
                 WHERE kinds.user_id = ? AND kinds.kind = 'Model' AND kinds.name = ? \
                 AND kinds.namespace = ? AND kinds.is_active IS true \n LIMIT 1"
            )
            .as_str(),
            (owner_id, name, namespace),
        )
        .await
}

/// `bot_kinds._get_model_by_name`'s public fallback (`user_id = 0`).
pub(crate) async fn public_model_by_name<M: Mysql>(
    mysql: &M,
    name: &str,
    namespace: &str,
) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \n\
                 WHERE kinds.user_id = 0 AND kinds.kind = 'Model' AND kinds.name = ? \
                 AND kinds.namespace = ? AND kinds.is_active IS true \n LIMIT 1"
            )
            .as_str(),
            (name, namespace),
        )
        .await
}

/// `ExecutionCapabilityLookup`'s direct batched read for one requested name:
/// the `named_kind_rows` derived relation with the scope filters appended.
pub(crate) async fn named_kind_row<M: Mysql>(
    mysql: &M,
    name: &str,
    filters: &str,
    arguments: Vec<StatementArg>,
) -> MysqlResult<Option<NamedKindRow>> {
    let statement = named_kind_rows_statement(&[name.to_owned()], filters);
    Ok(named_kind_rows(mysql, &statement, arguments)
        .await?
        .into_iter()
        .next())
}

/// `list_referenced_capabilities_by_namespace`'s `default` scope: the approved
/// Shells referenced into the caller's user target, in Kind-id order.
pub(crate) async fn referenced_user_shells<M: Mysql>(
    mysql: &M,
    user_id: i64,
) -> MysqlResult<Vec<ReferencedCapabilityRow>> {
    let statement = referenced_user_listing_statement("Shell", user_id);
    referenced_listing(mysql, &statement, Vec::new()).await
}

/// `list_referenced_capabilities_by_namespace`'s group scope: the approved
/// Shells referenced into one namespace target.
pub(crate) async fn referenced_namespace_shells<M: Mysql>(
    mysql: &M,
    namespace_id: i64,
) -> MysqlResult<Vec<ReferencedCapabilityRow>> {
    let statement = wegent_resource_store::kind_rows::referenced_namespace_listing_statement(
        "Shell",
        &[namespace_id],
    );
    referenced_listing(mysql, &statement, Vec::new()).await
}

/// `Namespace.name` -> id for a non-default reference scope.
pub(crate) async fn namespace_id_by_name<M: Mysql>(
    mysql: &M,
    namespace: &str,
) -> MysqlResult<Option<i64>> {
    #[derive(FromMysqlRow)]
    struct Row {
        namespace_id: i64,
        namespace_name: String,
    }
    let statement =
        wegent_resource_store::kind_rows::namespace_ids_by_names_statement(&[namespace.to_owned()]);
    let rows: Vec<Row> = mysql.fetch_all(statement, ()).await?;
    Ok(rows
        .into_iter()
        .find(|row| row.namespace_name == namespace)
        .map(|row| row.namespace_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    /// `_get_resource`'s Team read keeps the source's `IS true` rendering.
    #[tokio::test]
    async fn team_by_id_renders_the_recorded_team_predicate() {
        let mysql = KindQueryCapture::default();
        let team = team_by_id(&mysql, 265_261).await.unwrap();
        assert!(team.is_none());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0]
            .sql
            .contains("FROM kinds WHERE kinds.id = ? AND kinds.kind = 'Team' AND kinds.is_active IS true LIMIT 1"));
        assert_eq!(queries[0].first_integer, Some(265_261));
    }

    /// `get_by_id_and_user`'s Bot read renders `is_active = true`.
    #[tokio::test]
    async fn bot_by_id_renders_the_recorded_bot_predicate() {
        let mysql = KindQueryCapture::default();
        let bot = bot_by_id(&mysql, 265_260).await.unwrap();
        assert!(bot.is_none());
        let queries = mysql.queries();
        assert!(queries[0]
            .sql
            .contains("FROM kinds WHERE kinds.id = ? AND kinds.kind = 'Bot' AND kinds.is_active = true LIMIT 1"));
    }

    /// `ExecutionCapabilityLookup` reads keep the requested-names derived
    /// relation instead of a direct `kinds.name` predicate.
    #[tokio::test]
    async fn named_shell_rows_join_the_requested_name_relation() {
        let mysql = KindQueryCapture::default();
        let row = named_kind_row(
            &mysql,
            "Chat",
            "kinds.kind = 'Shell' AND kinds.user_id = 2009 AND kinds.namespace = 'default'",
            Vec::new(),
        )
        .await
        .unwrap();
        assert!(row.is_none());
        let queries = mysql.queries();
        let sql = &queries[0].sql;
        assert!(sql.contains(
            "FROM (SELECT 'Chat' AS name) AS anon_1 INNER JOIN kinds ON kinds.name = anon_1.name"
        ));
        assert!(sql.contains("WHERE kinds.is_active IS true AND kinds.kind = 'Shell'"));
        assert!(
            sql.contains("kinds.user_id = 2009 AND kinds.namespace = 'default' ORDER BY kinds.id")
        );
    }

    /// The approved reference listing joins the user target and orders by id.
    #[tokio::test]
    async fn referenced_shells_read_the_approved_user_reference() {
        let mysql = KindQueryCapture::default();
        let rows = referenced_user_shells(&mysql, 2009).await.unwrap();
        assert!(rows.is_empty());
        let queries = mysql.queries();
        let sql = &queries[0].sql;
        assert!(sql.contains(
            "FROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id"
        ));
        assert!(sql.contains(
            "resource_members.resource_type = 'Shell' AND resource_members.status = 'approved'"
        ));
        assert!(sql.contains(
            "resource_members.entity_type = 'user' AND resource_members.entity_id IN ('2009')"
        ));
        assert!(sql.contains("kinds.user_id != 0 AND kinds.is_active IS true ORDER BY kinds.id"));
    }

    /// The direct model reads keep the source's `name`/`namespace` order and
    /// `IS true` rendering.
    #[tokio::test]
    async fn model_reads_match_the_recorded_predicates() {
        let mysql = KindQueryCapture::default();
        model_by_owner(&mysql, "model", "default", 2009)
            .await
            .unwrap();
        public_model_by_name(&mysql, "model", "default")
            .await
            .unwrap();
        let queries = mysql.queries();
        assert!(queries[0].sql.contains(
            "WHERE kinds.user_id = ? AND kinds.kind = 'Model' AND kinds.name = ? \
             AND kinds.namespace = ? AND kinds.is_active IS true LIMIT 1"
        ));
        assert!(queries[1].sql.contains(
            "WHERE kinds.user_id = 0 AND kinds.kind = 'Model' AND kinds.name = ? \
             AND kinds.namespace = ? AND kinds.is_active IS true LIMIT 1"
        ));
    }
}
