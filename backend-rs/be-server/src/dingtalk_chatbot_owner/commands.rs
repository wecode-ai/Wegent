// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! IM commands only consume recognized slash commands. Typed text and attachments
//! remain available to the normal chat or stand-in routing path.
use super::conversation::{Conversation, cache_value};
use crate::RuntimeResources;
use anyhow::{Result, ensure};
use brz_mysql::MysqlService;
use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_chatbot::{
    ResolvedChatbotMessage, parse_im_command as parse,
};
use wegent_channel_streaming::messager_config::active_dingtalk_channel_spec;

mod devices;
mod models;
mod private;
mod teams;
mod text;
pub(super) use devices::{device_selection, online_route};

pub(super) async fn touch(redis: &RedisService, message: &ResolvedChatbotMessage) -> Result<()> {
    Conversation::new(message).touch(redis).await
}

struct Commands<'a> {
    state: &'a RuntimeResources,
    mysql: &'a MysqlService,
    redis: &'a RedisService,
    message: &'a ResolvedChatbotMessage,
    user: i64,
}

pub(super) async fn handle(
    state: &RuntimeResources,
    mysql: &MysqlService,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
) -> Result<Option<String>> {
    let Some((cmd, arg)) = parse(message.message().text()) else {
        return Ok(None);
    };
    let ctx = Commands::new(state, mysql, redis, message);
    if !message.message().is_group()
        && let Some(reply) = ctx.private(cmd, arg).await?
    {
        return Ok(Some(reply));
    }
    let reply = match cmd {
        "help" => text::HELP_MESSAGE.into(),
        "new" => {
            ctx.forget().await?;
            "✅ 已开始新对话，请发送您的消息".into()
        }
        "agents" => ctx.teams(arg).await?,
        "models" => ctx.models(arg).await?,
        "devices" => ctx.devices(arg).await?,
        "use" if !arg.is_empty() => ctx.switch_mode(arg).await?,
        "status" | "use" => ctx.status().await?,
        "notify" => String::new(),
        _ => "该命令仅支持私聊，请在与机器人的私聊中使用。".into(),
    };
    Ok(Some(reply))
}

pub(super) async fn resolve_team(
    state: &RuntimeResources,
    mysql: &MysqlService,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
    spec: &Value,
    task_mode: bool,
) -> Result<Option<wegent_execution_preparation::resolution::KindRow>> {
    let ctx = Commands::new(state, mysql, redis, message);
    if task_mode {
        ctx.task_team(spec).await
    } else {
        Ok(ctx.selected_team(spec).await?.0)
    }
}

pub(super) async fn task_model(
    state: &RuntimeResources,
    mysql: &MysqlService,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
    device: bool,
    default_name: Option<&str>,
) -> Result<(Option<String>, Option<String>, Option<bool>)> {
    Commands::new(state, mysql, redis, message)
        .task_model(device, default_name)
        .await
}

impl<'a> Commands<'a> {
    fn new(
        state: &'a RuntimeResources,
        mysql: &'a MysqlService,
        redis: &'a RedisService,
        message: &'a ResolvedChatbotMessage,
    ) -> Self {
        Self {
            state,
            mysql,
            redis,
            message,
            user: message.user_id(),
        }
    }
    async fn forget(&self) -> Result<()> {
        Conversation::new(self.message).forget(self.redis).await
    }
    async fn spec(&self) -> Result<Value> {
        active_dingtalk_channel_spec(self.mysql, self.message.message().channel_id()).await
    }
    async fn save(&self, key: String, value: Value, days: u64) -> Result<()> {
        let options = SetOptions::default().with_expiration(SetExpiration::Seconds(days * 86400));
        ensure!(
            self.redis.set_with(key, value.to_string(), options).await?,
            "DingTalk selection was not saved"
        );
        Ok(())
    }
    async fn status(&self) -> Result<String> {
        let device = self.selection().await?;
        let (mode, info) = match device["device_type"].as_str() {
            Some("local") => ("💻 本地设备模式", self.device_status(&device).await?),
            Some("cloud") => ("☁️ 云端执行模式", String::new()),
            _ => ("💬 对话模式", String::new()),
        };
        let spec = self.spec().await?;
        let (team, custom) = self.selected_team(&spec).await?;
        let team = team.as_ref().map(teams::display_name).unwrap_or("未配置");
        let suffix = if custom { " (用户选择)" } else { "" };
        let selected = self.model_selection().await?;
        let mut model = models::current_display(&selected, &spec).to_owned();
        if device["device_type"] == "local"
            && let Some(name) = self.device_model(&selected).await?
        {
            model = name;
        }
        Ok(format!(
            "📊 **当前状态**\n\n**当前智能体**: {team}{suffix}\n**执行模式**: {mode}\n{info}**当前模型**: {model}\n\n💡 使用 `/agents` 切换智能体，`/use` 切换执行模式，`/models` 切换模型，`/devices` 切换设备"
        ))
    }
}

fn index(arg: &str) -> Option<usize> {
    (!arg.is_empty() && arg.bytes().all(|b| b.is_ascii_digit())).then(|| {
        arg.parse::<usize>()
            .ok()
            .and_then(|i| i.checked_sub(1))
            .unwrap_or(usize::MAX)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aliases_preserve_arguments_and_unknown_commands_remain_messages() {
        assert_eq!(
            parse(" /ModEL@bot   Big Model  "),
            Some(("models", "Big Model"))
        );
        assert_eq!(parse("/通知 开启"), Some(("notify", "开启")));
        assert_eq!(parse("/助理"), Some(("standin", "")));
        assert_eq!(parse("/stand-in"), Some(("standin", "")));
        assert_eq!(parse("/not-a-command"), None);
        assert_eq!(index("0"), Some(usize::MAX));
        assert_eq!(index("01"), Some(0));
    }
}
