// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use anyhow::Context;
use wegent_runtime_work::private_session_key;

const GUIDANCE: &str = "当前为 Wework 助理模式。发送 /chat 返回 Wegent 聊天。未指定助理的私聊使用账号默认执行设备上的默认助理。";
const RETIRED: &str =
    "任务模式已移除。发送 /standin 进入 Wework 助理模式，或 /chat 返回 Wegent 聊天。";

impl Commands<'_> {
    pub(super) async fn private(&self, cmd: &str, arg: &str) -> Result<Option<String>> {
        let session = Conversation::new(self.message)
            .session_key()
            .context("DingTalk private command missing conversation")?;
        let key = format!("channel:private_session_mode:{}:{session}", self.user);
        let arg = arg.to_lowercase();
        let reply = match cmd {
            "notify" => self.notify(&session, &arg).await?,
            "task" | "switch" | "cancel" => RETIRED.into(),
            "bind" => "已绑定当前私聊会话。".into(),
            "chat" | "standin" | "mode" if cmd != "mode" || !arg.is_empty() => {
                let mode = if cmd == "mode" { arg.as_str() } else { cmd };
                match mode {
                    "chat" | "聊天" => {
                        self.redis.set(key, r#""chat""#).await?;
                        self.set_device("chat", None, None).await?;
                        self.forget().await?;
                        "已返回 Wegent 聊天模式。发送 /standin 可进入 Wework 助理模式。".into()
                    }
                    "standin" | "stand_in" | "助理" => {
                        self.redis.set(key, r#""stand_in""#).await?;
                        format!(
                            "已进入 Wework 助理模式。未指定助理时，将连接账号默认执行设备的主助理。{GUIDANCE}"
                        )
                    }
                    _ => "用法：/mode chat、/mode standin；也可以发送 /chat 或 /standin。".into(),
                }
            }
            _ => match cache_value(self.redis, &key).await?.as_str() {
                Some("stand_in") => GUIDANCE.into(),
                Some("chat") | None if cmd == "mode" => {
                    "当前为 Wegent 聊天模式。发送 /standin 可进入 Wework 助理模式。".into()
                }
                Some("chat") | None => return Ok(None),
                _ => anyhow::bail!("Invalid stored private IM mode"),
            },
        };
        Ok(Some(reply))
    }

    async fn notify(&self, session: &str, arg: &str) -> Result<String> {
        let key = format!("channel:user_global_notification:{}", self.user);
        let (enabled, target, reply) = match arg {
            "on" | "open" | "enable" | "enabled" | "true" | "1" | "开" | "开启" | "打开" => (
                true,
                json!(session),
                "已开启全局 IM 通知，后续任务输出会通知到当前会话。",
            ),
            "off" | "close" | "disable" | "disabled" | "false" | "0" | "关" | "关闭" => (
                false,
                cache_value(self.redis, &key).await?["session_key"].clone(),
                "已关闭全局 IM 通知。",
            ),
            "" | "status" | "状态" | "state" => {
                let settings = cache_value(self.redis, &key).await?;
                if settings
                    .get("enabled")
                    .is_some_and(|flag| !wegent_python_compat::json_compat::python_truthy(flag))
                {
                    return Ok("全局 IM 通知：已关闭。".into());
                }
                let missing = "全局 IM 通知：已开启，但默认 IM 会话不可用。请重新发送 /notify on。";
                let Some(id) = settings["session_key"].as_str().filter(|s| !s.is_empty()) else {
                    return Ok(missing.into());
                };
                let session = cache_value(self.redis, &private_session_key(id)).await?;
                if session["user_id"] != self.user || session["session_key"] != id {
                    return Ok(missing.into());
                }
                let label = match session["channel_type"].as_str().unwrap_or_default() {
                    "dingtalk" => "钉钉",
                    "telegram" => "Telegram",
                    "discord" => "Discord",
                    "weibo" => "微博",
                    other => other,
                };
                let name = session["display_name"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| session["sender_id"].as_str())
                    .unwrap_or_default();
                return Ok(format!(
                    "全局 IM 通知：已开启，默认会话：{label} / {name}。"
                ));
            }
            _ => return Ok("用法：/notify on、/notify off、/notify status。".into()),
        };
        let timestamp = chrono::Local::now()
            .format("%Y-%m-%dT%H:%M:%S%.6f")
            .to_string();
        self.redis
            .set(
                key,
                json!({"enabled":enabled,"session_key":target,"updated_at":timestamp}).to_string(),
            )
            .await?;
        Ok(reply.into())
    }
}
