// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::device_identity::resolve_runtime_route_identity;
use text::{DEVICES_EMPTY, DEVICES_FOOTER, DEVICES_HEADER};
use wegent_devices::{
    device_online_state::online_key,
    devices::{DeviceItem, list_all_devices},
};

fn device(kind: &str, id: Option<&str>, name: Option<&str>) -> Value {
    json!({"device_type":kind,"device_id":id,"device_name":name})
}

pub(in crate::dingtalk_chatbot_owner) async fn device_selection(
    mysql: &MysqlService,
    redis: &RedisService,
    user_id: i64,
) -> Result<Value> {
    let selection = cache_value(redis, &format!("channel:user_device:{user_id}")).await?;
    if matches!(
        selection["device_type"].as_str(),
        Some("chat" | "local" | "cloud")
    ) {
        return Ok(selection);
    }
    match preference(mysql, redis, user_id).await {
        Ok(Some(value)) => Ok(value),
        Ok(None) => Ok(device("chat", None, None)),
        Err(error) => {
            tracing::warn!(%error,user_id,"Unable to read default execution target");
            Ok(device("chat", None, None))
        }
    }
}

async fn preference(
    mysql: &MysqlService,
    redis: &RedisService,
    user: i64,
) -> Result<Option<Value>> {
    let raw: Option<String> = mysql
        .fetch_optional(
            "SELECT preferences FROM users WHERE id = ? LIMIT 1",
            (user,),
        )
        .await?;
    let Some(raw) = raw else { return Ok(None) };
    let prefs = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
    let Some(target) = prefs["default_execution_target"]
        .as_str()
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    if target == "cloud" {
        return Ok(Some(device("cloud", None, None)));
    }
    let identity = resolve_runtime_route_identity(mysql, user, target).await?;
    let id = identity
        .as_ref()
        .map(|i| i.runtime_device_id.as_str())
        .unwrap_or(target);
    let online = cache_value(redis, &online_key(user, id)).await?;
    Ok(Some(device("local", Some(id), online["name"].as_str())))
}

fn live(online: &Value, instance: &Option<String>) -> bool {
    online["socket_id"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
        && online
            .as_object()
            .is_some_and(|o| wegent_runtime_work::runtime_instance_matches(instance, o))
}

fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

pub(in crate::dingtalk_chatbot_owner) async fn online_route(
    mysql: &MysqlService,
    redis: &RedisService,
    user: i64,
    selection: &Value,
) -> Result<Option<(String, Value)>> {
    let Some(id) = selection["device_id"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Some(route) = resolve_runtime_route_identity(mysql, user, id).await? else {
        return Ok(None);
    };
    let online = cache_value(redis, &online_key(user, &route.runtime_device_id)).await?;
    if !live(&online, &route.runtime_instance_id) {
        return Ok(None);
    }
    if route.runtime_device_id != id {
        let name = selection["device_name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(&route.logical_device_id);
        let updated = device("local", Some(&route.runtime_device_id), Some(name));
        let options = SetOptions::default().with_expiration(SetExpiration::Seconds(30 * 86400));
        ensure!(
            redis
                .set_with(
                    format!("channel:user_device:{user}"),
                    updated.to_string(),
                    options
                )
                .await?,
            "Failed to persist DingTalk route"
        );
    }
    Ok(Some((route.runtime_device_id, online)))
}

impl Commands<'_> {
    pub(super) async fn selection(&self) -> Result<Value> {
        device_selection(self.mysql, self.redis, self.user).await
    }

    pub(super) async fn set_device(
        &self,
        kind: &str,
        id: Option<&str>,
        name: Option<&str>,
    ) -> Result<()> {
        self.save(
            format!("channel:user_device:{}", self.user),
            device(kind, id, name),
            30,
        )
        .await
    }

    pub(super) async fn device_status(&self, selection: &Value) -> Result<String> {
        let id = selection["device_id"].as_str().filter(|id| !id.is_empty());
        let name = selection["device_name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| id.map(short))
            .unwrap_or_else(|| "未选择".into());
        let status = match id {
            Some(_) => match online_route(self.mysql, self.redis, self.user, selection).await? {
                Some((_, state)) if state["status"] == "busy" => " (🔴 在线)",
                Some(_) => " (🟢 在线)",
                None => " (⚫ 离线)",
            },
            None => "",
        };
        Ok(format!("**当前设备**: {name}{status}\n"))
    }

    async fn all_devices(&self) -> Result<Vec<DeviceItem>> {
        let mut state = self.state.devices.as_ref().clone();
        state.mysql = self.mysql.clone();
        state.redis = Some(self.redis.clone());
        list_all_devices(&state, self.user.try_into()?, None)
            .await
            .map_err(|e| anyhow::anyhow!("DingTalk device list: {e:?}"))
    }

    pub(super) async fn devices(&self, arg: &str) -> Result<String> {
        let all = self.all_devices().await?;
        if all.is_empty() {
            return Ok(if arg.is_empty() {
                format!("{DEVICES_HEADER}{DEVICES_EMPTY}")
            } else {
                "❌ 暂无可用设备\n\n💡 在本地运行 Executor 后设备会自动出现".into()
            });
        }
        let online: Vec<_> = all.iter().filter(|d| d.status() != "offline").collect();
        if arg.is_empty() {
            let current = self.selection().await?;
            let mut out = format!("{DEVICES_HEADER}\n");
            if !online.is_empty() {
                out.push_str("**在线设备:**\n");
            }
            for (i, d) in online.iter().enumerate() {
                let flag = if current["device_type"] == "local"
                    && current["device_id"] == d.execution_target_id()
                {
                    " - ⭐ 当前"
                } else if d.status() == "busy" {
                    " - 🔴 忙碌"
                } else {
                    ""
                };
                out.push_str(&format!(
                    "{}. **{}** ({}){flag}\n",
                    i + 1,
                    d.name(),
                    short(d.device_id())
                ));
            }
            if online.len() < all.len() {
                out.push_str("\n**离线设备:**\n");
                for d in all.iter().filter(|d| d.status() == "offline") {
                    out.push_str(&format!("• ~~{}~~ (离线)\n", d.name()));
                }
            }
            out.push_str(if online.is_empty() {
                "\n💡 在本地运行 Executor 后设备会自动上线"
            } else {
                DEVICES_FOOTER
            });
            return Ok(out);
        }
        let selected = if let Some(i) = index(arg) {
            let Some(d) = online.get(i) else {
                return Ok(format!(
                    "❌ 无效的设备序号: {arg}\n\n当前有 {} 个在线设备，请使用 `/devices` 查看列表",
                    online.len()
                ));
            };
            *d
        } else {
            let lower = arg.to_lowercase();
            let Some(d) = all.iter().find(|d| {
                d.name().to_lowercase() == lower || d.device_id().to_lowercase().starts_with(&lower)
            }) else {
                return Ok(format!(
                    "❌ 未找到设备: {arg}\n\n使用 `/devices` 查看可用设备列表"
                ));
            };
            d
        };
        let name = selected.name();
        if selected.status() == "offline" {
            return Ok(format!(
                "❌ 设备 **{name}** 已离线\n\n请选择其他设备或等待设备上线"
            ));
        }
        let model = self.model_selection().await?;
        let display = self.device_model(&model).await?;
        if display.is_none()
            && model.as_object().is_some_and(|o| !o.is_empty())
            && !models::claude(model["provider"].as_str())
        {
            let name = model["display_name"].as_str().unwrap_or_default();
            return Ok(format!(
                "⚠️ 当前模型 **{name}** 不支持设备模式\n\n设备模式仅支持 Claude 模型，请先使用 `/models` 切换到 Claude 模型"
            ));
        }
        let display = display.unwrap_or_else(|| "默认模型".into());
        let current = self.selection().await?;
        let id = selected.execution_target_id();
        if current["device_type"] != "local" || current["device_id"] != id {
            self.forget().await?
        }
        self.set_device("local", Some(id), Some(name)).await?;
        Ok(format!(
            "✅ 已切换到设备 **{name}**\n\n当前模型: **{display}**\n现在的消息将在该设备上执行"
        ))
    }

    pub(super) async fn switch_mode(&self, arg: &str) -> Result<String> {
        let arg = arg.to_lowercase();
        let mode = match arg.as_str() {
            "chat" => "chat",
            "device" => "local",
            "cloud" => "cloud",
            _ => {
                return Ok(format!(
                    "❌ 未知的执行模式: {arg}\n\n可用模式:\n• `/use chat` - 对话模式\n• `/use cloud` - 云端模式\n• `/use device` - 设备模式"
                ));
            }
        };
        let selection = self.selection().await?;
        if selection["device_type"] != mode {
            self.forget().await?
        }
        if mode == "local" {
            return self.switch_device(&selection).await;
        }
        self.set_device(mode, None, None).await?;
        let model = self.model_selection().await?;
        let spec = self.spec().await?;
        let display = models::current_display(&model, &spec);
        let (label, hint) = if mode == "chat" {
            ("对话模式", "直接由 AI 回复")
        } else {
            ("云端执行模式", "在云端容器中执行")
        };
        Ok(format!(
            "✅ 已切换到**{label}**\n\n当前模型: **{display}**\n现在的消息将{hint}"
        ))
    }

    async fn switch_device(&self, selection: &Value) -> Result<String> {
        let model = match self.switch_device_model().await? {
            Ok(m) => m,
            Err(reply) => return Ok(reply),
        };
        if selection["device_type"] == "local"
            && let Some(id) = selection["device_id"].as_str().filter(|s| !s.is_empty())
        {
            let name = selection["device_name"].as_str();
            if online_route(self.mysql, self.redis, self.user, selection)
                .await?
                .is_none()
            {
                return Ok(format!(
                    "❌ 上次选择的设备 **{}** 已离线\n\n请使用 `/devices` 选择其他设备",
                    name.unwrap_or("None")
                ));
            }
            return Ok(format!(
                "✅ 已切换到**设备模式**\n\n当前设备: **{}**\n当前模型: **{model}**",
                name.filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| short(id))
            ));
        }
        let all = self.all_devices().await?;
        let online: Vec<_> = all.iter().filter(|d| d.status() != "offline").collect();
        match online.as_slice() {
            [d] => {
                self.set_device("local", Some(d.execution_target_id()), Some(d.name()))
                    .await?;
                Ok(format!(
                    "✅ 已自动切换到**设备模式**\n\n当前设备: **{}** (唯一在线设备)\n当前模型: **{model}**",
                    d.name()
                ))
            }
            [] => Ok("❌ 暂无在线设备\n\n💡 在本地运行 Executor 后设备会自动出现".into()),
            _ => Ok(format!(
                "❌ 尚未选择设备，当前有 {} 个在线设备\n\n请使用 `/devices <序号>` 选择一个设备",
                online.len()
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offline_or_stale_routes_do_not_reactivate_local_execution() {
        let info = json!({"socket_id":"socket","runtime_instance_id":"instance"});
        assert!(live(&info, &Some("instance".into())));
        assert!(!live(&info, &Some("stale".into())));
        assert!(!live(&json!({"socket_id":" "}), &None));
        assert_eq!(short("机器abcd1234"), "机器abcd12");
    }
}
