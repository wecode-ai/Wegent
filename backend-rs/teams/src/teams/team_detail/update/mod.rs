// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! TeamKindsService.update_with_user, including the second member lookup,
//! cache eviction on flush and the post-commit TeamInDB conversion.
mod create;
mod document;
mod response;
mod validation;

pub(crate) use document::Document;
use document::{Bot, Update};

use super::{
    KindRecord, KindStore, OpaqueJson, TeamsState, bot_shell_ref, cached_kind, check_group,
    conversion, get_shell_by_name, repo,
};
use crate::http_compat::FastApiError;
use crate::teams::teams_repository::KIND_COLUMNS;
use brz_http_server::{Query, StatusCode};
use brz_mysql::MysqlTransaction;
use brz_redis::Redis;
use serde::Deserialize;
use wegent_python_compat::py_json::python_dumps;

#[derive(Deserialize)]
struct Confirmation {
    force_identity_change: Option<bool>,
    confirm_name: Option<String>,
}

fn bad(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, message)
}
fn internal(error: impl std::fmt::Debug) -> FastApiError {
    super::internal(format!("{error:?}")).into()
}
fn missing() -> FastApiError {
    FastApiError::not_found("Team not found")
}

#[brz_http_server::put("/api/teams/:team_id", group = teams)]
async fn update_team(
    #[inject(state)] state: &TeamsState,
    team_id: i64,
    #[auth] current_user: crate::teams::auth::TeamsUser,
    query: Query<Confirmation>,
    body: serde_json::Value,
) -> Result<response::TeamInDb, FastApiError> {
    let mut body = validation::decode(body, false)?;
    let editor = i64::from(current_user.users_id);
    let store = KindStore {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
    };
    let team = store
        .get_by_id("Team", team_id)
        .await
        .map_err(internal)?
        .ok_or_else(missing)?;
    authorize(state, &team, editor, &body, &query).await?;
    let mut doc: Document = serde_json::from_value(team.json.0.clone()).map_err(internal)?;
    let previous = doc.spec.collaboration_model.clone();
    let bots = body.bots.take();
    doc.apply(body)?;
    if let Some(bots) = bots {
        replace_members(
            state,
            team.user_id,
            editor,
            &mut doc,
            bots.unwrap_or_default(),
        )
        .await?;
    } else if doc.spec.collaboration_model != previous
        && doc.spec.collaboration_model != "pipeline"
        && doc.spec.members.len() > 1
    {
        let mut shells = Vec::new();
        for member in &doc.spec.members {
            let reference = &member.bot_ref;
            let bot = cached_kind(
                state,
                team.user_id,
                "Bot",
                &reference.namespace,
                &reference.name,
            )
            .await?
            .ok_or_else(|| bad(format!("Bot '{}' not found", reference.name)))?;
            let runtime = member_shell(state, &bot, 1).await?;
            shells.push((bot.name, runtime));
        }
        validate_shells(&shells)?;
    }
    let saved = save(state, &team, &doc).await?;
    response::summary(state, saved).await
}

async fn can_edit(
    state: &TeamsState,
    owner: i64,
    editor: i64,
    scope: &str,
) -> Result<bool, FastApiError> {
    if scope == "default" {
        Ok(editor == owner)
    } else {
        Ok(check_group(state, editor, scope, "Developer").await?)
    }
}

/// A Team may delegate edits only for a private Bot in its owner's scope.
/// Read the active Team before the Bot ownership shortcut, as the adapter does.
pub(crate) async fn can_edit_bot_through_team(
    state: &TeamsState,
    bot: &crate::bots::repository::BotRow,
    editor: i64,
    team_id: i64,
) -> Result<bool, FastApiError> {
    if bot.namespace != "default" {
        return Ok(false);
    }
    let Some(team) = repo::team_by_id(&state.mysql, team_id)
        .await
        .map_err(internal)?
    else {
        return Ok(false);
    };
    if bot.user_id == editor {
        return Ok(true);
    }
    if !can_edit(state, team.user_id, editor, &team.namespace).await? {
        return Ok(false);
    }
    Ok(references_private_bot(
        team.user_id,
        &team.json.0,
        bot.user_id,
        &bot.name,
    ))
}

fn references_private_bot(owner: i64, document: &OpaqueJson, bot_owner: i64, name: &str) -> bool {
    owner != 0
        && bot_owner == owner
        && document.project::<Document>().is_some_and(|team| {
            team.spec.members.iter().any(|member| {
                let reference = &member.bot_ref;
                reference.name == name && matches!(reference.namespace.as_str(), "" | "default")
            })
        })
}

async fn authorize(
    state: &TeamsState,
    team: &KindRecord,
    editor: i64,
    body: &Update,
    query: &Confirmation,
) -> Result<(), FastApiError> {
    if team.is_active == 0
        || team.kind != "Team"
        || !can_edit(state, team.user_id, editor, &team.namespace).await?
    {
        return Err(FastApiError::forbidden(if team.namespace == "default" {
            "Access denied".to_owned()
        } else {
            format!(
                "You need at least Developer role in group '{}' to update this team",
                team.namespace
            )
        }));
    }
    let name = body.name.as_deref().unwrap_or(&team.name);
    let scope = body
        .namespace
        .as_ref()
        .map(|v| v.as_deref().unwrap_or_default())
        .unwrap_or(&team.namespace);
    if name == team.name && scope == team.namespace {
        return Ok(());
    }
    if query.force_identity_change != Some(true) || query.confirm_name.as_ref() != Some(&team.name)
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Changing the agent technical name or namespace requires force_identity_change=true and the current technical name",
        ));
    }
    if scope.is_empty() {
        return Err(bad("Team namespace is required"));
    }
    if scope != team.namespace && !can_edit(state, team.user_id, editor, scope).await? {
        return Err(FastApiError::forbidden(if scope == "default" {
            "Only the agent owner can move it to personal scope".to_owned()
        } else {
            format!("You need at least Developer role in group '{scope}' to move this team")
        }));
    }
    let owner = if scope == "default" {
        format!(" AND kinds.user_id = {}", team.user_id)
    } else {
        String::new()
    };
    let conflict:Option<repo::KindRow>=state.mysql.fetch_optional(
        format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = 'Team' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active = true AND kinds.id != ?{owner} \n LIMIT 1"),
        (name.to_owned(),scope.to_owned(),team.id)
    ).await.map_err(internal)?;
    if conflict.is_some() {
        return Err(bad("Team name already exists, please modify the name"));
    }
    Ok(())
}

async fn replace_members(
    state: &TeamsState,
    owner: i64,
    editor: i64,
    doc: &mut Document,
    bots: Vec<Bot>,
) -> Result<(), FastApiError> {
    if bots.is_empty() {
        return Err(bad("bots cannot be empty"));
    }
    let ids: Vec<_> = bots.iter().map(|b| b.bot_id).collect();
    let store = KindStore {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
    };
    let found = store.get_by_ids("Bot", &ids).await.map_err(internal)?;
    let mut missing = Vec::new();
    for id in &ids {
        if !found.iter().any(|b| b.id == *id) && !missing.contains(id) {
            missing.push(*id);
        }
    }
    if !missing.is_empty() {
        return Err(bad(format!(
            "Invalid or inactive bot_ids: {}",
            missing
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }
    for bot in &found {
        let allowed = if bot.namespace != "default" {
            bot.user_id == editor || check_group(state, editor, &bot.namespace, "Developer").await?
        } else {
            bot.user_id == 0
                || (bot.user_id == owner
                    && (bot.user_id == editor
                        || (can_edit(state, owner, editor, &doc.metadata.namespace).await?
                            && doc.spec.members.iter().any(|m| {
                                m.bot_ref.name == bot.name && m.bot_ref.namespace == "default"
                            }))))
        };
        if !allowed {
            return Err(FastApiError::forbidden("Bot access denied"));
        }
    }
    let mut shells = Vec::new();
    for bot in &found {
        shells.push((
            bot.id,
            (
                bot.name.clone(),
                member_shell(state, bot, bots.len()).await?,
            ),
        ));
    }
    if doc.spec.collaboration_model != "pipeline" {
        let ordered = ids
            .iter()
            .filter_map(|id| shells.iter().find(|(i, _)| i == id).map(|(_, s)| s.clone()))
            .collect::<Vec<_>>();
        validate_shells(&ordered)?;
    }
    let mut members = Vec::new();
    for input in bots {
        let bot = store
            .get_by_id("Bot", input.bot_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| bad(format!("Bot with id {} not found", input.bot_id)))?;
        members.push(input.member(bot.name, bot.namespace));
    }
    doc.spec.members = members;
    Ok(())
}

async fn member_shell(
    state: &TeamsState,
    bot: &KindRecord,
    count: usize,
) -> Result<String, FastApiError> {
    let (name, scope) = bot_shell_ref(&OpaqueJson::from_serializable(&bot.json.0))
        .ok_or_else(FastApiError::internal)?;
    let shell = get_shell_by_name(state, &name, bot.user_id, &scope)
        .await?
        .ok_or_else(|| bad(format!("Shell '{name}' for Bot '{}' not found", bot.name)))?;
    let runtime = conversion::shell_type(&shell.json.0);
    if count > 1 && shell.json.0.to_value()["metadata"]["labels"]["type"] == "external_api" {
        return Err(bad(format!(
            "Teams using external API shells ({runtime}) must have exactly one bot. Found {count} bots."
        )));
    }
    Ok(runtime)
}
fn validate_shells(shells: &[(String, String)]) -> Result<(), FastApiError> {
    let Some(((leader, first), rest)) = shells.split_first() else {
        return Ok(());
    };
    let conflicts = rest
        .iter()
        .filter(|(_, runtime)| !runtime.eq_ignore_ascii_case(first))
        .map(|(name, runtime)| format!("{name} ({runtime})"))
        .collect::<Vec<_>>();
    if !conflicts.is_empty() {
        return Err(bad(format!(
            "Team members must use the same Shell as {leader} ({first}). Change the Shell or replace: {}.",
            conflicts.join(", ")
        )));
    }
    Ok(())
}

fn keys(id: i64, owner: i64, scope: &str, name: &str) -> Vec<String> {
    crate::create::keys("Team", id, owner, scope, name)
}
async fn save(
    state: &TeamsState,
    team: &KindRecord,
    doc: &Document,
) -> Result<repo::KindRow, FastApiError> {
    let json = python_dumps(&serde_json::to_value(doc).map_err(internal)?);
    let scope = &doc.metadata.namespace;
    let name = &doc.metadata.name;
    let renamed = name != &team.name;
    let moved = scope != &team.namespace;
    state
        .mysql
        .with_transaction(async |tx| {
            match (renamed, moved) {
                (false, false) => tx.execute(
                    "UPDATE kinds SET json=?, updated_at=now() WHERE kinds.id = ?",
                    (json, team.id),
                ).await?,
                (true, false) => tx.execute(
                    "UPDATE kinds SET name=?, json=?, updated_at=now() WHERE kinds.id = ?",
                    (name.clone(), json, team.id),
                ).await?,
                (false, true) => tx.execute(
                    "UPDATE kinds SET namespace=?, json=?, updated_at=now() WHERE kinds.id = ?",
                    (scope.clone(), json, team.id),
                ).await?,
                (true, true) => tx.execute(
                    "UPDATE kinds SET name=?, namespace=?, json=?, updated_at=now() WHERE kinds.id = ?",
                    (name.clone(), scope.clone(), json, team.id),
                ).await?,
            };
            if let Some(redis) = &state.redis {
                let mut invalidate = keys(team.id, team.user_id, scope, name);
                if renamed || moved {
                    let old = keys(team.id, team.user_id, &team.namespace, &team.name);
                    invalidate.extend(old.into_iter().skip(1));
                }
                if let Err(error) = redis.del_many(invalidate).await {
                    tracing::warn!(%error, "team cache invalidation failed");
                }
            }
            response::refresh(tx, team.id).await
        })
        .await
        .map_err(internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn team_edit_requires_a_valid_reference_in_the_same_private_scope() {
        let document = |namespace: &str| {
            OpaqueJson::from_serializable(json!({
                "metadata":{"name":"test"},
                "spec":{"collaborationModel":"solo","members":[{"botRef":{"name":"helper","namespace":namespace}}]}
            }))
        };
        let team = document("default");
        assert!(references_private_bot(7, &team, 7, "helper"));
        assert!(!references_private_bot(7, &team, 8, "helper"));
        assert!(!references_private_bot(7, &team, 7, "other"));
        assert!(!references_private_bot(0, &team, 0, "helper"));
        assert!(!references_private_bot(7, &document("org"), 7, "helper"));
        assert!(!references_private_bot(
            7,
            &OpaqueJson::from_serializable(json!({})),
            7,
            "helper"
        ));
    }

    #[test]
    fn registers_the_authenticated_update_route() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, methods)| *path == "/api/teams/:team_id" && methods & (1 << 6) != 0)
        );
    }

    #[test]
    fn patch_preserves_omitted_fields_and_clears_explicit_nulls() {
        let mut doc: Document = serde_json::from_value(json!({
            "metadata":{"name":"sample","labels":{"other":"keep","collaboration_category":"old"}},
            "spec":{"members":[],"collaborationModel":"pipeline","description":"retain",
                "inputPlaceholder":{"en":"old"},"capability":{"publishStatus":"pending"}}
        }))
        .unwrap();
        let mut patch:Update=serde_json::from_value(json!({
            "workflow":{"mode":"solo","leader_bot_id":1},"quick_phrases":[" x ",""],
            "display_config":{"show_final_answer_only":false},"requires_workspace":true,
            "inputPlaceholder":null,"collaboration_category":null,"bots":[{"bot_id":1,"role":"leader"}]
        })).unwrap();
        let bot = patch.bots.take().flatten().unwrap().remove(0);
        doc.apply(patch).unwrap();
        doc.spec
            .members
            .push(bot.member("helper".into(), "group".into()));
        let result = serde_json::to_value(doc).unwrap();
        let spec = &result["spec"];
        assert_eq!(result["metadata"]["labels"], json!({"other":"keep"}));
        assert_eq!(spec["description"], "retain");
        assert_eq!(spec["quick_phrases"], json!(["x"]));
        assert_eq!(spec["collaborationModel"], "solo");
        assert_eq!(
            spec["displayConfig"],
            json!({"show_final_answer_only":false})
        );
        assert_eq!(spec["capability"]["publishStatus"], "pending");
        assert!(spec["inputPlaceholder"].is_null());
        assert_eq!(
            spec["members"][0],
            json!({"botRef":{"name":"helper","namespace":"group"},"prompt":"","role":"leader","requireConfirmation":false,"contextPassing":"none"})
        );
        assert!(python_dumps(&result).starts_with(r#"{"apiVersion": "agent.wecode.io/v1", "kind": "Team", "metadata": {"name": "sample", "namespace": "default""#));
    }

    #[test]
    fn group_cache_evicts_data_and_both_lookup_keys() {
        assert_eq!(
            keys(10, 2, "group", "sample"),
            [
                "kind:v2:data:Team:10",
                "kind:v2:idx:personal:Team:2:group:sample",
                "kind:v2:idx:group:Team:group:sample"
            ]
        );
    }
    #[test]
    fn shell_comparison_is_case_insensitive() {
        let leader = ("leader".into(), "Chat".into());
        assert!(validate_shells(&[leader.clone(), ("other".into(), "chat".into())]).is_ok());
        assert_eq!(
            validate_shells(&[leader, ("other".into(), "Dify".into())])
                .unwrap_err()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
}
