// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! TeamInDB includes BotSummary rather than the full BotInDB and owner.
use super::super::summary_components;
use super::{FastApiError, KindRecord, OpaqueJson, TeamsState, cached_kind, conversion, repo};
use crate::teams::team_conversion::{agent_type_from_shell, datetime_value};
use brz_json::RawJson;
use serde::Serialize;
use serde_json::{Value, json};

#[derive(brz_mysql::FromMysqlRow)]
struct Refreshed {
    id: i64,
    user_id: i64,
    name: String,
    namespace: String,
    json: brz_mysql::Json<OpaqueJson>,
    is_active: i8,
    created_at: chrono::NaiveDateTime,
    updated_at: chrono::NaiveDateTime,
}

#[derive(Serialize)]
pub(super) struct TeamInDb {
    quick_phrases: Vec<String>,
    name: String,
    #[serde(rename = "displayName")]
    display_name: Option<String>,
    description: Option<String>,
    collaboration_category: Option<String>,
    bots: Vec<Member>,
    workflow: conversion::TeamWorkflow,
    bind_mode: Option<Vec<String>>,
    mode_spec: Option<conversion::ModeSpec>,
    is_active: bool,
    icon: Option<String>,
    display_config: conversion::DisplayConfig,
    #[serde(rename = "inputPlaceholder")]
    input_placeholder: RawJson,
    #[serde(skip_serializing_if = "Option::is_none")]
    knowledge_rerank: Option<serde_json::Value>,
    requires_workspace: Option<bool>,
    id: i64,
    user_id: i64,
    namespace: String,
    created_at: String,
    updated_at: String,
    user: Option<()>,
    share_status: i64,
    agent_type: Option<String>,
    recommended_mode: String,
    publication_status: Option<String>,
}
#[derive(Serialize)]
struct Member {
    bot_id: i64,
    bot_prompt: String,
    role: String,
    #[serde(rename = "requireConfirmation")]
    require_confirmation: bool,
    #[serde(rename = "contextPassing")]
    context_passing: String,
    bot: Summary,
}
#[derive(Serialize)]
struct Summary {
    agent_config: Value,
    agent_name: Option<String>,
    shell_type: String,
}

fn config(model: &KindRecord, owner: i64) -> Value {
    let spec = &model.json.0["spec"];
    if spec["isCustomConfig"] == true {
        let mut config = spec["modelConfig"].as_object().cloned().unwrap_or_default();
        if let Some(protocol) = spec["protocol"].as_str().filter(|s| !s.is_empty()) {
            config.insert("protocol".into(), json!(protocol));
        }
        Value::Object(config)
    } else {
        json!({"bind_model":model.name,"bind_model_type":if model.user_id==owner{"user"}else{"public"}})
    }
}

pub(super) async fn refresh(
    mut mysql: impl brz_mysql::MysqlExecutor,
    id: i64,
) -> brz_mysql::MysqlResult<repo::KindRow> {
    let row: Refreshed = mysql.fetch_one(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
         kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at \nFROM kinds \nWHERE kinds.id = ?",
        (id,),
    ).await?;
    let team = repo::KindRow {
        id: row.id,
        user_id: row.user_id,
        name: row.name,
        namespace: row.namespace,
        json: row.json,
        is_active: row.is_active,
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
    Ok(team)
}

pub(super) async fn summary(
    state: &TeamsState,
    team: repo::KindRow,
) -> Result<TeamInDb, FastApiError> {
    let converted = conversion::team_conversion(&team);
    let mut bots = Vec::new();
    for member in converted.members {
        let Some(bot) =
            cached_kind(state, team.user_id, "Bot", &member.namespace, &member.name).await?
        else {
            continue;
        };
        let (shell_type, model) = summary_components(state, &bot).await?;
        let agent_config = model
            .as_ref()
            .map(|m| config(m, bot.user_id))
            .unwrap_or_else(|| json!({}));
        bots.push(Member {
            bot_id: bot.id,
            bot_prompt: member.prompt,
            role: member.role,
            require_confirmation: member.require_confirmation,
            context_passing: member.context_passing,
            bot: Summary {
                agent_config,
                agent_name: None,
                shell_type,
            },
        });
    }
    let agent_type = bots
        .first()
        .map(|b| b.bot.shell_type.as_str())
        .filter(|s| !s.is_empty())
        .map(agent_type_from_shell);
    Ok(TeamInDb {
        quick_phrases: converted.quick_phrases,
        name: team.name,
        display_name: converted.display_name,
        description: converted.description,
        collaboration_category: converted.collaboration_category,
        bots,
        workflow: converted.workflow,
        bind_mode: converted.bind_mode,
        mode_spec: converted.mode_spec,
        is_active: team.is_active != 0,
        icon: converted.icon,
        display_config: converted.display_config,
        input_placeholder: converted.input_placeholder,
        knowledge_rerank: converted.knowledge_rerank,
        requires_workspace: converted.requires_workspace,
        id: team.id,
        user_id: team.user_id,
        namespace: team.namespace,
        created_at: datetime_value(team.created_at),
        updated_at: datetime_value(team.updated_at),
        user: None,
        share_status: 0,
        agent_type,
        recommended_mode: converted.recommended_mode,
        publication_status: converted.publication_status,
    })
}
