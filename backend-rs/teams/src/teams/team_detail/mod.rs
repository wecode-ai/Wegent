// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/teams/{team_id}` — the Team detail projection
//! (`app.api.endpoints.adapter.teams.get_team` ->
//! `team_kinds_service.get_team_detail`).
//!
//! The source resolves the Team through `team_share_service.get_resource`
//! (owner/public Team, direct or entity share, then the native group role),
//! converts the Team CRD (`_convert_to_team_dict`), reads the owner through
//! the deployment's `userReader`, and replaces every `BotSummary` with the
//! `BotInDB` projection. Each step keeps the source's dependency order: the
//! Team read precedes the share checks, the member Bot lookup and its summary
//! precede the owner read, and the per-Bot detail follows it.
pub mod conversion;
mod delete;
pub mod repository;
pub(crate) mod update;
pub(crate) use update::can_edit_bot_through_team;

use brz_json::OpaqueJson;
use serde::Deserialize;
use wegent_identity::user_reader::UserRecord;

use super::http_error::HttpError;
use super::teams_repository::KindRow as ComponentRow;
use crate::TeamsState;
use crate::bots::conversion::{BotItem, bot_item};
use crate::teams::team_detail::conversion::{
    BotDetail, TeamMemberBot, bot_ghost_ref, bot_model_ref, bot_shell_ref, first_agent_type,
    team_conversion, team_detail,
};
use crate::teams::team_detail::repository as repo;

use wegent_access::permissions::{ResolutionPurpose, check_group_permission_for_names};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_capabilities::kind_store::{KindRecord, KindStore};
use wegent_capabilities::task_skills::repository as share_repo;
use wegent_capabilities::user_cache;
use wegent_resource_store::kind_rows::NamedKindRow;

/// `GET /api/teams/{team_id}`: the team detail for a readable Team.
#[brz_http_server::get("/api/teams/:team_id", group = teams)]
async fn get_team(
    #[inject(state)] state: &TeamsState,
    team_id: i64,
    #[auth] current_user: crate::teams::auth::TeamsUser,
) -> Result<conversion::TeamDetail, HttpError> {
    team_detail_response(state, team_id, i64::from(current_user.users_id)).await
}

/// The source `get_team` flow after authentication.
async fn team_detail_response(
    state: &TeamsState,
    team_id: i64,
    viewer_id: i64,
) -> Result<conversion::TeamDetail, HttpError> {
    let team = resolve_accessible_team(state, team_id, viewer_id).await?;

    // `_convert_to_team_dict(team, db, team.user_id)`.
    let mut converted = team_conversion(&team);
    let member_refs = std::mem::take(&mut converted.members);
    let mut member_bots = Vec::with_capacity(member_refs.len());
    for member in &member_refs {
        let Some(bot) =
            cached_kind(state, team.user_id, "Bot", &member.namespace, &member.name).await?
        else {
            continue;
        };
        let (shell_type, _) = summary_components(state, &bot).await?;
        member_bots.push(TeamMemberBot {
            bot_id: bot.id,
            bot_prompt: member.prompt.clone(),
            role: member.role.clone(),
            require_confirmation: member.require_confirmation,
            context_passing: member.context_passing.clone(),
            shell_type,
        });
    }
    let agent_type = first_agent_type(&member_bots);

    // The public reader sees current author changes and deletions directly.
    let author = state
        .user_reader
        .get_by_id(team.user_id)
        .await
        .map_err(|error| HttpError::internal(format!("{error:?}")))?;

    // `for bot_info in team_dict["bots"]: bot_kinds_service.get_by_id_and_user`.
    let mut bots = Vec::with_capacity(member_bots.len());
    for info in &member_bots {
        let bot = detailed_bot(state, info.bot_id, team.user_id).await?;
        bots.push(BotDetail {
            bot_id: info.bot_id,
            bot_prompt: info.bot_prompt.clone(),
            role: info.role.clone(),
            require_confirmation: info.require_confirmation,
            context_passing: info.context_passing.clone(),
            bot,
        });
    }

    let is_author = team.user_id == viewer_id;
    let share_status = if is_author {
        share_status_label(&team)
    } else {
        2
    };
    let user = author
        .and_then(|record| user_row(record, !is_author))
        .map(|row| {
            let extra = state
                .user_profile
                .cached_user_ext(Some(row.preferences.as_str()));
            wegent_backend_users::user_profile::render_user_with_extra(&row, extra)
        });

    Ok(team_detail(
        &team,
        converted,
        bots,
        agent_type,
        user,
        share_status,
    ))
}

/// `team_share_service.get_resource(db, team_id, viewer_id)` followed by
/// `get_team_detail`'s `kindReader.get_by_id` fallback.
async fn resolve_accessible_team(
    state: &TeamsState,
    team_id: i64,
    viewer_id: i64,
) -> Result<repo::KindRow, HttpError> {
    if let Some(team) = repo::team_by_id(&state.mysql, team_id)
        .await
        .map_err(internal)?
    {
        if team.user_id == viewer_id || team.user_id == 0 {
            return Ok(team);
        }
        if resolve_team_permission(state, team_id, viewer_id).await? {
            return Ok(team);
        }
    }

    // `team = kindReader.get_by_id(db, KindType.TEAM, team_id)` — the cached
    // reader path.
    let cached = KindStore {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
    }
    .get_by_id("Team", team_id)
    .await
    .map_err(|error| HttpError::internal(format!("{error:?}")))?;
    let Some(team) = cached.map(kind_record_row) else {
        return Err(HttpError::not_found("Team not found"));
    };
    if team.namespace != "default"
        && check_group(state, viewer_id, &team.namespace, "Reporter").await?
    {
        return Ok(team);
    }
    Err(HttpError::not_found("Team not found"))
}

/// `TeamShareService._resolve_team_permission` at `BaseRole.Reporter`: the
/// base direct/entity share grant, then the native group-role pass over the
/// re-read active Team.
async fn resolve_team_permission(
    state: &TeamsState,
    team_id: i64,
    user_id: i64,
) -> Result<bool, HttpError> {
    // `super().check_permission`: the direct member row decides when present.
    if let Some(role) = share_repo::team_share_member_row(&state.mysql, team_id, user_id)
        .await
        .map_err(internal)?
    {
        let effective = if role.is_empty() {
            "Reporter"
        } else {
            role.as_str()
        };
        return Ok(wegent_access::group_membership::has_permission(
            effective, "Reporter",
        ));
    }

    // `check_entity_permission`: approved non-user bindings whose stored role
    // already clears Reporter.
    let entity_rows = share_repo::team_share_entity_rows(&state.mysql, team_id)
        .await
        .map_err(internal)?;
    if entity_permission(state, user_id, &entity_rows).await? {
        return Ok(true);
    }

    // `_resolve_team_permission`'s native group pass.
    if let Some(team) = share_repo::team_share_active_team(&state.mysql, team_id)
        .await
        .map_err(internal)?
        && team.kinds_namespace != "default"
    {
        return check_group(state, user_id, &team.kinds_namespace, "Reporter").await;
    }
    Ok(false)
}

/// `check_entity_role_permission`: group the role-qualifying bindings by
/// entity type and accept when any registered resolver matches one.
async fn entity_permission(
    state: &TeamsState,
    user_id: i64,
    rows: &[(String, String, Option<String>)],
) -> Result<bool, HttpError> {
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    for (entity_type, entity_id, role) in rows {
        let Some(role) = role.as_deref().filter(|role| !role.is_empty()) else {
            continue;
        };
        if !wegent_access::group_membership::has_permission(role, "Reporter") {
            continue;
        }
        match groups.iter_mut().find(|(kind, _)| kind == entity_type) {
            Some((_, ids)) => {
                if !ids.contains(entity_id) {
                    ids.push(entity_id.clone());
                }
            }
            None => groups.push((entity_type.clone(), vec![entity_id.clone()])),
        }
    }
    for (entity_type, mut ids) in groups {
        ids.sort();
        let matched = state
            .entity_resolvers
            .match_bindings(
                state.redis.as_ref(),
                user_id,
                &entity_type,
                &ids,
                ResolutionPurpose::ResourceAccess,
            )
            .await
            .map_err(internal)?;
        if matched.iter().any(|id| ids.contains(id)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `group_permission.check_group_permission`: the scoped membership batch and
/// `has_permission` over the effective role.
async fn check_group(
    state: &TeamsState,
    user_id: i64,
    namespace: &str,
    required_role: &str,
) -> Result<bool, HttpError> {
    let decisions = check_group_permission_for_names(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        user_id,
        &[namespace.to_string()],
        required_role,
    )
    .await
    .map_err(internal)?;
    Ok(decisions.get(namespace).copied().unwrap_or(false))
}

/// `kindReader.get_by_name_and_namespace` (the deployment's cached reader).
async fn cached_kind(
    state: &TeamsState,
    user_id: i64,
    kind: &str,
    namespace: &str,
    name: &str,
) -> Result<Option<KindRecord>, HttpError> {
    KindStore {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
    }
    .get_by_name_and_namespace(user_id, kind, namespace, name)
    .await
    .map_err(|error| HttpError::internal(format!("{error:?}")))
}

/// Resolve the shell and visible model for `_get_bot_summary`. GET needs the
/// shell type, while PUT also returns the model configuration in BotSummary.
async fn summary_components(
    state: &TeamsState,
    bot: &KindRecord,
) -> Result<(String, Option<KindRecord>), HttpError> {
    let json = OpaqueJson::from_serializable(&bot.json.0);
    let shell_type = match bot_shell_ref(&json) {
        Some((name, namespace)) => {
            match get_shell_by_name(state, &name, bot.user_id, &namespace).await? {
                Some(shell) => conversion::shell_type(&shell.json.0),
                None => String::new(),
            }
        }
        None => String::new(),
    };

    let Some((name, namespace)) = bot_model_ref(&json) else {
        return Ok((shell_type, None));
    };
    let model = cached_kind(state, bot.user_id, "Model", &namespace, &name).await?;
    if let Some(public) = model.as_ref().filter(|model| model.user_id == 0)
        && !public_model_allowed(
            state,
            &OpaqueJson::from_serializable(&public.json.0),
            bot.user_id,
        )
        .await?
    {
        return Ok((shell_type, None));
    }
    Ok((shell_type, model))
}

/// `is_public_model_allowed_for_user_id`: the direct `users` read plus the
/// `allowedUsers` whitelist.
async fn public_model_allowed(
    state: &TeamsState,
    model_json: &OpaqueJson,
    user_id: i64,
) -> Result<bool, HttpError> {
    let user_name = user_cache::user_name_by_id(&state.mysql, user_id)
        .await
        .map_err(|error| HttpError::internal(format!("{error:?}")))?;
    Ok(wegent_access::public_models::allowed_for_user_name(
        model_json,
        user_name.as_deref(),
    ))
}

/// `bot_kinds_service.get_by_id_and_user`: the active Bot, its permission
/// check, and the ghost/shell/model component conversion. A missing Bot is the
/// source's 404 `"Bot not found"`; a Bot the owner cannot read is
/// `403 "Access denied"`.
async fn detailed_bot(
    state: &TeamsState,
    bot_id: i64,
    owner_user_id: i64,
) -> Result<BotItem, HttpError> {
    let Some(bot) = repo::bot_by_id(&state.mysql, bot_id)
        .await
        .map_err(internal)?
    else {
        return Err(HttpError::not_found("Bot not found"));
    };

    // `_require_bot_permission(..., BaseRole.Developer)`.
    if bot.user_id != owner_user_id {
        let allowed = bot.namespace != "default"
            && check_group(state, owner_user_id, &bot.namespace, "Developer").await?;
        if !allowed {
            return Err(HttpError::forbidden("Access denied"));
        }
    }

    let bot_json = OpaqueJson::from_serializable(&bot.json.0);
    let is_group_resource = !bot.namespace.is_empty() && bot.namespace != "default";

    let ghost = match bot_ghost_ref(&bot_json) {
        Some((name, namespace)) => repo::ghost_by_ref(
            &state.mysql,
            &name,
            &namespace,
            if is_group_resource {
                None
            } else {
                Some(bot.user_id)
            },
        )
        .await
        .map_err(internal)?,
        None => None,
    };
    let shell = match bot_shell_ref(&bot_json) {
        Some((name, namespace)) => get_shell_by_name(state, &name, bot.user_id, &namespace).await?,
        None => None,
    };
    let model_component = match bot_model_ref(&bot_json) {
        Some((name, namespace)) if namespace != "default" => {
            let groups = wegent_access::permissions::user_groups(
                &state.mysql,
                &state.entity_resolvers,
                state.redis.as_ref(),
                bot.user_id,
            )
            .await
            .map_err(internal)?;
            crate::bots::detail::group_model(&state.mysql, &name, &namespace, groups)
                .await
                .map_err(internal)?
        }
        Some((name, namespace)) => {
            let private = repo::model_by_owner(&state.mysql, &name, &namespace, bot.user_id)
                .await
                .map_err(internal)?;
            match private {
                Some(model) => Some(model.component()),
                None => {
                    match repo::public_model_by_name(&state.mysql, &name, &namespace)
                        .await
                        .map_err(internal)?
                    {
                        Some(model)
                            if public_model_allowed(state, &model.json.0, bot.user_id).await? =>
                        {
                            Some(model.component())
                        }
                        _ => None,
                    }
                }
            }
        }
        None => None,
    };

    let ghost_component: Option<ComponentRow> = ghost.as_ref().map(repo::KindRow::component);
    let shell_component: Option<ComponentRow> = shell.as_ref().map(repo::KindRow::component);
    Ok(bot_item(
        &bot.bot(),
        ghost_component.as_ref(),
        shell_component.as_ref(),
        model_component.as_ref(),
    ))
}

/// `get_shell_by_name`: the personal Shell, then an approved reference, then a
/// group namespace's Shell for a member, then the public Shell. The group
/// branch is skipped for the `default` namespace.
pub(crate) async fn get_shell_by_name(
    state: &TeamsState,
    name: &str,
    user_id: i64,
    namespace: &str,
) -> Result<Option<repo::KindRow>, HttpError> {
    // `ExecutionCapabilityLookup.personal('Shell', name, namespace)`.
    let personal_filters = format!(
        "kinds.kind = 'Shell' AND kinds.user_id = {user_id} AND kinds.namespace = {}",
        quote_sql_literal(namespace)
    );
    let personal = repo::named_kind_row(&state.mysql, name, &personal_filters, Vec::new())
        .await
        .map_err(internal)?;
    if let Some(row) = personal {
        return Ok(Some(named_row(row)));
    }

    // `ExecutionCapabilityLookup.referenced('Shell', name, namespace)`.
    if let Some(shell) = referenced_shell(state, name, user_id, namespace).await? {
        return Ok(Some(shell));
    }

    // `get_shell_by_name`'s group branch for a non-default namespace.
    if namespace != "default" {
        let group_filters = format!(
            "kinds.kind = 'Shell' AND kinds.namespace = {}",
            quote_sql_literal(namespace)
        );
        let group = repo::named_kind_row(&state.mysql, name, &group_filters, Vec::new())
            .await
            .map_err(internal)?;
        if let Some(row) = group
            && check_group(state, user_id, namespace, "RestrictedAnalyst").await?
        {
            return Ok(Some(named_row(row)));
        }
    }

    // `ExecutionCapabilityLookup.public('Shell', name)`.
    let public = repo::named_kind_row(
        &state.mysql,
        name,
        "kinds.kind = 'Shell' AND kinds.user_id = 0 AND kinds.namespace = 'default'",
        Vec::new(),
    )
    .await
    .map_err(internal)?;
    Ok(public.map(named_row))
}

/// `list_referenced_capabilities_by_namespace(db, kind='Shell', user_id,
/// namespaces=[namespace])` followed by the requested-name lookup.
async fn referenced_shell(
    state: &TeamsState,
    name: &str,
    user_id: i64,
    namespace: &str,
) -> Result<Option<repo::KindRow>, HttpError> {
    let rows = if namespace == "default" {
        repo::referenced_user_shells(&state.mysql, user_id)
            .await
            .map_err(internal)?
    } else {
        let Some(namespace_id) = repo::namespace_id_by_name(&state.mysql, namespace)
            .await
            .map_err(internal)?
        else {
            return Ok(None);
        };
        repo::referenced_namespace_shells(&state.mysql, namespace_id)
            .await
            .map_err(internal)?
    };
    Ok(rows
        .into_iter()
        .find(|row| row.kind.name == name)
        .map(referenced_row))
}

/// One `named_kind_rows` row in the detail projection.
fn named_row(row: NamedKindRow) -> repo::KindRow {
    let kind = row.kind;
    repo::KindRow {
        id: kind.id,
        user_id: kind.user_id,
        name: kind.name,
        namespace: kind.namespace,
        json: brz_mysql::Json(OpaqueJson::from_serializable(&kind.json.0)),
        is_active: kind.is_active,
        created_at: kind.created_at.unwrap_or_default(),
        updated_at: kind.updated_at.unwrap_or_default(),
    }
}

/// One referenced-listing row in the detail projection.
fn referenced_row(row: wegent_resource_store::kind_rows::ReferencedCapabilityRow) -> repo::KindRow {
    let kind = row.kind;
    repo::KindRow {
        id: kind.id,
        user_id: kind.user_id,
        name: kind.name,
        namespace: kind.namespace,
        json: brz_mysql::Json(OpaqueJson::from_serializable(&kind.json.0)),
        is_active: kind.is_active,
        created_at: kind.created_at.unwrap_or_default(),
        updated_at: kind.updated_at.unwrap_or_default(),
    }
}

/// The team's `metadata.labels.share_status` (`int`, default 0).
fn share_status_label(team: &repo::KindRow) -> i64 {
    team.json
        .0
        .project::<LabelProjection>()
        .and_then(|document| document.metadata)
        .and_then(|metadata| metadata.labels)
        .and_then(|labels| labels.share_status)
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct LabelProjection {
    metadata: Option<MetadataProjection>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct MetadataProjection {
    labels: Option<LabelsProjection>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct LabelsProjection {
    share_status: Option<String>,
}

/// Redact Git credentials only in the response copy for a shared Team.
fn user_row(record: UserRecord, redact: bool) -> Option<wegent_identity::auth::UserRow> {
    let git_info = if redact {
        serde_json::json!([])
    } else {
        record.git_info
    };
    Some(wegent_identity::auth::UserRow {
        id: i32::try_from(record.id).ok()?,
        user_name: record.user_name,
        users_password_hash: record.password_hash,
        email: record.email,
        git_info: brz_mysql::Json(OpaqueJson::from(git_info)),
        is_active: i8::from(record.is_active),
        role: record.role,
        auth_source: record.auth_source,
        preferences: record.preferences,
        created_at: record.created_at,
        updated_at: record.updated_at,
    })
}

/// A `kinds` row from the cached kind reader, in the detail projection.
fn kind_record_row(record: KindRecord) -> repo::KindRow {
    repo::KindRow {
        id: record.id,
        user_id: record.user_id,
        name: record.name,
        namespace: record.namespace,
        json: brz_mysql::Json(OpaqueJson::from_serializable(&record.json.0)),
        is_active: record.is_active,
        created_at: record.created_at,
        updated_at: record.updated_at,
    }
}

/// `kinds` read failure mapping.
fn internal(error: impl std::fmt::Display) -> HttpError {
    HttpError::internal(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde_json::{Value, json};

    fn author(git_info: Value) -> UserRecord {
        UserRecord {
            id: 2009,
            user_name: "owner".into(),
            password_hash: "hash".into(),
            email: Some("owner@example.invalid".into()),
            git_info,
            is_active: true,
            role: "user".into(),
            auth_source: "oidc".into(),
            preferences: r#"{"send_key": "enter"}"#.into(),
            created_at: "2025-12-24T17:42:56".parse().unwrap(),
            updated_at: "2026-09-08T19:18:00".parse().unwrap(),
        }
    }

    #[test]
    fn author_user_document_keeps_the_stored_git_info() {
        let credentials =
            json!([{"git_domain": "git.example.invalid", "git_token": "***", "type": "gitlab"}]);
        let row = user_row(author(credentials.clone()), false).unwrap();
        assert_eq!(row.id, 2009);
        assert_eq!(row.user_name, "owner");
        assert_eq!(row.preferences, r#"{"send_key": "enter"}"#);
        assert_eq!(row.git_info.0.to_value(), credentials);
        assert_eq!(row.created_at.to_string(), "2025-12-24 17:42:56");
    }

    #[test]
    fn shared_team_user_document_empties_git_info() {
        let record = author(json!([{"git_token":"***"}]));
        let row = user_row(record.clone(), true).unwrap();
        assert_eq!(row.git_info.0.to_value(), json!([]));
        assert_eq!(record.git_info, json!([{"git_token":"***"}]));
    }

    #[test]
    fn missing_git_info_renders_null() {
        let row = user_row(author(Value::Null), false).unwrap();
        assert_eq!(row.git_info.0.to_value(), Value::Null);
    }

    /// `metadata.labels.share_status` parses the stored label and defaults to
    /// 0 for an unlabelled Team.
    #[test]
    fn share_status_label_reads_the_stored_label() {
        fn team_with(json: serde_json::Value) -> repo::KindRow {
            repo::KindRow {
                id: 265_261,
                user_id: 2009,
                name: "Copy of 合同大师".to_string(),
                namespace: "yuleshangye".to_string(),
                json: brz_mysql::Json(OpaqueJson::from_serializable(&json)),
                is_active: 1,
                created_at: Default::default(),
                updated_at: Default::default(),
            }
        }
        assert_eq!(
            share_status_label(&team_with(
                serde_json::json!({"metadata": {"name": "team"}})
            )),
            0
        );
        assert_eq!(
            share_status_label(&team_with(
                serde_json::json!({"metadata": {"labels": {"share_status": "1"}}})
            )),
            1
        );
    }
}
