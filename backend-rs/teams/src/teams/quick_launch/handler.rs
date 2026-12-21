// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Handler for `GET /api/users/quick-launch`
//! (source `app.api.endpoints.users.get_user_quick_launch`).
//!
//! Flow, in source order:
//! 1. `get_current_user` resolves the Bearer JWT to a `users` row.
//! 2. `system_configs` row `quick_launch_functions` provides the raw
//!    `functions` list (`_get_system_config_value`).
//! 3. `_load_quick_launch_function_configs` validates each raw item into a
//!    `QuickLaunchFunctionConfig` (invalid items are skipped), then the
//!    enabled configs are sorted by `order` (stable) and each team is
//!    resolved through `kind_service.get_team_by_id`; missing teams drop the
//!    function.
//! 4. `_get_user_quick_access_team_ids` reads
//!    `preferences.quick_access.teams` and each favorite team becomes a
//!    `QuickLaunchFavoriteAgent` (missing teams are skipped).
use crate::json_compat::OptionalOpaqueJsonExt;
use brz_json::{JsonProjection, OpaqueJson};
use serde_json::Value;
use wegent_quick_launch::{
    FunctionConfig, InputPreset, MAX_QUICK_PHRASES, function_config_from_value,
    presets_from_phrases,
};

use super::super::auth::TeamsUser;
use super::super::http_error::HttpError;
use super::repository as repo;
use crate::TeamsState;

/// API projections retain explicit nulls; raw team extension values remain JSON.
#[derive(serde::Serialize)]
struct SystemFunctionResponse {
    input_presets: Vec<InputPreset>,
    id: String,
    title: String,
    description: Option<String>,
    icon: Option<String>,
    cover: Option<String>,
    team_id: i64,
    enabled: bool,
    order: i64,
    #[serde(rename = "type")]
    kind: &'static str,
    name: String,
    bind_mode: Vec<brz_json::RawJson>,
    recommended_mode: &'static str,
}
#[derive(serde::Serialize)]
struct FavoriteAgentResponse {
    quick_phrases: Vec<String>,
    input_presets: Vec<InputPreset>,
    #[serde(rename = "type")]
    kind: &'static str,
    id: i64,
    team_id: i64,
    name: String,
    title: String,
    description: Option<String>,
    icon: Option<String>,
    bind_mode: Vec<brz_json::RawJson>,
    recommended_mode: &'static str,
    agent_type: brz_json::RawJson,
}
#[derive(serde::Serialize)]
struct QuickLaunchResponse {
    system_functions: Vec<SystemFunctionResponse>,
    favorite_agents: Vec<FavoriteAgentResponse>,
}

// The `users.preferences` column decodes as JSON like the source `User`
// model; the users auth projection decodes it as a plain string, so this
// handler re-decodes the authenticated user's preferences payload.
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct PreferencesInput {
    quick_access: Option<QuickAccessInput>,
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct QuickAccessInput {
    teams: Option<Vec<Option<i64>>>,
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct SystemFunctionsInput {
    functions: Option<Vec<Option<Value>>>,
}

fn user_quick_access_team_ids(preferences: &str) -> Vec<i64> {
    serde_json::from_str::<JsonProjection<PreferencesInput>>(preferences)
        .ok()
        .and_then(|input| input.value)
        .and_then(|input| input.quick_access)
        .and_then(|input| input.teams)
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .collect()
}

fn normalized_phrases(items: &[Option<String>]) -> Vec<String> {
    items
        .iter()
        .filter_map(|item| item.as_deref())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .take(MAX_QUICK_PHRASES)
        .map(str::to_owned)
        .collect()
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct LaunchTeamInput {
    metadata: Option<LaunchMetadata>,
    spec: Option<LaunchSpec>,
    recommended_mode: Option<String>,
    agent_type: Option<OpaqueJson>,
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct LaunchMetadata {
    name: Option<String>,
    #[serde(rename = "displayName")]
    display_name: Option<String>,
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct LaunchSpec {
    description: Option<String>,
    icon: Option<String>,
    capability: Option<LaunchCapability>,
    bind_mode: Option<Vec<BindMode>>,
    recommended_mode: Option<String>,
    quick_phrases: Option<Vec<Option<String>>>,
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct LaunchCapability {
    description: Option<String>,
    icon: Option<String>,
}
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(untagged)]
enum BindMode {
    Known(String),
    Other(OpaqueJson),
}
impl LaunchTeamInput {
    fn recommended_mode(&self) -> &'static str {
        if let Some(modes) = self.spec.as_ref().and_then(|spec| spec.bind_mode.as_ref()) {
            let has = |name| {
                modes
                    .iter()
                    .any(|mode| matches!(mode, BindMode::Known(value) if value==name))
            };
            return if has("chat") && has("code") {
                "both"
            } else if has("code") {
                "code"
            } else {
                "chat"
            };
        }
        match self
            .recommended_mode
            .as_deref()
            .or_else(|| self.spec.as_ref()?.recommended_mode.as_deref())
        {
            Some("chat") => "chat",
            Some("code") => "code",
            _ => "both",
        }
    }
    fn bind_modes(&self) -> Vec<brz_json::RawJson> {
        self.spec
            .as_ref()
            .and_then(|spec| spec.bind_mode.as_ref())
            .into_iter()
            .flatten()
            .map(|mode| brz_json::to_raw_value(mode).expect("bind mode serializes"))
            .collect()
    }
}
#[cfg(test)]
fn team_recommended_mode(team_json: &Value) -> &'static str {
    JsonProjection::<LaunchTeamInput>::from_json(team_json)
        .value
        .unwrap_or_default()
        .recommended_mode()
}

fn system_function_response(
    config: &FunctionConfig,
    team: &repo::TeamKindRow,
) -> SystemFunctionResponse {
    let input = team
        .kinds_json
        .0
        .project::<LaunchTeamInput>()
        .unwrap_or_default();
    let spec = input.spec.as_ref();
    let capability = spec.and_then(|spec| spec.capability.as_ref());
    let description = config
        .description
        .clone()
        .filter(|value| !value.is_empty())
        .or_else(|| capability?.description.clone())
        .or_else(|| spec?.description.clone());
    let icon = config
        .icon
        .clone()
        .filter(|value| !value.is_empty())
        .or_else(|| capability?.icon.clone())
        .or_else(|| spec?.icon.clone());
    let name = input
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.name.clone())
        .unwrap_or_else(|| format!("team-{}", config.team_id));
    SystemFunctionResponse {
        input_presets: config.input_presets.clone(),
        id: config.id.clone(),
        title: config.title.clone(),
        description,
        icon,
        cover: config.cover.clone().filter(|value| !value.is_empty()),
        team_id: config.team_id,
        enabled: config.enabled,
        order: config.order,
        kind: "system_function",
        name,
        bind_mode: input.bind_modes(),
        recommended_mode: input.recommended_mode(),
    }
}

fn favorite_agent_response(team: &repo::TeamKindRow) -> FavoriteAgentResponse {
    let input = team
        .kinds_json
        .0
        .project::<LaunchTeamInput>()
        .unwrap_or_default();
    let metadata = input.metadata.as_ref();
    let spec = input.spec.as_ref();
    let name = metadata
        .and_then(|metadata| metadata.name.clone())
        .unwrap_or_else(|| format!("team-{}", team.kinds_id));
    let title = metadata
        .and_then(|metadata| {
            metadata
                .display_name
                .clone()
                .or_else(|| metadata.name.clone())
        })
        .unwrap_or_else(|| format!("Team {}", team.kinds_id));
    let quick_phrases = normalized_phrases(
        spec.and_then(|spec| spec.quick_phrases.as_deref())
            .unwrap_or(&[]),
    );
    let input_presets = presets_from_phrases(&quick_phrases);
    FavoriteAgentResponse {
        quick_phrases,
        input_presets,
        kind: "favorite_agent",
        id: team.kinds_id,
        team_id: team.kinds_id,
        name,
        title,
        description: spec.and_then(|spec| spec.description.clone()),
        icon: spec.and_then(|spec| spec.icon.clone()),
        bind_mode: input.bind_modes(),
        recommended_mode: input.recommended_mode(),
        agent_type: input.agent_type.raw_or(()),
    }
}

/// GET /api/users/quick-launch: the quick-launch free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/users/quick-launch", group = teams)]
async fn get_user_quick_launch(
    #[inject(state)] state: &TeamsState,
    #[auth] current_user: TeamsUser,
) -> Result<QuickLaunchResponse, HttpError> {
    quick_launch(state, current_user).await
}

/// Handler body for `GET /api/users/quick-launch`.
async fn quick_launch(
    state: &TeamsState,
    current_user: TeamsUser,
) -> Result<QuickLaunchResponse, HttpError> {
    quick_launch_response(state, current_user.0.users_preferences.as_str()).await
}

/// Build the `QuickLaunchResponse` body.
async fn quick_launch_response(
    state: &TeamsState,
    preferences: &str,
) -> Result<QuickLaunchResponse, HttpError> {
    let internal = |error: brz_mysql::MysqlError| HttpError::internal(error.to_string());

    // `_get_system_config_value`: the `functions` list (absent config = {}).
    let system_config = repo::quick_launch_system_config(&state.mysql)
        .await
        .map_err(internal)?;
    let raw_functions = system_config
        .as_ref()
        .and_then(|config| {
            config
                .system_configs_config_value
                .0
                .project::<SystemFunctionsInput>()
        })
        .and_then(|input| input.functions)
        .unwrap_or_default();

    // `_load_quick_launch_function_configs` then a stable sort by `order`.
    let mut function_configs: Vec<FunctionConfig> = raw_functions
        .into_iter()
        .flatten()
        .filter_map(|value| function_config_from_value(&value))
        .collect();
    function_configs.sort_by_key(|config| config.order);

    let mut system_functions = Vec::new();
    for config in &function_configs {
        // `_build_system_function` drops disabled functions and missing
        // teams.
        if !config.enabled {
            continue;
        }
        let team = repo::team_kind_by_id(&state.mysql, config.team_id)
            .await
            .map_err(internal)?;
        if let Some(team) = team {
            system_functions.push(system_function_response(config, &team));
        }
    }

    // `_get_user_quick_access_team_ids` then `_build_favorite_agent`.
    let mut favorite_agents = Vec::new();
    for team_id in user_quick_access_team_ids(preferences) {
        let team = repo::team_kind_by_id(&state.mysql, team_id)
            .await
            .map_err(internal)?;
        if let Some(team) = team {
            favorite_agents.push(favorite_agent_response(&team));
        }
    }

    Ok(QuickLaunchResponse {
        system_functions,
        favorite_agents,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn user_team_ids_read_quick_access_preferences() {
        let preferences = json!({
            "company_profile": {"name": "Carol"},
            "quick_access": {"version": 1, "teams": [110467, 110600]}
        })
        .to_string();
        assert_eq!(
            user_quick_access_team_ids(&preferences),
            vec![110467, 110600]
        );
    }

    #[test]
    fn user_team_ids_fall_back_to_empty() {
        assert!(user_quick_access_team_ids("not json").is_empty());
        assert!(user_quick_access_team_ids("{\"quick_access\": {}}").is_empty());
    }

    #[test]
    fn function_config_parses_and_migrates_phrases() {
        let raw = json!({
            "id": "f1", "title": "T", "team_id": 7,
            "quick_phrases": [" a ", "", "b"],
        });
        let config = function_config_from_value(&raw).expect("valid config");
        assert_eq!(config.team_id, 7);
        assert!(config.enabled);
        assert_eq!(config.order, 0);
        assert_eq!(config.input_presets.len(), 2);
        assert_eq!(config.input_presets[0].id, "preset_1");
        assert_eq!(config.input_presets[0].title, "a");
    }

    #[test]
    fn function_config_rejects_missing_required_fields() {
        assert!(
            function_config_from_value(&json!({"id": "", "title": "t", "team_id": 1})).is_none()
        );
        assert!(function_config_from_value(&json!({"id": "f", "team_id": 1})).is_none());
        assert!(function_config_from_value(&json!("not an object")).is_none());
    }

    #[test]
    fn preset_json_keeps_model_field_order() {
        let preset = InputPreset {
            id: "preset_1".to_string(),
            title: "t".to_string(),
            prompt: None,
            options: wegent_quick_launch::PresetOptions {
                enable_deep_thinking: None,
                enable_clarification: Some(true),
                force_override: None,
                selected_skill_names: vec!["a".to_string()],
            },
            source_attachment_ids: vec![5],
        };
        let value = serde_json::to_value(preset).unwrap();
        let keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            ["id", "title", "prompt", "options", "source_attachment_ids"]
        );
        assert_eq!(value["options"]["enable_clarification"], json!(true));
        assert_eq!(value["options"]["selected_skill_names"], json!(["a"]));
    }

    #[test]
    fn recommended_mode_reduces_bind_mode_list() {
        let team = json!({"spec": {"bind_mode": ["code"]}});
        assert_eq!(team_recommended_mode(&team), "code");
        let team = json!({"spec": {"bind_mode": ["chat", "code"]}});
        assert_eq!(team_recommended_mode(&team), "both");
        let team = json!({"spec": {"bind_mode": ["image"]}});
        assert_eq!(team_recommended_mode(&team), "chat");
        let team = json!({"spec": {"recommended_mode": "code"}});
        assert_eq!(team_recommended_mode(&team), "code");
        let team = json!({"spec": {"recommended_mode": "weird"}});
        assert_eq!(team_recommended_mode(&team), "both");
        assert_eq!(team_recommended_mode(&json!({})), "both");
    }
}
