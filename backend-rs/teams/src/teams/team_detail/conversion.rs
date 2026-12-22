// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Response construction for `GET /api/teams/{team_id}`
//! (`team_kinds_service.get_team_detail` -> `_convert_to_team_dict` ->
//! `TeamDetail`).
use brz_json::{OpaqueJson, RawJson, to_raw_value};
use serde::Deserialize;

use crate::bots::conversion::{BotItem, bot_spec};

use super::super::team_conversion::{
    TeamCrd, agent_type_from_shell, normalize_context_passing,
    recommended_mode as source_recommended_mode,
};
use super::repository::KindRow;

/// `TeamDetail.bots[]` (`BotDetailInfo`): the team member entry plus the
/// resolved `BotInDB` document.
#[derive(serde::Serialize)]
pub(crate) struct BotDetail {
    pub bot_id: i64,
    pub bot_prompt: String,
    pub role: String,
    #[serde(rename = "requireConfirmation")]
    pub require_confirmation: bool,
    #[serde(rename = "contextPassing")]
    pub context_passing: String,
    pub bot: BotItem,
}

/// `Team.workflow` — the collaboration model projection.
#[derive(serde::Serialize)]
pub(crate) struct TeamWorkflow {
    pub mode: Option<String>,
}

/// `TeamDisplayConfig`: the typed source model always serializes its single
/// declared field, null when unset (`TeamDetail` has no `exclude_none`).
#[derive(Default, serde::Serialize)]
pub(crate) struct DisplayConfig {
    pub show_final_answer_only: Option<bool>,
}

/// TeamDetail and TeamInDB revalidate the service's compact mode dictionary
/// through ModeSpec. An omitted hiddenVideoParams is serialized as null.
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModeSpec {
    #[serde(default)]
    allowed_model_categories: Vec<String>,
    hidden_video_params: Option<Vec<String>>,
}

/// `TeamDetail` in the pydantic field declaration order.
#[derive(serde::Serialize)]
pub(crate) struct TeamDetail {
    pub quick_phrases: Vec<String>,
    pub name: String,
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub collaboration_category: Option<String>,
    pub bots: Vec<BotDetail>,
    pub workflow: TeamWorkflow,
    pub bind_mode: Option<Vec<String>>,
    pub mode_spec: Option<ModeSpec>,
    pub is_active: bool,
    pub icon: Option<String>,
    pub display_config: DisplayConfig,
    #[serde(rename = "inputPlaceholder")]
    pub input_placeholder: RawJson,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub knowledge_rerank: Option<serde_json::Value>,
    pub requires_workspace: Option<bool>,
    pub id: i64,
    pub namespace: String,
    pub user_id: i64,
    pub agent_type: Option<String>,
    pub recommended_mode: Option<String>,
    pub publication_status: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub user: Option<wegent_backend_users::user_profile::UserView>,
    pub share_status: i64,
}

/// One resolved team member Bot entry (`_convert_to_team_dict`'s `bots[]`).
pub(crate) struct TeamMemberBot {
    pub bot_id: i64,
    pub bot_prompt: String,
    pub role: String,
    pub require_confirmation: bool,
    pub context_passing: String,
    pub shell_type: String,
}

/// One `Team.spec.members[]` reference the conversion resolves a Bot for.
pub(crate) struct TeamMemberRef {
    pub namespace: String,
    pub name: String,
    pub prompt: String,
    pub role: String,
    pub require_confirmation: bool,
    pub context_passing: String,
}

/// `_convert_to_team_dict`'s typed projection of the Team CRD (without the
/// response-only fields the caller fills from the resolved Bots).
pub(crate) struct TeamConversion {
    pub name: String,
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub collaboration_category: Option<String>,
    pub workflow: TeamWorkflow,
    pub bind_mode: Option<Vec<String>>,
    pub mode_spec: Option<ModeSpec>,
    pub icon: Option<String>,
    pub display_config: DisplayConfig,
    pub input_placeholder: RawJson,
    pub knowledge_rerank: Option<serde_json::Value>,
    pub requires_workspace: Option<bool>,
    pub quick_phrases: Vec<String>,
    pub publication_status: Option<String>,
    pub recommended_mode: String,
    pub members: Vec<TeamMemberRef>,
}

/// Read the requested `spec.<ref>` value as a string, treating an absent or
/// non-string value as unset.
fn string_value(value: &Option<OpaqueJson>) -> Option<String> {
    value
        .as_ref()
        .and_then(|value| value.project::<Option<String>>())
        .flatten()
}

fn bool_value(value: &Option<OpaqueJson>) -> Option<bool> {
    value
        .as_ref()
        .and_then(|value| value.project::<Option<bool>>())
        .flatten()
}

/// `MODEL_FIELD.displayConfig`: the typed source model keeps only
/// `show_final_answer_only` and drops unknown keys.
#[derive(Default, Deserialize)]
#[serde(default)]
struct DisplayConfigSpec {
    show_final_answer_only: Option<bool>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct SpecProjection {
    #[serde(rename = "modeSpec")]
    mode_spec: Option<ModeSpec>,
    #[serde(rename = "displayConfig")]
    display_config: Option<DisplayConfigSpec>,
    #[serde(rename = "knowledgeRerank")]
    knowledge_rerank: Option<serde_json::Value>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Labels {
    collaboration_category: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Metadata {
    labels: Option<Labels>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct DocumentProjection {
    metadata: Option<Metadata>,
    spec: Option<SpecProjection>,
}

/// `normalize_quick_phrases`: trimmed, non-empty, at most six entries.
fn quick_phrases(phrases: &Option<Vec<Option<String>>>) -> Vec<String> {
    phrases
        .iter()
        .flatten()
        .filter_map(|phrase| phrase.as_deref())
        .map(str::trim)
        .filter(|phrase| !phrase.is_empty())
        .take(6)
        .map(str::to_owned)
        .collect()
}

/// `_convert_to_team_dict`'s Team-side projection plus the member references
/// whose Bots the caller resolves.
pub(crate) fn team_conversion(team: &KindRow) -> TeamConversion {
    let crd: TeamCrd = (&team.json.0).into();
    let document = team
        .json
        .0
        .project::<DocumentProjection>()
        .unwrap_or_default();
    let spec = document.spec.unwrap_or_default();
    let display_config = spec.display_config.unwrap_or_default();
    let collaboration_category = document
        .metadata
        .and_then(|metadata| metadata.labels)
        .and_then(|labels| labels.collaboration_category);

    let mut members = Vec::new();
    for member in crd.members() {
        let Some(bot_ref) = member.bot_ref.as_ref() else {
            continue;
        };
        let name = bot_ref.name();
        if name.is_empty() {
            continue;
        }
        members.push(TeamMemberRef {
            namespace: bot_ref.namespace().to_string(),
            name: name.to_string(),
            prompt: member.prompt.clone().unwrap_or_default(),
            role: member.role.clone().unwrap_or_default(),
            require_confirmation: member.require_confirmation.unwrap_or(false),
            context_passing: normalize_context_passing(member.context_passing.as_deref())
                .to_string(),
        });
    }

    let raw_modes: Vec<Option<String>> = crd
        .input
        .bind_mode
        .as_ref()
        .and_then(|value| value.project::<Option<Vec<Option<String>>>>())
        .flatten()
        .unwrap_or_default();
    let bind_mode: Option<Vec<String>> = crd
        .input
        .bind_mode
        .as_ref()
        .and_then(|value| value.project::<Option<Vec<Option<String>>>>())
        .flatten()
        .map(|items| items.into_iter().flatten().collect());
    let recommended_mode = source_recommended_mode(&raw_modes).to_string();
    let input_placeholder =
        to_raw_value(&crd.input.input_placeholder).expect("team configuration serializes");

    TeamConversion {
        name: team.name.clone(),
        display_name: crd
            .document
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.display_name.as_ref())
            .and_then(|value| value.project::<Option<String>>())
            .flatten(),
        description: string_value(&crd.input.description),
        collaboration_category,
        workflow: TeamWorkflow {
            mode: crd.input.collaboration_model.clone(),
        },
        bind_mode,
        mode_spec: spec.mode_spec,
        icon: string_value(&crd.input.icon),
        display_config: DisplayConfig {
            show_final_answer_only: display_config.show_final_answer_only,
        },
        input_placeholder,
        knowledge_rerank: spec.knowledge_rerank,
        requires_workspace: bool_value(&crd.input.requires_workspace),
        quick_phrases: quick_phrases(&crd.input.quick_phrases),
        publication_status: crd
            .input
            .capability
            .as_ref()
            .and_then(|capability| capability.publish_status.as_ref())
            .and_then(|value| value.project::<Option<String>>())
            .flatten(),
        recommended_mode,
        members,
    }
}

/// `TeamDetail` from the converted Team and its resolved Bots.
pub(crate) fn team_detail(
    team: &KindRow,
    conversion: TeamConversion,
    bots: Vec<BotDetail>,
    agent_type: Option<String>,
    user: Option<wegent_backend_users::user_profile::UserView>,
    share_status: i64,
) -> TeamDetail {
    TeamDetail {
        quick_phrases: conversion.quick_phrases,
        name: conversion.name,
        display_name: conversion.display_name,
        description: conversion.description,
        collaboration_category: conversion.collaboration_category,
        bots,
        workflow: conversion.workflow,
        bind_mode: conversion.bind_mode,
        mode_spec: conversion.mode_spec,
        is_active: team.is_active != 0,
        icon: conversion.icon,
        display_config: conversion.display_config,
        input_placeholder: conversion.input_placeholder,
        knowledge_rerank: conversion.knowledge_rerank,
        requires_workspace: conversion.requires_workspace,
        id: team.id,
        namespace: team.namespace.clone(),
        user_id: team.user_id,
        agent_type,
        recommended_mode: Some(conversion.recommended_mode),
        publication_status: conversion.publication_status,
        created_at: super::super::team_conversion::datetime_value(team.created_at),
        updated_at: super::super::team_conversion::datetime_value(team.updated_at),
        user,
        share_status,
    }
}

/// `bot_spec`'s `modelRef` as `(name, namespace)`, only when both are set (the
/// source guards `model_ref_name and model_ref_namespace`).
pub(crate) fn bot_model_ref(json: &OpaqueJson) -> Option<(String, String)> {
    let spec = bot_spec(json);
    let reference = spec.model_ref.as_ref()?;
    let name = reference.name.clone()?;
    let namespace = reference.namespace_or_default();
    if name.is_empty() || namespace.is_empty() {
        return None;
    }
    Some((name, namespace))
}

/// `bot_spec`'s `shellRef` as `(name, namespace)`.
pub(crate) fn bot_shell_ref(json: &OpaqueJson) -> Option<(String, String)> {
    let spec = bot_spec(json);
    let reference = spec.shell_ref.as_ref()?;
    Some((reference.name.clone()?, reference.namespace_or_default()))
}

/// `bot_spec`'s `ghostRef` as `(name, namespace)`.
pub(crate) fn bot_ghost_ref(json: &OpaqueJson) -> Option<(String, String)> {
    let spec = bot_spec(json);
    let reference = spec.ghost_ref.as_ref()?;
    Some((reference.name.clone()?, reference.namespace_or_default()))
}

/// Read `Shell.spec.shellType` / `runtime` from a resolved Shell document.
pub(crate) fn shell_type(json: &OpaqueJson) -> String {
    super::super::team_conversion::shell_kind_type(json).unwrap_or_default()
}

/// `_agent_type_from_shell` over the first resolved member Bot's Shell type.
pub(crate) fn first_agent_type(bots: &[TeamMemberBot]) -> Option<String> {
    bots.first()
        .map(|bot| bot.shell_type.as_str())
        .filter(|shell_type| !shell_type.is_empty())
        .map(agent_type_from_shell)
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_json::OpaqueJson;

    fn team(json: serde_json::Value) -> KindRow {
        KindRow {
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

    #[test]
    fn detail_includes_category_even_without_labels() {
        use serde_json::json;
        for (metadata, expected) in [
            (json!({}), json!(null)),
            (json!({"labels":null}), json!(null)),
            (json!({"labels":{"share_status":"2"}}), json!(null)),
            (
                json!({"labels":{"collaboration_category":"planning"}}),
                json!("planning"),
            ),
        ] {
            let row = team(json!({"metadata":metadata,"spec":{"members":[]}}));
            let detail = team_detail(&row, team_conversion(&row), vec![], None, None, 0);
            let body = serde_json::to_value(detail).unwrap();
            assert_eq!(body.get("collaboration_category"), Some(&expected));
        }
    }

    #[test]
    fn detail_distinguishes_absent_mode_from_default_and_explicit_video_settings() {
        use serde_json::json;
        for (spec, expected) in [
            (json!({}), json!(null)),
            (json!({"modeSpec": null}), json!(null)),
            (
                json!({"modeSpec": {}}),
                json!({"allowedModelCategories": [], "hiddenVideoParams": null}),
            ),
            (
                json!({"modeSpec": {"allowedModelCategories": ["image", "video"]}}),
                json!({"allowedModelCategories": ["image", "video"], "hiddenVideoParams": null}),
            ),
            (
                json!({"modeSpec": {"hiddenVideoParams": [], "extra": true}}),
                json!({"allowedModelCategories": [], "hiddenVideoParams": []}),
            ),
            (
                json!({"modeSpec": {"hiddenVideoParams": ["duration", "size"]}}),
                json!({"allowedModelCategories": [], "hiddenVideoParams": ["duration", "size"]}),
            ),
        ] {
            let row = team(json!({"spec": spec}));
            let detail = team_detail(&row, team_conversion(&row), vec![], None, None, 0);
            let body = serde_json::to_value(detail).unwrap();
            assert_eq!(body.get("mode_spec"), Some(&expected));
        }
    }

    /// The recorded Team's `_convert_to_team_dict` projection.
    #[test]
    fn recorded_team_projects_display_config_and_members() {
        let conversion = team_conversion(&team(serde_json::json!({
            "spec": {
                "members": [{
                    "botRef": {"name": "Copy of 合同专家-bot", "namespace": "yuleshangye"},
                    "role": "leader",
                    "contextPassing": "unknown-value"
                }],
                "collaborationModel": "solo",
                "bind_mode": ["chat"],
                "requiresWorkspace": true
            }
        })));
        assert_eq!(conversion.name, "Copy of 合同大师");
        assert_eq!(conversion.workflow.mode.as_deref(), Some("solo"));
        assert_eq!(conversion.bind_mode, Some(vec!["chat".to_string()]));
        assert_eq!(conversion.display_config.show_final_answer_only, None);
        assert_eq!(conversion.members.len(), 1);
        assert_eq!(conversion.members[0].role, "leader");
        // `normalize_context_passing` maps unsupported values to `none`.
        assert_eq!(conversion.members[0].context_passing, "none");
        assert!(!conversion.members[0].require_confirmation);
    }

    /// `_recommended_mode`: both, code, or chat.
    #[test]
    fn recommended_mode_follows_bind_mode() {
        let modes = |items: &[&str]| {
            items
                .iter()
                .map(|item| Some(item.to_string()))
                .collect::<Vec<_>>()
        };
        assert_eq!(source_recommended_mode(&modes(&["chat", "code"])), "both");
        assert_eq!(source_recommended_mode(&modes(&["code"])), "code");
        assert_eq!(source_recommended_mode(&modes(&["chat"])), "chat");
        assert_eq!(source_recommended_mode(&modes(&[])), "chat");
    }

    /// `normalize_quick_phrases` trims, drops empty entries, and caps at six.
    #[test]
    fn quick_phrases_are_trimmed_and_capped() {
        let phrases = Some(vec![
            Some(" a ".to_string()),
            Some(String::new()),
            Some(" b ".to_string()),
            Some("c".to_string()),
            Some("d".to_string()),
            Some("e".to_string()),
            Some("f".to_string()),
            Some("g".to_string()),
        ]);
        assert_eq!(
            super::quick_phrases(&phrases),
            vec!["a", "b", "c", "d", "e", "f"]
        );
        assert!(super::quick_phrases(&None).is_empty());
    }

    /// The Bot summary/projection helpers read the recorded Bot CRD refs.
    #[test]
    fn bot_references_come_from_the_bot_crd() {
        let json = OpaqueJson::from_serializable(serde_json::json!({
            "spec": {
                "ghostRef": {"name": "Copy of 合同专家-bot-ghost", "namespace": "yuleshangye"},
                "shellRef": {"name": "Chat", "namespace": "default"},
                "modelRef": {"name": "example-model", "namespace": "default"}
            }
        }));
        assert_eq!(
            bot_ghost_ref(&json),
            Some((
                "Copy of 合同专家-bot-ghost".to_string(),
                "yuleshangye".to_string()
            ))
        );
        assert_eq!(
            bot_shell_ref(&json),
            Some(("Chat".to_string(), "default".to_string()))
        );
        assert_eq!(
            bot_model_ref(&json),
            Some(("example-model".to_string(), "default".to_string()))
        );
    }
}
