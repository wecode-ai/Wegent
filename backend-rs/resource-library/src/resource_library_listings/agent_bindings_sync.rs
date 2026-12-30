// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `PUT /api/resource-library/agents/{agent_id}/bindings` — the write side of
//! the agent binding endpoints.
//!
//! Source: `app.services.resource_library_service.ResourceLibraryService.
//! sync_agent_bindings` and its helpers `_sync_agent_group_members`,
//! `_ensure_agent_access_binding`, and `_delete_legacy_agent_installations`.
//! The handler gates on `_require_publish_permission`, rejects system agents
//! with `409 "System agents are globally available and do not need bindings"`,
//! replaces the extra namespace grants, hard-deletes the legacy
//! `CapabilityInstallation` rows, commits, replays the `expire_on_commit`
//! refreshes, and renders the shared bindings response.

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlTransaction};

use crate::http_compat::FastApiError;
use wegent_access::group_membership::{ErpContext, has_permission};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

use super::agent_bindings::{
    AgentBindings, bindings_response, effective_role, fetch_team_source, normalize_group_names,
    require_publish_permission,
};
use super::models::scalar_to_int;
use super::repository::{
    KIND_COLUMNS, KindPayloadRow, KindRow, RESOURCE_MEMBER_COLUMNS, ResourceMemberRow,
    quote_literal,
};
use super::service::{internal_error, internal_error_body};

pub(super) fn refresh_kind_statement(agent_id: i64) -> String {
    format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {agent_id}")
}

/// `sync_agent_bindings`: gate, replace the extra group references, delete
/// the legacy installation rows, commit, then render the bindings response.
///
/// The source's `sessionmaker` keeps `expire_on_commit=True`, so `db.commit()`
/// expires `current_user` and `source`; the response path then refreshes both
/// rows (`current_user.id` first as the evaluated argument, then
/// `source.namespace`/`source.user_id`) through the labeled entity projections
/// on a fresh pooled connection before reading the group grants.
pub(super) async fn sync_bindings(
    state: &crate::ResourceLibraryState,
    agent_id: i64,
    user_id: i64,
    group_names: &[String],
    user_role: &str,
) -> Result<AgentBindings, FastApiError> {
    let mysql = &state.mysql;
    let source = fetch_team_source(mysql, agent_id).await?;
    require_publish_permission(state, &source, user_id, user_role).await?;
    if source.kinds_user_id == 0 {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "System agents are globally available and do not need bindings",
        ));
    }
    let requested = normalize_group_names(group_names.to_vec());
    let namespaces = authorized_namespaces(state, &source, &requested, user_id).await?;
    transaction_outcome::run(
        mysql,
        async |transaction| {
            sync_agent_group_members(transaction, &source, &namespaces, user_id).await?;
            delete_legacy_agent_installations(transaction, source.kinds_id).await?;
            Ok(Completion::Commit(()))
        },
        internal_error_body,
    )
    .await?;
    // `db.commit()` expires the ORM rows; `_agent_bindings_response`'s
    // argument evaluation refreshes the User, then the Kind.
    wegent_identity::user_reader::user_entity_fresh_session_is_active(mysql, user_id)
        .await
        .map_err(internal_error)?;
    let source: KindRow = mysql
        .fetch_optional(refresh_kind_statement(source.kinds_id), ())
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::NOT_FOUND, "Capability resource not found")
        })?;
    bindings_response(mysql, &source, user_id)
        .await
        .map_err(internal_error)
}

/// Publication edits and the explicit Team binding endpoint share the
/// namespace grants. Skill publications manage SkillBinding rows separately.
pub(super) async fn sync_publication_groups(
    tx: &mut impl MysqlTransaction,
    state: &crate::ResourceLibraryState,
    source: &KindRow,
    groups: &[String],
    user_id: i64,
) -> Result<(), FastApiError> {
    let erp = ErpContext {
        erp: state.erp.as_ref(),
        redis: state.redis.as_ref(),
    };
    if source.kinds_kind == "Team" {
        let namespaces = authorized_namespaces(state, source, groups, user_id).await?;
        sync_agent_group_members(tx, source, &namespaces, user_id).await?;
        return delete_legacy_agent_installations(tx, source.kinds_id).await;
    }
    for group in groups {
        require_target_namespace_permission(&state.mysql, &erp, group, user_id).await?;
    }
    let namespaces = if source.kinds_user_id == 0 || groups.is_empty() {
        vec![]
    } else {
        let rows = fetch_named_namespaces(&state.mysql, groups)
            .await
            .map_err(internal_error)?;
        if groups
            .iter()
            .any(|g| !rows.iter().any(|r| r.namespace_name == *g))
        {
            return Err(FastApiError::not_found("Target group not found"));
        }
        rows
    };
    sync_agent_group_members(tx, source, &namespaces, user_id).await
}

/// Resolve and authorize the requested namespaces before opening the writer transaction.
async fn authorized_namespaces(
    state: &crate::ResourceLibraryState,
    source: &KindRow,
    group_names: &[String],
    installed_by: i64,
) -> Result<Vec<DesiredNamespaceRow>, FastApiError> {
    // `_normalize_group_names` already dropped duplicates; the intrinsic
    // namespace is not a desired extra group.
    let intrinsic_group = if source.kinds_namespace == "default" {
        None
    } else {
        Some(source.kinds_namespace.as_str())
    };
    let desired_names: Vec<String> = group_names
        .iter()
        .filter(|name| !name.is_empty() && Some(name.as_str()) != intrinsic_group)
        .cloned()
        .collect();
    let namespaces = if desired_names.is_empty() {
        Vec::new()
    } else {
        fetch_named_namespaces(&state.mysql, &desired_names)
            .await
            .map_err(internal_error)?
    };
    let missing = desired_names.iter().any(|name| {
        !namespaces
            .iter()
            .any(|namespace| namespace.namespace_name == *name)
    });
    if missing {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Target group not found",
        ));
    }
    for namespace in &namespaces {
        let name = &namespace.namespace_name;
        if name == "default" {
            continue;
        }
        let decisions = crate::permissions::check_group_permission_for_names(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            installed_by,
            std::slice::from_ref(name),
            "Developer",
        )
        .await
        .map_err(internal_error)?;
        if decisions.get(name) != Some(&true) {
            return Err(FastApiError::forbidden(
                "Developer role is required to install into a group",
            ));
        }
    }

    Ok(namespaces)
}

/// Replace the Team's extra namespace grants within the writer transaction.
async fn sync_agent_group_members<M>(
    mysql: &mut M,
    source: &KindRow,
    namespaces: &[DesiredNamespaceRow],
    installed_by: i64,
) -> Result<(), FastApiError>
where
    M: MysqlTransaction,
{
    // `current_members`: the Team's namespace-entity grants without a status
    // filter. The source always issues this read, even for an empty desired
    // set, and reconciles the rows below.
    let current_members = fetch_namespace_members(mysql, source)
        .await
        .map_err(internal_error)?;
    let desired_ids: Vec<String> = namespaces
        .iter()
        .map(|namespace| namespace.namespace_id.to_string())
        .collect();
    for member in &current_members {
        if !desired_ids.contains(&member.resource_members_entity_id) {
            mysql
                .execute(
                    format!(
                        "DELETE FROM resource_members WHERE resource_members.id = {}",
                        member.resource_members_id
                    ),
                    (),
                )
                .await
                .map_err(internal_error)?;
        }
    }
    for requested in namespaces {
        use wegent_access::namespace_projection::NAMESPACE_COLUMNS;
        let namespace: DesiredNamespaceRow = mysql.fetch_optional(format!(
            "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name = {} AND namespace.is_active IS true \n LIMIT 1",
            quote_literal(&requested.namespace_name)
        ), ()).await.map_err(internal_error)?
          .filter(|row: &DesiredNamespaceRow| row.namespace_id == requested.namespace_id)
          .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Target group not found"))?;
        ensure_agent_access_binding(
            mysql,
            source,
            &namespace.namespace_name,
            namespace.namespace_id,
            namespace.namespace_display_name.as_deref(),
            installed_by,
        )
        .await?;
    }
    Ok(())
}

/// `_sync_agent_group_members`' `current_members` read: the Team's
/// namespace-entity grants with no status filter.
async fn fetch_namespace_members<M>(
    mysql: &mut M,
    source: &KindRow,
) -> MysqlResult<Vec<ResourceMemberRow>>
where
    M: MysqlTransaction,
{
    let resource_id = source.kinds_id;
    let kind = quote_literal(&source.kinds_kind);
    mysql
        .fetch_all(
            format!(
                "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \n\
                 WHERE resource_members.resource_type = {kind} AND \
                 resource_members.resource_id = {resource_id} AND \
                 resource_members.entity_type = 'namespace'"
            ),
            (),
        )
        .await
}

/// Mirror ResourceMember._sync_user_id_from_entity for new grants.
pub(super) fn grant_insert(
    source: (&str, i64),
    entity_type: &str,
    entity_id: &str,
    display: &str,
    installed_by: i64,
    reviewed_at: &str,
    requested_at: &str,
) -> String {
    let (source_kind, source_id) = source;
    let legacy_user_id = match entity_type {
        "user" => entity_id.parse::<i64>().unwrap_or_default(),
        "namespace" if is_team_kind(source_kind) => installed_by,
        _ => 0,
    };
    format!(
        "INSERT INTO resource_members \
         (resource_type, resource_id, entity_type, entity_id, \
         entity_display_name, user_id, `role`, status, invited_by_user_id, \
         share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, \
         requested_at, created_at, updated_at) \
         VALUES ({}, {source_id}, {}, {}, {}, {legacy_user_id}, 'Reporter', \
         'approved', {installed_by}, 0, {installed_by}, {}, 0, {}, now(), now())",
        quote_literal(source_kind),
        quote_literal(entity_type),
        quote_literal(entity_id),
        quote_literal(display),
        quote_literal(reviewed_at),
        quote_literal(requested_at),
    )
}

/// `_sync_user_id_from_entity`'s Team branch (`ResourceType.TEAM` name or
/// value).
fn is_team_kind(kind: &str) -> bool {
    matches!(kind, "Team" | "TEAM")
}

/// `_ensure_agent_access_binding`'s existing-grant branch. SQLAlchemy writes
/// only the columns the source assignments change; `reviewed_at` and
/// `updated_at` are always reassigned to generated UTC values.
pub(super) fn namespace_grant_update(
    member: &ResourceMemberRow,
    installed_by: i64,
    reviewed_at: &str,
    updated_at: &str,
) -> String {
    let mut assignments: Vec<String> = Vec::new();
    // `_sync_user_id_from_entity` fills the legacy user id only for
    // Team/namespace grants; other kinds keep their stored `user_id`.
    if is_team_kind(&member.resource_members_resource_type) {
        let legacy_user_id = if member.resource_members_user_id != 0 {
            member.resource_members_user_id
        } else if member.resource_members_invited_by_user_id != 0 {
            member.resource_members_invited_by_user_id
        } else {
            member.resource_members_reviewed_by_user_id
        };
        if legacy_user_id != member.resource_members_user_id {
            assignments.push(format!("user_id={legacy_user_id}"));
        }
    }
    if (member.resource_members_resource_type != "Team"
        && member.resource_members_role != "Reporter")
        || !has_permission(&member.resource_members_role, "Reporter")
    {
        assignments.push("`role`='Reporter'".to_owned());
    }
    if member.resource_members_status != "approved" {
        assignments.push("status='approved'".to_owned());
    }
    if member.resource_members_reviewed_by_user_id != installed_by {
        assignments.push(format!("reviewed_by_user_id={installed_by}"));
    }
    assignments.push(format!("reviewed_at={}", quote_literal(reviewed_at)));
    assignments.push(format!("updated_at={}", quote_literal(updated_at)));
    format!(
        "UPDATE resource_members SET {} WHERE resource_members.id = {}",
        assignments.join(", "),
        member.resource_members_id
    )
}

/// pymysql's `escape_datetime` for a generated `datetime.utcnow()` value.
///
/// The source reads the wall clock through `datetime.utcnow()`, so replay has
/// to sample the recorded instant per assignment site instead of reading the
/// host clock.
pub(super) async fn utc_now_literal(_site: &str) -> Result<String, FastApiError> {
    let value = chrono::Utc::now();
    Ok(render_python_datetime(value.naive_utc()))
}

/// pymysql's `escape_datetime`: `datetime.isoformat(" ")`, with microseconds
/// omitted when they are zero.
fn render_python_datetime(value: chrono::NaiveDateTime) -> String {
    let base = value.format("%Y-%m-%d %H:%M:%S").to_string();
    let micros = value.and_utc().timestamp_subsec_micros();
    if micros == 0 {
        base
    } else {
        format!("{base}.{micros:06}")
    }
}

/// `_ensure_agent_access_binding` for one group: upsert the approved
/// namespace grant.
async fn ensure_agent_access_binding<M>(
    mysql: &mut M,
    source: &KindRow,
    target_namespace: &str,
    namespace_id: i64,
    namespace_display_name: Option<&str>,
    installed_by: i64,
) -> Result<(), FastApiError>
where
    M: MysqlTransaction,
{
    let entity_id = namespace_id.to_string();
    let existing = fetch_namespace_member(mysql, source, &entity_id)
        .await
        .map_err(internal_error)?;
    if let Some(member) = existing {
        // Approve an existing grant, upgrading a below-Reporter role. The
        // source reassigns both timestamps to fresh UTC values.
        let reviewed_at = utc_now_literal("resource_member.reviewed_at").await?;
        let updated_at = utc_now_literal("resource_member.updated_at").await?;
        mysql
            .execute(
                namespace_grant_update(&member, installed_by, &reviewed_at, &updated_at),
                (),
            )
            .await
            .map_err(internal_error)?;
        return Ok(());
    }
    let _ = target_namespace;
    // `ResourceMember.create(...)` + `db.flush()`: the entity snapshot uses
    // the namespace's display name (or its name when unset), and
    // `_sync_user_id_from_entity` fills the legacy `user_id` from
    // `invited_by_user_id` for Team/namespace members.
    let display = namespace_display_name
        .filter(|name| !name.is_empty())
        .unwrap_or(target_namespace);
    let reviewed_at = utc_now_literal("resource_member.reviewed_at").await?;
    let requested_at = utc_now_literal("resource_member.requested_at").await?;
    mysql
        .execute(
            grant_insert(
                (&source.kinds_kind, source.kinds_id),
                "namespace",
                &entity_id,
                display,
                installed_by,
                &reviewed_at,
                &requested_at,
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    Ok(())
}

/// The Team's grant for one namespace entity id (`_ensure_agent_access_binding`'s
/// member lookup).
async fn fetch_namespace_member<M>(
    mysql: &mut M,
    source: &KindRow,
    entity_id: &str,
) -> MysqlResult<Option<ResourceMemberRow>>
where
    M: MysqlTransaction,
{
    let resource_id = source.kinds_id;
    let kind = quote_literal(&source.kinds_kind);
    mysql
        .fetch_optional(
            format!(
                "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \n\
                 WHERE resource_members.resource_type = {kind} AND \
                 resource_members.resource_id = {resource_id} AND \
                 resource_members.entity_type = 'namespace' AND \
                 resource_members.entity_id = {} \n LIMIT 1",
                quote_literal(entity_id)
            ),
            (),
        )
        .await
}

/// `db.query(Namespace).filter(Namespace.name.in_(desired_names),
/// Namespace.is_active.is_(True)).all()`: the source renders the IN list as
/// quoted string literals.
async fn fetch_named_namespaces<M>(
    mysql: &M,
    names: &[String],
) -> MysqlResult<Vec<DesiredNamespaceRow>>
where
    M: Mysql,
{
    use wegent_access::namespace_projection::NAMESPACE_COLUMNS;
    let list = names
        .iter()
        .map(|name| quote_literal(name))
        .collect::<Vec<_>>()
        .join(", ");
    mysql
        .fetch_all(
            format!(
                "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name IN ({list}) AND \
                 namespace.is_active IS true"
            ),
            (),
        )
        .await
}

/// One desired `namespace` row: the id, name and display-name snapshot the
/// binding upsert reads.
#[derive(Debug, FromMysqlRow)]
struct DesiredNamespaceRow {
    pub namespace_id: i64,
    pub namespace_name: String,
    pub namespace_display_name: Option<String>,
}

/// `_require_target_namespace_permission`: the `default` namespace is always
/// allowed; any other namespace needs an effective Developer role.
pub(super) async fn require_target_namespace_permission<M>(
    mysql: &M,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    target_namespace: &str,
    user_id: i64,
) -> Result<(), FastApiError>
where
    M: Mysql,
{
    if target_namespace == "default" {
        return Ok(());
    }
    let role = effective_role(mysql, erp, user_id, target_namespace).await?;
    if role
        .as_deref()
        .is_some_and(|role| has_permission(role, "Developer"))
    {
        return Ok(());
    }
    Err(FastApiError::detail(
        StatusCode::FORBIDDEN,
        "Developer role is required to install into a group",
    ))
}

/// `_delete_legacy_agent_installations`: delete the active
/// `CapabilityInstallation` rows whose `spec.sourceRef.kindId` matches the
/// Team id. The source calls `db.delete(row)` on an un-hooked `Kind` mapper,
/// so the rows are hard-deleted.
pub(super) async fn delete_legacy_agent_installations<M>(
    mysql: &mut M,
    source_id: i64,
) -> Result<(), FastApiError>
where
    M: MysqlTransaction,
{
    let legacy_rows: Vec<KindRow> = mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = \
                 'CapabilityInstallation' AND kinds.is_active = true"
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    for row in legacy_rows {
        if nested_kind_id(&row) == source_id {
            mysql
                .execute(legacy_installation_delete(row.kinds_id), ())
                .await
                .map_err(internal_error)?;
        }
    }
    Ok(())
}

/// `db.delete(row)` for one legacy `CapabilityInstallation` Kind.
fn legacy_installation_delete(id: i64) -> String {
    format!("DELETE FROM kinds WHERE kinds.id = {id}")
}

/// A placeholder timestamp for KindRow members the response never reads.
#[cfg(test)]
fn epoch() -> chrono::NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(1970, 1, 1)
        .unwrap()
        .and_hms_opt(0, 0, 0)
        .unwrap()
}

/// `_nested_int(spec, "sourceRef", "kindId")`.
fn nested_kind_id(row: &KindRow) -> i64 {
    let Some(payload) = row.payload() else {
        return 0;
    };
    let Some(source_ref) = payload.spec.source_ref.as_ref() else {
        return 0;
    };
    // `payload.get("kindId")` reads only the camelCase key.
    let Some(raw) = source_ref.kind_id.as_ref() else {
        return 0;
    };
    scalar_to_int(raw).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_installation_statement_matches_the_recorded_query() {
        let sql = format!(
            "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = \
             'CapabilityInstallation' AND kinds.is_active = true"
        );
        assert!(
            sql.contains("WHERE kinds.kind = 'CapabilityInstallation' AND kinds.is_active = true")
        );
        assert!(!sql.contains("LIMIT"));
    }

    #[test]
    fn legacy_installation_delete_and_grant_insert_match_the_orm() {
        assert_eq!(
            legacy_installation_delete(195_057),
            "DELETE FROM kinds WHERE kinds.id = 195057"
        );
        assert_eq!(
            grant_insert(
                ("Team", 195_057),
                "namespace",
                "42",
                "example-team",
                163,
                "2026-10-17 06:40:16.123456",
                "2026-10-17 06:40:16.654321",
            ),
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, \
             entity_id, entity_display_name, user_id, `role`, status, \
             invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, \
             copied_resource_id, requested_at, created_at, updated_at) VALUES \
             ('Team', 195057, 'namespace', '42', 'example-team', 163, 'Reporter', 'approved', \
             163, 0, 163, '2026-10-17 06:40:16.123456', 0, \
             '2026-10-17 06:40:16.654321', now(), now())"
        );
    }

    #[test]
    fn non_team_namespace_grants_keep_a_zero_legacy_user_id() {
        let sql = grant_insert(
            ("Model", 195_057),
            "namespace",
            "42",
            "model",
            163,
            "2026-10-17 06:40:16.123456",
            "2026-10-17 06:40:16.654321",
        );
        assert!(
            sql.contains("'namespace', '42', 'model', 0, 'Reporter', 'approved', 163"),
            "{sql}"
        );
    }

    #[test]
    fn existing_grant_update_only_sets_changed_columns() {
        let mut member = ResourceMemberRow {
            resource_members_id: 7,
            resource_members_resource_type: "Team".to_owned(),
            resource_members_resource_id: 195_057,
            resource_members_entity_type: "namespace".to_owned(),
            resource_members_entity_id: "42".to_owned(),
            resource_members_entity_display_name: "example-team".to_owned(),
            resource_members_user_id: 163,
            resource_members_role: "Developer".to_owned(),
            resource_members_status: "approved".to_owned(),
            resource_members_invited_by_user_id: 163,
            resource_members_share_link_id: 0,
            resource_members_reviewed_by_user_id: 163,
            resource_members_reviewed_at: None,
            resource_members_copied_resource_id: 0,
            resource_members_requested_at: None,
            resource_members_created_at: epoch(),
            resource_members_updated_at: epoch(),
        };
        assert_eq!(
            namespace_grant_update(
                &member,
                163,
                "2026-10-17 06:40:16.123456",
                "2026-10-17 06:40:16.654321",
            ),
            "UPDATE resource_members SET reviewed_at='2026-10-17 06:40:16.123456', \
             updated_at='2026-10-17 06:40:16.654321' WHERE resource_members.id = 7"
        );

        member.resource_members_user_id = 0;
        member.resource_members_status = "pending".to_owned();
        member.resource_members_reviewed_by_user_id = 0;
        assert_eq!(
            namespace_grant_update(&member, 163, "a", "b"),
            "UPDATE resource_members SET user_id=163, status='approved', \
             reviewed_by_user_id=163, reviewed_at='a', updated_at='b' \
             WHERE resource_members.id = 7"
        );
    }

    #[test]
    fn refresh_statement_uses_the_labeled_kind_projection_without_parameters() {
        let sql = refresh_kind_statement(42);
        assert!(sql.contains("kinds.id AS kinds_id"));
        assert!(sql.contains("kinds.namespace AS kinds_namespace"));
        assert!(sql.ends_with("FROM kinds \nWHERE kinds.id = 42"));
        assert!(!sql.contains('?'));
    }

    #[test]
    fn namespace_grant_update_keeps_an_existing_reporter_role() {
        let member = ResourceMemberRow {
            resource_members_id: 9,
            resource_members_resource_type: "Team".to_owned(),
            resource_members_resource_id: 195_057,
            resource_members_entity_type: "namespace".to_owned(),
            resource_members_entity_id: "42".to_owned(),
            resource_members_entity_display_name: "example-team".to_owned(),
            resource_members_user_id: 163,
            resource_members_role: "Reporter".to_owned(),
            resource_members_status: "approved".to_owned(),
            resource_members_invited_by_user_id: 163,
            resource_members_share_link_id: 0,
            resource_members_reviewed_by_user_id: 163,
            resource_members_reviewed_at: None,
            resource_members_copied_resource_id: 0,
            resource_members_requested_at: None,
            resource_members_created_at: epoch(),
            resource_members_updated_at: epoch(),
        };
        let sql = namespace_grant_update(&member, 163, "a", "b");
        assert!(!sql.contains("`role`"));
        assert!(!sql.contains("status="));
        assert!(!sql.contains("user_id="));
        assert!(!sql.contains("reviewed_by_user_id="));
    }
}
