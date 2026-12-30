// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! SQL row loads for `GET /api/tasks/{task_id}/skills`, mirroring the
//! source SQLAlchemy renderings token for token: full labeled
//! `{table}_{column}` projections and the direct public tables selected by
//! the open-source readers.
use crate::request_sql::{RequestSql, RouteKey, fetch_all_as, fetch_optional_as};
use crate::sql_support::StatementArg;
use crate::task_store::TaskStore;
use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};
use chrono::NaiveDateTime;

/// `kinds` column list rendered by `db.query(Kind)`.
const KIND_COLUMNS: &str = "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at";

/// A `tasks_{:04}` row selected with the full labeled projection.
#[derive(Debug)]
pub struct TaskRow {
    pub user_id: i64,
    pub json: OpaqueJson,
    pub project_id: Option<i64>,
}

/// One `kinds` row for every kind the skills chain loads (Team, Bot, Ghost,
/// Skill, SkillBinding, Subscription).
#[derive(Debug, Clone, FromMysqlRow)]
pub struct KindRow {
    pub kinds_id: i64,
    pub kinds_user_id: i64,
    #[allow(dead_code)]
    pub kinds_kind: String,
    #[allow(dead_code)]
    pub kinds_name: String,
    pub kinds_namespace: String,
    pub kinds_json: brz_mysql::Json<OpaqueJson>,
    #[allow(dead_code)]
    pub kinds_is_active: i8,
    #[allow(dead_code)]
    pub kinds_created_at: NaiveDateTime,
    #[allow(dead_code)]
    pub kinds_updated_at: NaiveDateTime,
}

/// `background_executions` row (`db.query(BackgroundExecution).filter(
/// task_id).order_by(created_at.desc()).first()`); only `subscription_id`
/// is consumed.
#[derive(Debug, FromMysqlRow)]
pub struct BackgroundExecutionRow {
    #[allow(dead_code)]
    pub background_executions_id: i64,
    pub background_executions_subscription_id: i64,
}

/// `task_store.get_active_task`: the active `Task` row for `task_id`.
pub async fn get_active_task(
    task_store: &dyn TaskStore,
    task_id: i64,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store.get_active_task(task_id).await?;
    row.as_ref().map(decode_task_row).transpose()
}

/// `task_access_store._get_accessible_task`: the active `Task` row the access
/// store authorizes the viewer against.
pub async fn get_accessible_task(
    task_store: &dyn TaskStore,
    task_id: i64,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store.get_accessible_task(task_id).await?;
    row.as_ref().map(decode_task_row).transpose()
}

fn decode_task_row(row: &brz_mysql::MysqlRow) -> MysqlResult<TaskRow> {
    Ok(TaskRow {
        user_id: row.get_required("user_id")?,
        json: row.get_required::<brz_mysql::Json<OpaqueJson>>("json")?.0,
        project_id: row.get("project_id")?,
    })
}

/// `KindReader.get_personal`: owned by `user_id` in namespace `default`.
pub async fn kinds_personal<M>(
    mysql: &M,
    user_id: i64,
    kind: &str,
    namespace: &str,
    name: &str,
) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = ? \
             AND kinds.kind = '{kind}' AND kinds.name = '{escaped}' \
             AND kinds.namespace = '{namespace}' AND kinds.is_active = true \n LIMIT 1",
                escaped = escape_sql_string(name)
            ),
            (user_id,),
        )
        .await
}

/// The shared-team id-list hit (`_get_team` step 2): the matching active
/// Team among the shared ids. `ids` keeps the cached list's order.
pub async fn team_by_shared_ids_on(
    sql: &mut dyn RequestSql,
    ids: &[i64],
    namespace: &str,
    name: &str,
) -> MysqlResult<Option<KindRow>> {
    fetch_optional_as(
        sql,
        RouteKey::None,
        &team_by_shared_ids_statement(ids, namespace, name),
        Vec::new(),
    )
    .await
}

/// The shared-id Team read's statement; `ids` keeps the cached list's order
/// and the namespace/name literals are escaped like the source's rendering.
fn team_by_shared_ids_statement(ids: &[i64], namespace: &str, name: &str) -> String {
    let list = ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<String>>()
        .join(", ");
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id IN ({list}) \
         AND kinds.kind = 'Team' AND kinds.namespace = '{namespace}' \
         AND kinds.name = '{escaped}' AND kinds.is_active = true \n LIMIT 1",
        escaped = escape_sql_string(name)
    )
}

/// `sharedTeamReader.get_shared_team_ids`: approved Team memberships for a
/// user. The open-source reader performs this query directly; cache-backed
/// implementations belong to the internal crate.
pub async fn shared_team_ids_on(sql: &mut dyn RequestSql, user_id: i64) -> MysqlResult<Vec<i64>> {
    let rows: Vec<ResourceIdRow> = fetch_all_as(
        sql,
        RouteKey::None,
        shared_team_ids_statement(),
        vec![StatementArg::Str(user_id.to_string())],
    )
    .await?;
    Ok(rows.into_iter().map(|row| row.resource_id).collect())
}

/// One `resource_members.resource_id` row.
#[derive(FromMysqlRow)]
struct ResourceIdRow {
    #[mysql(rename = "resource_members_resource_id")]
    resource_id: i64,
}

/// `sharedTeamReader.get_shared_team_ids`'s statement; the entity id is bound
/// as the string the source renders.
fn shared_team_ids_statement() -> &'static str {
    "SELECT resource_members.resource_id AS resource_members_resource_id \
     \nFROM resource_members \
     \nWHERE resource_members.resource_type IN ('Team', 'TEAM') \
     AND resource_members.entity_type = 'user' \
     AND resource_members.entity_id = ? \
     AND resource_members.status IN ('approved', 'APPROVED')"
}

/// `KindReader.get_public`: `user_id = 0`; the deployed reader drops the
/// namespace predicate (the recorded public-Skill fallback carries no
/// `kinds.namespace` filter).
pub async fn kinds_public<M>(
    mysql: &M,
    kind: &str,
    namespace: &str,
    name: &str,
) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    let _ = namespace;
    mysql
        .fetch_optional(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = 0 \
             AND kinds.kind = '{kind}' \
             AND kinds.name = '{escaped}' AND kinds.is_active = true \n LIMIT 1",
                escaped = escape_sql_string(name)
            ),
            (),
        )
        .await
}

/// Each row is either the viewer's own approved grant or one eligible
/// entity binding. A direct grant shadows all entity roles for that Team.
#[derive(FromMysqlRow, serde::Serialize)]
pub(super) struct TeamGrant {
    pub team_id: i64,
    pub owner_id: i64,
    pub member_id: i64,
    pub entity_type: String,
    pub entity_id: String,
    pub member_role: String,
}

pub(super) async fn shared_team_grants_on(
    sql: &mut dyn RequestSql,
    user_id: i64,
    name: &str,
) -> MysqlResult<Vec<TeamGrant>> {
    // uniq_resource_members_entity bounds the direct join to one row per Team.
    // Non-default namespaces have a separate native group-role check.
    fetch_all_as(
        sql,
        RouteKey::None,
        "SELECT kinds.id AS team_id, kinds.user_id AS owner_id, \
         COALESCE(viewer.id,binding.id) AS member_id, \
         COALESCE(viewer.entity_type,binding.entity_type) AS entity_type, \
         COALESCE(viewer.entity_id,binding.entity_id) AS entity_id, \
         COALESCE(viewer.`role`,binding.`role`) AS member_role \
         FROM kinds LEFT JOIN resource_members AS viewer \
         ON viewer.resource_type='Team' AND viewer.resource_id=kinds.id \
         AND viewer.entity_type='user' AND viewer.entity_id=? \
         AND viewer.status IN ('approved','APPROVED') \
         LEFT JOIN resource_members AS binding ON viewer.id IS NULL \
         AND binding.resource_type='Team' AND binding.resource_id=kinds.id \
         AND binding.entity_type NOT IN ('user','') AND binding.entity_id IS NOT NULL \
         AND binding.status IN ('approved','APPROVED') \
         WHERE (kinds.user_id NOT IN (0, ?)) AND kinds.kind = 'Team' \
         AND kinds.namespace='default' AND kinds.name=? AND kinds.is_active=true \
         AND (viewer.id IS NOT NULL OR binding.id IS NOT NULL)",
        vec![
            StatementArg::Str(user_id.to_string()),
            StatementArg::Int(user_id),
            StatementArg::Str(name.to_owned()),
        ],
    )
    .await
}

/// Only expose the document while the exact grant is still approved. A new
/// direct grant shadows entity grants, including when its role is insufficient.
/// Keep all eligible grants so a renamed Team or revoked share can be skipped.
pub(super) async fn authorized_team_on(
    sql: &mut dyn RequestSql,
    mut authorized: Vec<TeamGrant>,
    unresolved: Vec<TeamGrant>,
    failure: Option<brz_mysql::MysqlError>,
    user_id: i64,
    name: &str,
) -> MysqlResult<Option<KindRow>> {
    if authorized.is_empty() && unresolved.is_empty() {
        return Ok(None);
    }
    // Rank unresolved grants alongside known matches after the live recheck.
    // Ordinality puts a proven match first on the same Team. An unresolved
    // winner blocks older Teams without exposing the winner's document.
    let matched_count = authorized.len() as i64;
    authorized.extend(unresolved);
    let grants = serde_json::to_string(&authorized).expect("Team grant fields serialize");
    let winner = sql.fetch_optional_row(
        RouteKey::None,
        &format!(
            "SELECT {KIND_COLUMNS} FROM (SELECT kinds.id, permitted.seq FROM JSON_TABLE(?, '$[*]' COLUMNS(\
             seq FOR ORDINALITY, team_id BIGINT PATH '$.team_id', owner_id BIGINT PATH '$.owner_id', \
             member_id BIGINT PATH '$.member_id', entity_type VARCHAR(20) PATH '$.entity_type', \
             entity_id VARCHAR(100) PATH '$.entity_id', member_role VARCHAR(20) PATH '$.member_role')) permitted \
             JOIN kinds ON kinds.id=permitted.team_id AND kinds.user_id=permitted.owner_id \
             JOIN resource_members AS current_grant ON current_grant.id=permitted.member_id \
             AND current_grant.resource_type='Team' AND current_grant.resource_id=kinds.id \
             AND current_grant.status IN ('approved','APPROVED') \
             AND CAST(current_grant.entity_type AS BINARY)=CAST(permitted.entity_type AS BINARY) \
             AND CAST(current_grant.entity_id AS BINARY)=CAST(permitted.entity_id AS BINARY) \
             AND CAST(current_grant.`role` AS BINARY)=CAST(permitted.member_role AS BINARY) \
             LEFT JOIN resource_members AS viewer ON viewer.resource_type='Team' \
             AND viewer.resource_id=kinds.id AND viewer.entity_type='user' AND viewer.entity_id=? \
             AND viewer.status IN ('approved','APPROVED') \
             WHERE kinds.kind='Team' AND kinds.namespace='default' AND kinds.name=? \
             AND (viewer.id=current_grant.id OR (viewer.id IS NULL AND current_grant.entity_type!='user')) \
             AND kinds.is_active=true ORDER BY kinds.updated_at DESC, kinds.id DESC, permitted.seq LIMIT 1) winner \
             LEFT JOIN kinds ON kinds.id=winner.id AND winner.seq<=?"
        ),
        vec![StatementArg::Str(grants), StatementArg::Str(user_id.to_string()), StatementArg::Str(name.to_owned()), StatementArg::Int(matched_count)],
    )
    .await?;
    // No ranked row means all grants disappeared. A row with no joined
    // document means the best live candidate still needs a failed resolver.
    let Some(row) = winner else {
        return Ok(None);
    };
    if let Some(error) = failure
        && row.get::<i64>("kinds_id")?.is_none()
    {
        return Err(error);
    }
    KindRow::from_mysql_row(row).map(Some)
}

/// One `resource_members.role` row.
#[derive(FromMysqlRow)]
struct MemberRoleRow {
    #[mysql(rename = "resource_members_role")]
    role: Option<String>,
}

/// `UnifiedShareService.check_permission`'s member query
/// (`TeamShareService`, resource type `Team`): the latest approved Team
/// membership row for the user (full `ResourceMember` projection; only the
/// role is consumed).
pub async fn team_share_member_row<M>(
    mysql: &M,
    team_id: i64,
    user_id: i64,
) -> MysqlResult<Option<String>>
where
    M: Mysql,
{
    let row: Option<MemberRoleRow> = mysql
        .fetch_optional(
            &team_share_member_row_statement(),
            (team_id, user_id.to_string()),
        )
        .await?;
    Ok(row.and_then(|row| row.role))
}

/// [`team_share_member_row`] on the caller's request SQL handle.
pub async fn team_share_member_row_on(
    sql: &mut dyn RequestSql,
    team_id: i64,
    user_id: i64,
) -> MysqlResult<Option<String>> {
    let row: Option<MemberRoleRow> = fetch_optional_as(
        sql,
        RouteKey::None,
        &team_share_member_row_statement(),
        vec![
            StatementArg::Int(team_id),
            StatementArg::Str(user_id.to_string()),
        ],
    )
    .await?;
    Ok(row.and_then(|row| row.role))
}

/// The share-permission member statement (full `ResourceMember` projection).
fn team_share_member_row_statement() -> String {
    format!(
        "SELECT {} \nFROM resource_members \n\
         WHERE resource_members.resource_type IN ('Team') \
         AND resource_members.resource_id = ? \
         AND resource_members.entity_type = 'user' \
         AND resource_members.entity_id = ? \
         AND resource_members.status IN ('approved', 'APPROVED') \
         ORDER BY CASE WHEN (resource_members.resource_type = 'Team') THEN 1 ELSE 0 END DESC, \
         resource_members.updated_at DESC \n LIMIT 1",
        wegent_access::group_queries::MEMBER_COLUMNS
    )
}

/// One non-user Team binding row.
#[derive(FromMysqlRow)]
struct TeamEntityRow {
    #[mysql(rename = "resource_members_entity_type")]
    entity_type: String,
    #[mysql(rename = "resource_members_entity_id")]
    entity_id: String,
    #[mysql(rename = "resource_members_role")]
    role: Option<String>,
}

/// `UnifiedShareService.check_entity_permission`'s entity query: the
/// approved non-user member bindings of the Team with their stored roles.
pub async fn team_share_entity_rows<M>(
    mysql: &M,
    team_id: i64,
) -> MysqlResult<Vec<(String, String, Option<String>)>>
where
    M: Mysql,
{
    let rows: Vec<TeamEntityRow> = mysql
        .fetch_all(team_share_entity_rows_statement(team_id), ())
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| (row.entity_type, row.entity_id, row.role))
        .collect())
}

/// [`team_share_entity_rows`] on the caller's request SQL handle.
pub async fn team_share_entity_rows_on(
    sql: &mut dyn RequestSql,
    team_id: i64,
) -> MysqlResult<Vec<(String, String, Option<String>)>> {
    let statement = team_share_entity_rows_statement(team_id);
    let rows: Vec<TeamEntityRow> =
        fetch_all_as(sql, RouteKey::None, &statement, Vec::new()).await?;
    Ok(rows
        .into_iter()
        .map(|row| (row.entity_type, row.entity_id, row.role))
        .collect())
}

/// The approved non-user Team binding statement. The Team id is inlined so
/// the read runs as the source's text-protocol statement.
fn team_share_entity_rows_statement(team_id: i64) -> String {
    format!(
        "SELECT resource_members.entity_type AS resource_members_entity_type, \
         resource_members.entity_id AS resource_members_entity_id, \
         resource_members.`role` AS resource_members_role \nFROM resource_members \n\
         WHERE resource_members.resource_type IN ('Team') \
         AND resource_members.resource_id = {team_id} \
         AND resource_members.entity_type != 'user' \
         AND resource_members.entity_type != '' \
         AND resource_members.entity_id IS NOT NULL \
         AND resource_members.status IN ('approved', 'APPROVED')"
    )
}

/// `TeamShareService._get_active_team`: the active Team row by id
/// (`is_active IS true` rendering). `_get_resource` reads it before the share
/// checks, and `check_permission`'s group pass reuses its namespace.
pub async fn team_share_active_team<M>(mysql: &M, team_id: i64) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(team_share_active_team_statement(), (team_id,))
        .await
}

/// [`team_share_active_team`] on the caller's request SQL handle.
pub async fn team_share_active_team_on(
    sql: &mut dyn RequestSql,
    team_id: i64,
) -> MysqlResult<Option<KindRow>> {
    fetch_optional_as(
        sql,
        RouteKey::None,
        &team_share_active_team_statement(),
        vec![StatementArg::Int(team_id)],
    )
    .await
}

/// The active Team-by-id statement.
fn team_share_active_team_statement() -> String {
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = ? \
         AND kinds.kind = 'Team' AND kinds.is_active IS true \n LIMIT 1"
    )
}

/// `skill_binding_service.list_user_default_bindings`: the user's active
/// SkillBinding rows in the `default` namespace, newest first.
pub async fn user_default_bindings<M>(mysql: &M, user_id: i64) -> MysqlResult<Vec<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_all(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = ? \
             AND kinds.kind = 'SkillBinding' AND kinds.namespace = 'default' \
             AND kinds.is_active = true ORDER BY kinds.created_at DESC"
            ),
            (user_id,),
        )
        .await
}

/// `skill_binding_service.list_group_bindings`: the group namespace's active
/// SkillBinding rows, newest first (`Kind.namespace == group_namespace` and
/// the truthy `Kind.is_active` render as `= '...'` and `= true`).
pub async fn group_bindings<M>(mysql: &M, group_namespace: &str) -> MysqlResult<Vec<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_all(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = 'SkillBinding' \
             AND kinds.namespace = '{escaped}' AND kinds.is_active = true \
             ORDER BY kinds.created_at DESC",
                escaped = escape_sql_string(group_namespace)
            ),
            (),
        )
        .await
}

/// `namespace` column list rendered by `db.query(Namespace)`.
const NAMESPACE_COLUMNS: &str = "namespace.id AS namespace_id, \
     namespace.name AS namespace_name, namespace.display_name AS namespace_display_name, \
     namespace.owner_user_id AS namespace_owner_user_id, \
     namespace.visibility AS namespace_visibility, \
     namespace.description AS namespace_description, \
     namespace.level AS namespace_level, namespace.is_active AS namespace_is_active, \
     namespace.created_at AS namespace_created_at, \
     namespace.updated_at AS namespace_updated_at";

/// One `namespace` row (`db.query(Namespace)` full labeled projection).
// Migrated from the Python source; not yet wired into the gateway. The
// unread columns keep the decoded row shape identical to the source query.
#[derive(Debug, FromMysqlRow)]
pub struct NamespaceRow {
    #[allow(dead_code)]
    pub namespace_id: i64,
    #[allow(dead_code)]
    pub namespace_name: String,
    #[allow(dead_code)]
    pub namespace_display_name: Option<String>,
    #[allow(dead_code)]
    pub namespace_owner_user_id: Option<i64>,
    #[allow(dead_code)]
    pub namespace_visibility: String,
    #[allow(dead_code)]
    pub namespace_description: Option<String>,
    #[allow(dead_code)]
    pub namespace_level: Option<String>,
    #[allow(dead_code)]
    pub namespace_is_active: Option<i8>,
    #[allow(dead_code)]
    pub namespace_created_at: Option<NaiveDateTime>,
    #[allow(dead_code)]
    pub namespace_updated_at: Option<NaiveDateTime>,
}

/// `GroupReader.get_by_name` (the base reader behind the cached group
/// reader): the active namespace with this exact name. The source filter
/// `Namespace.is_active == True` renders as `namespace.is_active = true`.
pub async fn namespace_by_name<M>(mysql: &M, name: &str) -> MysqlResult<Option<NamespaceRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(&namespace_by_name_statement(name), ())
        .await
}

/// [`namespace_by_name`] on the caller's request SQL handle.
pub async fn namespace_by_name_on(
    sql: &mut dyn RequestSql,
    name: &str,
) -> MysqlResult<Option<NamespaceRow>> {
    fetch_optional_as(
        sql,
        RouteKey::None,
        &namespace_by_name_statement(name),
        Vec::new(),
    )
    .await
}

/// The `GroupReader.get_by_name` statement, with the name inlined.
pub fn namespace_by_name_statement(name: &str) -> String {
    format!(
        "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name = '{escaped}' \
         AND namespace.is_active = true \n LIMIT 1",
        escaped = escape_sql_string(name)
    )
}

pub(super) enum SkillScope<'a> {
    Personal(i64),
    Group(&'a str),
    Bound(&'a [i64]),
}

/// Preserve the database's case/accent matching and per-name LIMIT 1. Keep the
/// original spelling as the map key even when two names match the same row.
pub(super) async fn named_skills<M: Mysql>(
    mysql: &M,
    names: &[String],
    scope: SkillScope<'_>,
) -> MysqlResult<Vec<(String, KindRow)>> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    // Single-name execution requests can use the indexed point lookups directly.
    if let [name] = names {
        let row = match scope {
            SkillScope::Personal(owner) => {
                kinds_personal(mysql, owner, "Skill", "default", name).await?
            }
            SkillScope::Group(namespace) => kinds_group(mysql, "Skill", namespace, name).await?,
            SkillScope::Bound(_) => return named_skill_batch(mysql, names, scope).await,
        };
        return Ok(row.into_iter().map(|row| (name.clone(), row)).collect());
    }
    named_skill_batch(mysql, names, scope).await
}

async fn named_skill_batch<M: Mysql>(
    mysql: &M,
    names: &[String],
    scope: SkillScope<'_>,
) -> MysqlResult<Vec<(String, KindRow)>> {
    let filter = match scope {
        SkillScope::Personal(owner) => {
            format!("kinds.user_id = {owner} AND kinds.namespace = 'default'")
        }
        SkillScope::Group(namespace) => {
            format!("kinds.namespace = '{}'", escape_sql_string(namespace))
        }
        SkillScope::Bound([]) => return Ok(Vec::new()),
        SkillScope::Bound(ids) => format!("kinds.id IN ({})", skill_ids(ids)),
    };
    // Keep JSON_UNQUOTE coercible in the predicate so kinds.name controls matching.
    // Cast only the result to clear the binary flag that prevents String decoding.
    let names = serde_json::to_string(names).expect("Skill names serialize");
    let rows: Vec<brz_mysql::MysqlRow> = mysql.fetch_all(
        format!("SELECT {KIND_COLUMNS}, CAST(JSON_UNQUOTE(requested.requested_name) AS CHAR CHARACTER SET utf8mb4) AS requested_name FROM JSON_TABLE(?, '$[*]' COLUMNS(\
            requested_name JSON PATH '$')) requested \
            JOIN LATERAL (SELECT kinds.* FROM kinds WHERE {filter} AND kinds.kind = 'Skill' \
            AND kinds.name = JSON_UNQUOTE(requested.requested_name) AND kinds.is_active = true LIMIT 1) kinds ON TRUE"),
        (names,),
    ).await?;
    rows.into_iter()
        .map(|row| {
            Ok((
                row.get_required("requested_name")?,
                KindRow::from_mysql_row(row)?,
            ))
        })
        .collect()
}

fn skill_ids(ids: &[i64]) -> String {
    ids.iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) async fn active_skills_by_ids<M: Mysql>(
    mysql: &M,
    ids: &[i64],
) -> MysqlResult<Vec<KindRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let list = skill_ids(ids);
    mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id IN ({list}) \
                 AND kinds.kind = 'Skill' AND kinds.is_active = true"
            ),
            (),
        )
        .await
}

/// `skill_binding_service._get_active_skill`: an active Skill by id.
pub async fn active_skill_by_id<M>(mysql: &M, skill_id: i64) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = ? \
             AND kinds.kind = 'Skill' AND kinds.is_active = true \n LIMIT 1"
            ),
            (skill_id,),
        )
        .await
}

/// `KindReader.get_group` for non-Team kinds.
pub async fn kinds_group<M>(
    mysql: &M,
    kind: &str,
    namespace: &str,
    name: &str,
) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = '{kind}' \
             AND kinds.name = '{escaped}' \
             AND kinds.namespace = '{namespace}' AND kinds.is_active = true \n LIMIT 1",
                escaped = escape_sql_string(name)
            ),
            (),
        )
        .await
}

/// `batch_load_kinds_by_refs` personal rows: the user's active kinds with
/// the given names in the `default` namespace. `names` keeps the caller's
/// order.
pub async fn kinds_by_names<M>(
    mysql: &M,
    user_id: i64,
    kind: &str,
    names: &[(String, String)],
) -> MysqlResult<Vec<KindRow>>
where
    M: Mysql,
{
    let list = names
        .iter()
        .map(|(_, name)| format!("'{}'", escape_sql_string(name)))
        .collect::<Vec<String>>()
        .join(", ");
    mysql
        .fetch_all(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = ? \
             AND kinds.kind = '{kind}' AND kinds.namespace = 'default' \
             AND kinds.name IN ({list}) AND kinds.is_active = true"
            ),
            (user_id,),
        )
        .await
}

/// `batch_load_kinds_by_refs` public rows (`user_id = 0`).
pub async fn public_kinds_by_names<M>(
    mysql: &M,
    kind: &str,
    names: &[(String, String)],
) -> MysqlResult<Vec<KindRow>>
where
    M: Mysql,
{
    let list = names
        .iter()
        .map(|(_, name)| format!("'{}'", escape_sql_string(name)))
        .collect::<Vec<String>>()
        .join(", ");
    mysql
        .fetch_all(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = 0 \
             AND kinds.kind = '{kind}' AND kinds.namespace = 'default' \
             AND kinds.name IN ({list}) AND kinds.is_active = true"
            ),
            (),
        )
        .await
}

/// `batch_load_kinds_by_refs` group rows (namespace-scoped).
pub async fn group_kinds_by_names<M>(
    mysql: &M,
    kind: &str,
    refs: &[(String, String)],
) -> MysqlResult<Vec<KindRow>>
where
    M: Mysql,
{
    let namespace_list = refs
        .iter()
        .map(|(namespace, _)| format!("'{}'", escape_sql_string(namespace)))
        .collect::<Vec<String>>()
        .join(", ");
    let name_list = refs
        .iter()
        .map(|(_, name)| format!("'{}'", escape_sql_string(name)))
        .collect::<Vec<String>>()
        .join(", ");
    mysql
        .fetch_all(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = '{kind}' \
             AND kinds.namespace IN ({namespace_list}) \
             AND kinds.name IN ({name_list}) AND kinds.is_active = true"
            ),
            (),
        )
        .await
}

/// `_get_subscription_skill_refs_for_task`: the latest background execution
/// for the task (only `subscription_id` is consumed; 0 means no
/// subscription).
pub async fn latest_background_execution<M>(
    mysql: &M,
    task_id: i64,
) -> MysqlResult<Option<BackgroundExecutionRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            "SELECT background_executions.id AS background_executions_id, \
         background_executions.user_id AS background_executions_user_id, \
         background_executions.subscription_id AS background_executions_subscription_id, \
         background_executions.task_id AS background_executions_task_id, \
         background_executions.inbox_message_id AS background_executions_inbox_message_id, \
         background_executions.trigger_type AS background_executions_trigger_type, \
         background_executions.trigger_reason AS background_executions_trigger_reason, \
         background_executions.prompt AS background_executions_prompt, \
         background_executions.status AS background_executions_status, \
         background_executions.result_summary AS background_executions_result_summary, \
         background_executions.error_message AS background_executions_error_message, \
         background_executions.retry_attempt AS background_executions_retry_attempt, \
         background_executions.version AS background_executions_version, \
         background_executions.started_at AS background_executions_started_at, \
         background_executions.completed_at AS background_executions_completed_at, \
         background_executions.created_at AS background_executions_created_at, \
         background_executions.updated_at AS background_executions_updated_at \n\
         FROM background_executions \nWHERE background_executions.task_id = ? \
         ORDER BY background_executions.created_at DESC \n LIMIT 1",
            (task_id,),
        )
        .await
}

/// The subscription Kind row by id (`_get_subscription_skill_refs_for_task`
/// step 2).
pub async fn subscription_by_id<M>(mysql: &M, subscription_id: i64) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            &format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = ? \
             AND kinds.kind = 'Subscription' AND kinds.is_active = true \n LIMIT 1"
            ),
            (subscription_id,),
        )
        .await
}

/// Escape one string literal with MySQL's default quoting rules (the same
/// helper the personal-list flow uses for inline COM_QUERY literals).
///
/// Only the escape-worthy characters are rewritten; every other character —
/// including multi-byte UTF-8 — is copied through unchanged, so the rendered
/// literal carries the same bytes the source SQLAlchemy driver emitted for a
/// non-ASCII name.
fn escape_sql_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\'' => out.push_str("\\'"),
            '\\' => out.push_str("\\\\"),
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{1a}' => out.push_str("\\Z"),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_single_quotes_and_backslashes() {
        assert_eq!(escape_sql_string("a'b"), "a\\'b");
        assert_eq!(escape_sql_string("a\\b"), "a\\\\b");
        assert_eq!(escape_sql_string("wegent-chat"), "wegent-chat");
    }

    #[test]
    fn keeps_multibyte_characters_intact() {
        // Recorded group query `Copy of 示例分组 (3)`: the source literal
        // carries the UTF-8 bytes, so the escaped literal must reproduce the
        // name instead of one Latin-1 character per byte.
        let name = "Copy of 示例分组 (3)";
        assert_eq!(escape_sql_string(name), name);
        assert_eq!(escape_sql_string("WB-9898示例数据"), "WB-9898示例数据");
        assert_eq!(escape_sql_string("emoji \u{1f600}"), "emoji \u{1f600}");
    }

    /// `TeamShareService._get_active_team` renders the recorded
    /// `kinds.is_active IS true` projection (recorded group-team case
    /// `2b56b8bb-16be-4c3e-b370-342ef489d80c`), whose row also carries the
    /// `user_id` that `_get_resource` compares against the requester.
    #[tokio::test]
    async fn active_team_read_renders_the_recorded_statement() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        assert!(
            team_share_active_team(&mysql, 254_636)
                .await
                .expect("the capture answers")
                .is_none()
        );
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1, "{queries:?}");
        assert_eq!(queries[0].args, 1, "{queries:?}");
        assert!(
            queries[0].sql.contains(
                "FROM kinds WHERE kinds.id = ? AND kinds.kind = 'Team' \
                 AND kinds.is_active IS true LIMIT 1"
            ),
            "{}",
            queries[0].sql
        );
        assert!(
            queries[0].sql.contains("kinds.user_id AS kinds_user_id"),
            "{}",
            queries[0].sql
        );
    }
}
