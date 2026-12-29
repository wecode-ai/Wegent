// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::HashSet;

use super::*;
use crate::models_unified::{
    aggregation::list_available_model_resources_for_user, models::UnifiedQuery,
};
use crate::task_skills::kinds::KindCacheStore;
use text::{MODELS_EMPTY, MODELS_FOOTER, MODELS_HEADER};
use wegent_execution_preparation::resolution::{self, KindRow};

struct Model {
    name: String,
    label: Option<String>,
    provider: Option<String>,
    kind: &'static str,
}
impl Model {
    fn display(&self) -> &str {
        self.label
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.name)
    }
    fn claude(&self) -> bool {
        claude(self.provider.as_deref())
    }
}
pub(super) fn claude(provider: Option<&str>) -> bool {
    let provider = provider.unwrap_or_default().to_lowercase();
    provider.contains("claude") || provider.contains("anthropic")
}

pub(super) fn current_display<'a>(selected: &'a Value, spec: &'a Value) -> &'a str {
    [
        &selected["display_name"],
        &selected["model_name"],
        &spec["defaultModelName"],
    ]
    .into_iter()
    .find_map(|v| v.as_str().filter(|s| !s.is_empty()))
    .unwrap_or("默认模型")
}
fn device_default(models: &[Model]) -> Option<&Model> {
    let default = crate::config::env_or_dotenv("IM_CHANNEL_DEVICE_DEFAULT_MODEL")?;
    let name = default.trim();
    models
        .iter()
        .find(|m| !name.is_empty() && (m.name == name || m.display() == name) && m.claude())
}
fn list(
    models: &[Model],
    current: Option<&str>,
    allowed: Option<&HashSet<String>>,
    mode: Option<&str>,
) -> String {
    let mut out = MODELS_HEADER.to_owned();
    if let Some(mode) = mode {
        out.push_str(&format!("\n\n⚠️ {mode}仅支持 Claude 模型"));
    }
    if allowed.is_some() {
        out.push_str("\n\n⚠️ 当前智能体限制了可用模型");
    }
    out.push_str("\n\n");
    let mut any = false;
    for (i, model) in models.iter().enumerate() {
        if (mode.is_some() && !model.claude())
            || allowed.is_some_and(|names| !names.contains(&model.name))
        {
            continue;
        }
        any = true;
        let flag = if Some(model.name.as_str()) == current {
            " - ⭐ 当前"
        } else {
            match model.kind {
                "public" => " [公共]",
                "group" => " [群组]",
                _ => "",
            }
        };
        out.push_str(&format!(
            "{}. **{}** ({}){flag}\n",
            i + 1,
            model.display(),
            model
                .provider
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("未知")
        ));
    }
    if !any {
        return format!(
            "{MODELS_HEADER}\n当前智能体限制了可用模型，暂无可选模型\n\n💡 请联系管理员调整该智能体的可用模型"
        );
    }
    out.push_str(MODELS_FOOTER);
    out
}

impl Commands<'_> {
    fn model_key(&self) -> String {
        format!("channel:user_model:{}", self.user)
    }
    pub(super) async fn model_selection(&self) -> Result<Value> {
        cache_value(self.redis, &self.model_key()).await
    }

    async fn catalog(&self) -> Result<Vec<Model>> {
        let query = UnifiedQuery {
            shell_type: None,
            include_config: false,
            scope: "personal".into(),
            group_name: None,
            model_category_type: Some("llm".into()),
            client_origin: None,
        };
        let resources = list_available_model_resources_for_user(
            self.mysql,
            Some(self.redis),
            &self.state.requests.entity_resolvers,
            self.user.try_into()?,
            self.message.user_name(),
            &query,
        )
        .await?;
        Ok(resources
            .into_iter()
            .map(|(m, _)| Model {
                name: m.name,
                label: m.display_name,
                provider: m.provider,
                kind: m.model_type,
            })
            .collect())
    }

    async fn allowed(&self, team: &KindRow) -> Result<Option<HashSet<String>>> {
        let resolvers = self.state.requests.entity_resolvers.for_execution();
        let directory = self
            .state
            .requests
            .entity_resolvers
            .execution_directory(self.state.requests.erp.as_ref());
        let kinds = KindCacheStore::new(self.mysql, Some(self.redis), directory, &resolvers);
        let owner = if team.user_id == 0 {
            self.user
        } else {
            team.user_id
        };
        let mut allowed: Option<HashSet<String>> = None;
        for bot in resolution::bot_refs(&team.json.0) {
            let Some(row) = kinds
                .get_by_name_and_namespace_row(owner, "Bot", &bot.namespace, &bot.name)
                .await?
            else {
                continue;
            };
            let data = resolution::kinds_row(row);
            if let Some(names) = resolution::resolve_allowed_model_names(
                self.mysql,
                &resolvers,
                Some(self.redis),
                self.user,
                &data.json.0["spec"],
            )
            .await?
            {
                if let Some(existing) = &mut allowed {
                    existing.retain(|name| names.contains(name))
                } else {
                    allowed = Some(names)
                }
            }
        }
        Ok(allowed)
    }

    pub(super) async fn models(&self, arg: &str) -> Result<String> {
        let device = self.selection().await?;
        let mode = match device["device_type"].as_str() {
            Some("local") => Some("设备模式"),
            Some("cloud") => Some("云端执行模式"),
            _ => None,
        };
        let models = self.catalog().await?;
        if models.is_empty() {
            return Ok(format!("{MODELS_HEADER}{MODELS_EMPTY}"));
        }
        let spec = self.spec().await?;
        let team = if mode.is_some() {
            self.task_team(&spec).await?
        } else {
            self.selected_team(&spec).await?.0
        };
        let allowed = match team {
            Some(t) => self.allowed(&t).await?,
            None => None,
        };
        if let Some(mode) = mode
            && !models.iter().any(Model::claude)
        {
            return Ok(format!(
                "{MODELS_HEADER}\n暂无可用的 Claude 模型\n\n💡 {mode}仅支持 Claude 模型，请联系管理员配置"
            ));
        }
        if arg.is_empty() {
            return Ok(list(
                &models,
                self.model_selection().await?["model_name"].as_str(),
                allowed.as_ref(),
                mode,
            ));
        }
        let model = if let Some(i) = index(arg) {
            let Some(model) = models.get(i) else {
                return Ok(format!(
                    "❌ 无效的模型序号: {arg}\n\n当前有 {} 个模型，请使用 `/models` 查看列表",
                    models.len()
                ));
            };
            model
        } else {
            let name = arg.to_lowercase();
            let Some(model) = models
                .iter()
                .find(|m| m.name.to_lowercase() == name || m.display().to_lowercase() == name)
            else {
                return Ok(format!(
                    "❌ 未找到模型: {arg}\n\n使用 `/models` 查看可用模型列表"
                ));
            };
            model
        };
        let display = model.display();
        if let Some(mode) = mode
            && !model.claude()
        {
            return Ok(format!(
                "❌ 模型 **{display}** 不支持{mode}\n\n{mode}仅支持 Claude 模型，请选择其他模型"
            ));
        }
        if allowed.is_some_and(|names| !names.contains(&model.name)) {
            return Ok(format!(
                "❌ 模型 **{display}** 不在当前智能体的可用模型范围内\n\n请使用 `/models` 查看该智能体允许的模型"
            ));
        }
        self.save(self.model_key(),json!({"model_name":model.name,"model_type":model.kind,"display_name":model.label,"provider":model.provider}),30).await?;
        Ok(format!(
            "✅ 已切换到模型 **{display}**\n\n现在的对话将使用该模型"
        ))
    }

    async fn compatible(&self, all: &[Model], name: &str) -> Option<bool> {
        if let Some(model) = all.iter().find(|m| m.name == name || m.display() == name) {
            return Some(model.claude());
        }
        let resolvers = self.state.requests.entity_resolvers.for_execution();
        let model = resolution::resolve_execution_model(
            self.mysql,
            &resolvers,
            Some(self.redis),
            self.user,
            name,
        )
        .await
        .ok()
        .flatten()?;
        let env = model.json.0["spec"]["modelConfig"]["env"]
            .as_object()
            .filter(|env| !env.is_empty())?;
        Some(claude(env.get("model").and_then(Value::as_str)))
    }

    async fn device_override<'a>(
        &self,
        all: &'a [Model],
        selection: &'a Value,
    ) -> (Option<&'a str>, Option<&'a str>, Option<bool>) {
        let selected = selection["model_name"].as_str().filter(|s| !s.is_empty());
        let kind = selected.map(|_| selection["model_type"].as_str().unwrap_or("public"));
        let compatible = if let Some(name) = selected {
            match all.iter().find(|m| m.name == name) {
                Some(model) => Some(model.claude()),
                None => self.compatible(all, name).await,
            }
        } else {
            None
        };
        if compatible != Some(true)
            && let Some(default) = device_default(all)
        {
            return (Some(&default.name), Some(default.kind), Some(true));
        }
        (selected, kind, compatible)
    }

    pub(super) async fn task_model(
        &self,
        device: bool,
        default_name: Option<&str>,
    ) -> Result<(Option<String>, Option<String>, Option<bool>)> {
        let selection = self.model_selection().await?;
        if device {
            let all = self.catalog().await?;
            let (name, kind, compatible) = self.device_override(&all, &selection).await;
            return Ok((name.map(str::to_owned), kind.map(str::to_owned), compatible));
        }
        let selected = selection["model_name"].as_str();
        let kind = selected.map(|_| {
            selection["model_type"]
                .as_str()
                .unwrap_or("public")
                .to_owned()
        });
        let Some(name) = selected.or(default_name).filter(|name| !name.is_empty()) else {
            return Ok((None, None, None));
        };
        Ok((
            Some(name.to_owned()),
            kind,
            self.compatible(&self.catalog().await?, name).await,
        ))
    }

    // /devices and /status resolve the actual provider, including persisted hidden models.
    pub(super) async fn device_model(&self, selection: &Value) -> Result<Option<String>> {
        let all = self.catalog().await?;
        let (name, _, _) = self.device_override(&all, selection).await;
        Ok(name.map(|name| {
            all.iter()
                .find(|m| m.name == name)
                .map(Model::display)
                .unwrap_or(name)
                .to_owned()
        }))
    }

    // /use device requires Claude even if no explicit model was previously chosen.
    pub(super) async fn switch_device_model(&self) -> Result<std::result::Result<String, String>> {
        let selection = self.model_selection().await?;
        let spec = self.spec().await?;
        let display = current_display(&selection, &spec);
        if claude(selection["provider"].as_str()) {
            return Ok(Ok(display.to_owned()));
        }
        let models = self.catalog().await?;
        if let Some(m) = device_default(&models) {
            return Ok(Ok(m.display().to_owned()));
        }
        let mut out =
            format!("⚠️ 当前模型 **{display}** 不支持设备模式\n\n设备模式仅支持 Claude 模型");
        if !models.iter().any(Model::claude) {
            out.push_str("，但暂无可用的 Claude 模型\n💡 请联系管理员配置 Claude 模型")
        } else {
            out.push_str("，请使用 `/models <序号>` 切换:\n\n");
            for (i, m) in models.iter().enumerate().filter(|(_, m)| m.claude()) {
                out.push_str(&format!(
                    "**{}.** {} ({})\n",
                    i + 1,
                    m.display(),
                    m.provider.as_deref().unwrap_or_default()
                ));
            }
        }
        Ok(Err(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restricted_catalog_preserves_full_indices() {
        let models = ["openai", "Claude", "Anthropic"].map(|p| Model {
            name: p.into(),
            kind: "public",
            label: None,
            provider: Some(p.into()),
        });
        let allowed = HashSet::from(["Anthropic".to_owned(), "openai".to_owned()]);
        let result = list(&models, Some("Anthropic"), Some(&allowed), Some("设备模式"));
        assert!(result.contains("3. **Anthropic** (Anthropic) - ⭐ 当前"));
        assert!(!result.contains("**Claude**"));
        assert!(!result.contains("**openai**"));
    }
}
