// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::permissions::EntityResolvers;
use anyhow::{Context, Result, ensure};
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use wegent_channel_streaming::dingtalk_chatbot::ResolvedChatbotMessage;
use wegent_channel_streaming::messager_config::active_dingtalk_channel_spec;
use wegent_execution_preparation::resolution::{self, KindRow, ModelResolutionError};
use wegent_execution_preparation::subtask_bot::bot_by_id;
use wegent_python_compat::json_compat::python_truthy;

use crate::RuntimeResources;
use crate::task_skills::kinds::KindCacheStore;

use super::conversation::cache_value;

pub(super) fn expired_notice(timeout: std::time::Duration) -> String {
    format!(
        "⏰ 距离上次对话已超过 {} 分钟，已自动开始新对话",
        timeout.as_secs() / 60
    )
}

pub(super) struct Selection {
    pub team: KindRow,
    pub bot_ids: Vec<i64>,
    pub model_id: Option<String>,
    pub model_type: Option<String>,
    pub cloud_model_warning: Option<String>,
}

pub(super) async fn resolve(
    state: &RuntimeResources,
    primary_mysql: &MysqlService,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
    device_id: Option<&str>,
    task_mode: bool,
) -> Result<Selection> {
    let user_id = message.user_id();
    let channel_id = message.message().channel_id();
    let spec = active_dingtalk_channel_spec(primary_mysql, channel_id).await?;
    let team =
        super::commands::resolve_team(state, primary_mysql, redis, message, &spec, task_mode)
            .await?
            .context("DingTalk default team is unavailable")?;
    let resolvers = state.requests.entity_resolvers.for_execution();
    let directory = state
        .requests
        .entity_resolvers
        .execution_directory(state.requests.erp.as_ref());
    let kinds = KindCacheStore::new(primary_mysql, Some(redis), directory, &resolvers);
    let bots = resolution::resolve_team_bots(&kinds, team.user_id, &team.json.0).await?;
    ensure!(
        !bots.bot_ids.is_empty(),
        "DingTalk chat team has no active bots"
    );

    let default_name = spec["defaultModelName"].as_str().filter(|s| !s.is_empty());
    let (mut model_id, mut model_type, compatible) = if task_mode {
        super::commands::task_model(
            state,
            primary_mysql,
            redis,
            message,
            device_id.is_some(),
            default_name,
        )
        .await?
    } else {
        let selection = cache_value(redis, &format!("channel:user_model:{user_id}")).await?;
        if selection.is_object() && python_truthy(&selection) {
            (
                selection["model_name"].as_str().map(str::to_owned),
                selection["model_type"].as_str().map(str::to_owned),
                None,
            )
        } else {
            (default_name.map(str::to_owned), None, None)
        }
    };
    if let Some(name) = model_id.as_deref()
        && (name.is_empty()
            || !model_allowed(
                &state.requests.entity_resolvers,
                primary_mysql,
                redis,
                user_id,
                &bots.bot_ids,
                name,
            )
            .await?)
    {
        model_id = None;
    }
    if model_id.is_none() {
        model_type = None;
    }
    let cloud_model_warning = cloud_warning(model_id.as_deref(), compatible, task_mode, device_id);
    Ok(Selection {
        team,
        bot_ids: bots.bot_ids,
        model_id,
        model_type,
        cloud_model_warning,
    })
}

fn cloud_warning(
    model_id: Option<&str>,
    compatible: Option<bool>,
    task_mode: bool,
    device_id: Option<&str>,
) -> Option<String> {
    model_id
        .filter(|_| task_mode && device_id.is_none() && compatible == Some(false))
        .map(|name| format!(
            "⚠️ 当前模型 **{name}** 不支持云端执行模式\n\n云端执行基于 Claude Code，仅支持 Claude 模型。\n请使用 `/models` 切换到 Claude 模型，或使用 `/use chat` 切回对话模式"
        ))
}

async fn model_allowed(
    entity_resolvers: &EntityResolvers,
    mysql: &MysqlService,
    redis: &RedisService,
    user_id: i64,
    bots: &[i64],
    model_id: &str,
) -> Result<bool> {
    let resolvers = entity_resolvers.for_execution();
    for &bot_id in bots {
        let Some(bot) = bot_by_id(mysql, Some(bot_id)).await? else {
            continue;
        };
        match resolution::check_model_override(
            mysql,
            &resolvers,
            Some(redis),
            user_id,
            &bot.json.0["spec"],
            &bot.name,
            Some(model_id),
        )
        .await
        {
            Ok(()) => {}
            Err(ModelResolutionError::Invalid(_)) => return Ok(false),
            Err(ModelResolutionError::Mysql(error)) => return Err(error.into()),
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_known_incompatible_cloud_override_is_rejected() {
        assert!(
            cloud_warning(Some("model"), Some(false), true, None)
                .unwrap()
                .contains("**model**")
        );
        assert!(cloud_warning(Some("model"), None, true, None).is_none());
        assert!(cloud_warning(Some("model"), Some(true), true, None).is_none());
        assert!(cloud_warning(None, Some(false), true, None).is_none());
        assert!(cloud_warning(Some("model"), Some(false), true, Some("runtime")).is_none());
        assert!(cloud_warning(Some("model"), Some(false), false, None).is_none());
    }
}
