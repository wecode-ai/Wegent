// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/users/recent-teams` (source
//! `app.api.endpoints.users.get_user_recent_teams`): five recently used teams
//! for code or non-code tasks
//! (`team_kinds_service.get_recent_accessible_teams`).
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use brz_http_server::{EphemeralBytesArena, Response, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlTransaction, MysqlTransactionService};
use wegent_backend_persistence::transaction_outcome::{self, Completion, ResponseBodyLease};
use wegent_identity::auth::{
    TransactionSessionUser, session_auth_error, session_user_in_transaction,
};

#[cfg(test)]
use serde_json::Value;

use super::super::group_membership::{
    GroupMembership, accessible_authorization_namespaces, effective_roles,
};

use super::super::teams_repository::{AccessibleTeamsQuery, latest_distinct_team_rows};
use super::repository as repo;
use crate::{TeamsState, http_compat::FastApiError};
use brz_json::OpaqueJson;

/// Default result size (`limit: int = 5`).
const LIMIT: usize = 5;
/// Recent-task scan window (`RECENT_TEAM_TASK_SCAN_LIMIT`).
const SCAN_LIMIT: i64 = 50;
/// The `RecentTeamMode` literal set (`app/stores/tasks/interfaces.py`).
const RECENT_TEAM_MODES: &[&str] = &["chat", "code", "knowledge", "task", "video", "image"];

/// One serialized `QuickAccessTeam`.
#[derive(serde::Serialize)]
struct RecentTeam {
    id: i64,
    name: String,
    display_name: Option<String>,
    is_system: bool,
    recommended_mode: &'static str,
    agent_type: Option<brz_json::RawJson>,
}

fn quick_access_team(id: i64, user_id: i64, name: &str, team_json: &OpaqueJson) -> RecentTeam {
    let team = team_json
        .project::<crate::crd::CrdDocument>()
        .unwrap_or_default();
    // `team.get("displayName") or team.get("display_name")`: the dict only
    // carries `displayName`, so an empty (or absent) value collapses to null.
    let display_name = team
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.display_name.as_ref())
        .and_then(brz_json::OpaqueJson::project::<String>)
        .filter(|display_name| !display_name.is_empty());
    let modes = team
        .spec
        .as_ref()
        .and_then(|spec| spec.bind_mode.as_ref())
        .and_then(brz_json::OpaqueJson::project::<Vec<Option<String>>>)
        .unwrap_or_default();
    let has_chat = modes.iter().any(|mode| mode.as_deref() == Some("chat"));
    let has_code = modes.iter().any(|mode| mode.as_deref() == Some("code"));
    let recommended_mode = if has_chat && has_code {
        "both"
    } else if has_code {
        "code"
    } else {
        "chat"
    };
    RecentTeam {
        id,
        // `str(team.get("name") or f"Team {team['id']}")`: an empty name falls
        // back to the id-derived label.
        name: if name.is_empty() {
            format!("Team {id}")
        } else {
            name.to_owned()
        },
        display_name,
        is_system: user_id == 0,
        recommended_mode,
        agent_type: None,
    }
}

/// GET /api/users/recent-teams: the recent-teams free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/users/recent-teams", group = teams)]
async fn get_user_recent_teams(
    #[inject(state)] state: &Arc<TeamsState>,
    #[auth] current_user: TransactionSessionUser,
    #[header("x-request-id")] request_id: Option<crate::http_compat::LogRequestId<'_>>,
    is_code: Option<String>,
    include_fallback: Option<String>,
    mode: Option<String>,
) -> RecentTeamsResponse {
    let app = state.clone();
    let mut context = brz_http_server::Context::current();
    if let Some(id) = request_id.and_then(|header| header.0) {
        context = context.with_value(transaction_outcome::ApiRequestId(id.to_owned()));
    }
    let request = transaction_outcome::run_until_response(
        &state.mysql,
        move |transaction| {
            Box::pin(async move {
                let user = session_user_in_transaction(transaction, &current_user.user_name)
                    .await
                    .map_err(session_auth_error)?;
                let mut errors = Vec::new();
                let is_code = parse_bool("is_code", is_code, false, &mut errors);
                let include_fallback =
                    parse_bool("include_fallback", include_fallback, true, &mut errors);
                if let Some(mode) = mode
                    .as_ref()
                    .filter(|mode| !RECENT_TEAM_MODES.contains(&mode.as_str()))
                {
                    errors.push(serde_json::json!({
                        "type": "literal_error",
                        "loc": ["query", "mode"],
                        "msg": "Input should be 'chat', 'code', 'knowledge', 'task', 'video' or 'image'",
                        "input": mode,
                        "ctx": {"expected": "'chat', 'code', 'knowledge', 'task', 'video' or 'image'"}
                    }));
                }
                if !errors.is_empty() {
                    return Err(FastApiError::request_validation(errors));
                }
                let teams = recent_accessible_teams(
                    &app,
                    transaction,
                    user.id as i64,
                    is_code,
                    include_fallback,
                    mode.as_deref(),
                )
                .await
                .map_err(recent_teams_error)?;
                let body = serde_json::to_vec(&teams).map_err(|error| {
                    tracing::error!(%error, "recent team serialization failed");
                    FastApiError::unhandled()
                })?;
                Ok(Completion::Rollback(body))
            })
        },
        FastApiError::unhandled,
    );
    let (outcome, lease) = context.scope(request).await;
    RecentTeamsResponse { outcome, lease }
}

struct RecentTeamsResponse {
    outcome: Result<Vec<u8>, FastApiError>,
    lease: ResponseBodyLease,
}

impl brz_http_server::IntoHttpResponse<brz_http_server::__private::kind::Direct>
    for RecentTeamsResponse
{
    fn into_http_response(self, arena: &EphemeralBytesArena) -> Response {
        match self.outcome {
            Ok(body) => Response::owned_bytes(StatusCode::OK, self.lease.hold(body))
                .content_type("application/json"),
            Err(error) => error.into_owned_http_error(arena, |body| self.lease.hold(body)),
        }
    }
}

fn parse_bool(
    name: &str,
    value: Option<String>,
    default: bool,
    errors: &mut Vec<serde_json::Value>,
) -> bool {
    let Some(value) = value else { return default };
    match value.to_ascii_lowercase().as_str() {
        "1" | "on" | "t" | "true" | "y" | "yes" => true,
        "0" | "off" | "f" | "false" | "n" | "no" => false,
        _ => {
            errors.push(serde_json::json!({
                "type": "bool_parsing",
                "loc": ["query", name],
                "msg": "Input should be a valid boolean, unable to interpret input",
                "input": value,
            }));
            default
        }
    }
}

/// `get_recent_accessible_teams`: recent refs from the owner's recent
/// non-group-chat tasks, then the accessible-teams fallback for the remaining
/// slots. An exact `mode` overrides `is_code`; `include_fallback=false` returns
/// only the recent refs.
async fn recent_accessible_teams(
    state: &TeamsState,
    transaction: &mut MysqlTransactionService,
    user_id: i64,
    is_code: bool,
    include_fallback: bool,
    mode: Option<&str>,
) -> brz_mysql::MysqlResult<Vec<RecentTeam>> {
    // `_get_recent_team_refs`: recent owner-only tasks projected to their
    // `taskType` label and `spec.teamRef`, filtered by taskType against `mode`
    // (or `is_code` when no exact mode was given), extracting
    // `(name, namespace, user_id)` team refs in first-seen order.
    let recent_refs = state
        .task_store
        .list_recent_task_team_refs_on(transaction, user_id, SCAN_LIMIT, mode)
        .await?
        .iter()
        .map(repo::decode_recent_task_team_ref)
        .collect::<brz_mysql::MysqlResult<Vec<_>>>()?;
    let mut refs: Vec<repo::TeamRef> = Vec::new();
    let mut seen_refs: HashSet<repo::TeamRef> = HashSet::new();
    for row in &recent_refs {
        // `str(task.task_type or "chat")`: an absent or empty label is "chat".
        let task_type = row
            .task_type
            .as_ref()
            .and_then(|value| value.project::<String>())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "chat".to_owned());
        // `if mode is not None and task_type != mode: continue` /
        // `if mode is None and (task_type == "code") != is_code: continue`.
        let matches_request = match mode {
            Some(mode) => task_type == mode,
            None => (task_type == "code") == is_code,
        };
        if !matches_request {
            continue;
        }
        // `isinstance(team_ref, dict)`: a non-object extract is skipped.
        let Some(team_ref) = row
            .team_ref
            .as_ref()
            .and_then(|value| value.project::<crate::crd::ResourceReference>())
        else {
            continue;
        };
        let name = team_ref.name();
        if name.is_empty() {
            continue;
        }
        let namespace = team_ref.namespace();
        let owner_id = match team_ref.user_id.as_ref() {
            None => None,
            Some(id) => match id.integer_or_truncated_float() {
                Some(id) => Some(id),
                None => continue,
            },
        };
        let reference = repo::TeamRef {
            name: name.to_string(),
            namespace: namespace.to_string(),
            owner_id,
        };
        if seen_refs.insert(reference.clone()) {
            refs.push(reference);
        }
    }

    // `_query_recent_team_kinds`: active Teams matching the refs; keep the
    // ref order, one team per (name, namespace) identity.
    let kind_rows = if refs.is_empty() {
        Vec::new()
    } else {
        repo::query_recent_team_kinds(transaction, &refs).await?
    };
    let mut exact_index: HashMap<(String, String, i64), &repo::RecentKindRow> = HashMap::new();
    let mut identity_index: HashMap<(String, String), Vec<&repo::RecentKindRow>> = HashMap::new();
    for row in &kind_rows {
        exact_index.insert(
            (
                row.kinds_name.clone(),
                row.kinds_namespace.clone(),
                row.kinds_user_id,
            ),
            row,
        );
        identity_index
            .entry((row.kinds_name.clone(), row.kinds_namespace.clone()))
            .or_default()
            .push(row);
    }
    let mut selected: Vec<repo::RecentKindRow> = Vec::new();
    let mut selected_ids: HashSet<i64> = HashSet::new();
    let mut selected_identities: Vec<(String, String)> = Vec::new();
    for reference in &refs {
        let identity = (reference.name.clone(), reference.namespace.clone());
        if selected_identities.contains(&identity) {
            continue;
        }
        let team = match reference.owner_id {
            Some(owner_id) => exact_index
                .get(&(
                    reference.name.clone(),
                    reference.namespace.clone(),
                    owner_id,
                ))
                .copied(),
            None => identity_index.get(&identity).and_then(|candidates| {
                candidates
                    .iter()
                    .find(|candidate| candidate.kinds_user_id == user_id)
                    .or_else(|| candidates.first())
                    .copied()
            }),
        };
        let Some(team) = team.filter(|team| !selected_ids.contains(&team.kinds_id)) else {
            continue;
        };
        selected_identities.push(identity);
        selected_ids.insert(team.kinds_id);
        selected.push(repo::RecentKindRow {
            kinds_id: team.kinds_id,
            kinds_user_id: team.kinds_user_id,
            kinds_name: team.kinds_name.clone(),
            kinds_namespace: team.kinds_namespace.clone(),
            kinds_json: team.kinds_json.clone(),
        });
        if selected.len() == LIMIT {
            break;
        }
    }

    // Fallback for the remaining slots: the deduplicated accessible-team
    // union with the already-selected identities excluded.
    let mut teams: Vec<RecentTeam> = selected
        .iter()
        .map(|team| {
            quick_access_team(
                team.kinds_id,
                team.kinds_user_id,
                &team.kinds_name,
                &team.kinds_json.0,
            )
        })
        .collect();
    // `include_fallback and len(selected_teams) < limit`: without the
    // fallback the recent refs are the whole result.
    if include_fallback && selected.len() < LIMIT {
        // `_build_accessible_teams_query(scope="all")` resolves group roles
        // first (`get_user_group_roles`), producing the recorded
        // membership-resolution dependency sequence.
        let (active_names, roles) = crate::permissions::group_roles_on(
            transaction,
            &state.entity_resolvers,
            state.redis.as_ref(),
            user_id,
        )
        .await?;
        let memberships = roles
            .into_iter()
            .map(|role| GroupMembership {
                group_name: role.group_name,
                role: role.role,
            })
            .collect::<Vec<_>>();
        let effective = effective_roles(&memberships, &active_names);
        let mut group_namespaces = effective
            .keys()
            .filter(|name| name.as_str() != "default")
            .cloned()
            .collect::<Vec<_>>();
        group_namespaces.sort();
        let accessible_namespaces =
            accessible_authorization_namespaces(&group_namespaces, &effective);
        let authorized_namespace_ids = namespace_ids(transaction, &accessible_namespaces).await?;
        // `restricted_group_namespaces`: the group namespaces whose effective
        // role is exactly `RestrictedAnalyst`. Empty in the recorded flow, so
        // the union's `restricted_guest_access` label renders its
        // always-false `IN (NULL) AND (1 != 1)` form.
        let mut restricted_namespaces: Vec<String> = effective
            .iter()
            .filter(|(name, role)| {
                name.as_str() != "default" && role.as_str() == "RestrictedAnalyst"
            })
            .map(|(name, _)| name.clone())
            .collect();
        restricted_namespaces.sort();
        // The fallback reuses the shared accessible-team union renderer
        // (`_build_accessible_teams_query(scope="all")` +
        // `_query_latest_distinct_team_rows`).
        let fallback_query = AccessibleTeamsQuery {
            user_id,
            scope: "all",
            group_namespaces: &group_namespaces,
            authorized_namespace_ids: &authorized_namespace_ids,
            restricted_namespaces: &restricted_namespaces,
            filters: &[],
            shared_only: false,
            skip: 0,
            limit: (LIMIT - selected.len()) as i64,
        };
        let excluded = repo::identity_order(selected_identities);
        let fallback = latest_distinct_team_rows(transaction, fallback_query, &excluded)
            .await?
            .unwrap_or_default();
        for row in fallback {
            teams.push(quick_access_team(
                row.team_id,
                row.team_user_id,
                &row.team_name,
                &row.team_json.0,
            ));
        }
    }

    Ok(teams)
}

// Python lets query and serialization failures reach the global exception handler.
fn recent_teams_error(error: brz_mysql::MysqlError) -> FastApiError {
    let context = brz_http_server::Context::current();
    tracing::error!(
        error = transaction_outcome::failure_reason(&error),
        database_code = error.database_code(),
        sql_state = error.database_sql_state(),
        request_id = context
            .get::<transaction_outcome::ApiRequestId>()
            .map(|id| id.0.as_str()),
        "recent team lookup failed"
    );
    FastApiError::unhandled()
}

async fn namespace_ids(
    transaction: &mut MysqlTransactionService,
    names: &[String],
) -> brz_mysql::MysqlResult<Vec<i64>> {
    #[derive(FromMysqlRow)]
    struct Namespace {
        namespace_id: i64,
    }
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let names = names
        .iter()
        .map(|name| crate::sql_support::quote_sql_literal(name))
        .collect::<Vec<_>>()
        .join(", ");
    let rows: Vec<Namespace> = transaction.fetch_all(
        format!("SELECT namespace.id AS namespace_id FROM namespace WHERE namespace.name IN ({names}) AND namespace.is_active IS true"),
        (),
    ).await?;
    Ok(rows.into_iter().map(|row| row.namespace_id).collect())
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn recent_teams_lease_keeps_transaction_and_nested_request_identity() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
        use brz_http_server::Context;
        let fixture = MysqlRows::start(|_| vec![("id", Value::I64(1))]).await;
        let context =
            Context::request().with_value(transaction_outcome::ApiRequestId("api-42".into()));
        let (ids, lease) = context
            .scope(transaction_outcome::run_until_response(
                &fixture.mysql,
                |tx| {
                    Box::pin(async move {
                        let nested = Context::current();
                        assert_eq!(
                            nested.get::<transaction_outcome::ApiRequestId>().unwrap().0,
                            "api-42"
                        );
                        let direct = tx.context();
                        Ok(Completion::Rollback([
                            (direct.request_id(), direct.task_id()),
                            (nested.request_id(), nested.task_id()),
                        ]))
                    })
                },
                || (),
            ))
            .await;
        assert_eq!(ids.unwrap(), [(context.request_id(), context.task_id()); 2]);
        drop(lease);
    }

    use super::*;
    use serde_json::json;
    fn quick_access_team(id: i64, user_id: i64, name: &str, payload: &Value) -> Value {
        let payload = OpaqueJson::from(payload.clone());
        crate::json_contract_tests::serialized(super::quick_access_team(
            id, user_id, name, &payload,
        ))
        .unwrap()
    }
    #[test]
    fn team_legacy_json_baseline() {
        let output: Vec<_> = [json!({}), Value::Null, json!([]),
            json!({"metadata":{"displayName":null},"spec":{"recommended_mode":null,"bind_mode":[]},"agent_type":{}}),
            json!({"metadata":{"displayName":42},"spec":{"recommended_mode":[],"bind_mode":["code","chat"]},"agent_type":false}),
            json!({"metadata":{"displayName":""},"spec":{"recommended_mode":"","bind_mode":["code"]}})
        ].into_iter().map(|payload| quick_access_team(1, 0, "team", &payload)).collect();
        crate::json_contract_tests::assert_fixture("recent_teams", output);
    }

    #[test]
    fn quick_access_team_maps_bind_mode() {
        let team_json = json!({
            "metadata": {"displayName": "AI Video Editor"},
            "spec": {"bind_mode": ["chat"]},
        });
        let team = quick_access_team(273383, 0, "Video AI Editing Assistant", &team_json);
        assert_eq!(team["display_name"], "AI Video Editor");
        assert_eq!(team["is_system"], true);
        assert_eq!(team["recommended_mode"], "chat");
        assert_eq!(team["agent_type"], Value::Null);
    }

    #[test]
    fn quick_access_team_recommended_mode_combinations() {
        let both = json!({"spec": {"bind_mode": ["chat", "code"]}});
        assert_eq!(
            quick_access_team(1, 7, "t", &both)["recommended_mode"],
            "both"
        );
        let code = json!({"spec": {"bind_mode": ["code"]}});
        assert_eq!(
            quick_access_team(1, 7, "t", &code)["recommended_mode"],
            "code"
        );
        let none = json!({"spec": {}});
        assert_eq!(
            quick_access_team(1, 7, "t", &none)["recommended_mode"],
            "chat"
        );
        let missing_display = json!({"metadata": {}});
        assert_eq!(
            quick_access_team(1, 7, "t", &missing_display)["display_name"],
            Value::Null
        );
    }

    #[test]
    fn empty_display_name_and_name_use_source_fallbacks() {
        // `_quick_access_team_from_data`: an empty `displayName` collapses to
        // null, and an empty team name falls back to `Team {id}`.
        let payload = json!({"metadata": {"displayName": ""}, "spec": {"bind_mode": ["chat"]}});
        let team = quick_access_team(77, 0, "", &payload);
        assert_eq!(team["display_name"], Value::Null);
        assert_eq!(team["name"], "Team 77");
    }
}
