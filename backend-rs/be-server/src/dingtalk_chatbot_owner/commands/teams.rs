// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::task_skills::kinds::KindCacheStore;
use text::{AGENTS_EMPTY, AGENTS_FOOTER, AGENTS_HEADER};
use wegent_access::group_membership::ErpContext;
use wegent_execution_preparation::resolution::{self, KindRow};
use wegent_teams::{AccessibleTeamsQuery, accessible_teams, resolve_namespace_context};

pub(super) fn display_name(team: &KindRow) -> &str {
    team.json.0["spec"]["displayName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&team.name)
}

fn fallback<'a>(value: &'a str, default: &'a str) -> &'a str {
    if value.is_empty() { default } else { value }
}

impl Commands<'_> {
    fn team_key(&self) -> String {
        format!(
            "channel:user_team_selection:{}:{}",
            self.user,
            self.message.message().channel_id()
        )
    }

    async fn selection_id(&self) -> Result<Option<i64>> {
        let mut data = cache_value(self.redis, &self.team_key()).await?;
        if let Some(raw) = data.as_str() {
            data = serde_json::from_str(raw).unwrap_or(Value::Null);
        }
        Ok(data["team_id"].as_i64())
    }

    async fn default_team(&self, spec: &Value) -> Result<Option<KindRow>> {
        let Some(id) = spec["defaultTeamId"].as_i64().filter(|id| *id > 0) else {
            return Ok(None);
        };
        Ok(resolution::team_by_id(self.mysql, id).await?)
    }

    pub(super) async fn selected_team(&self, spec: &Value) -> Result<(Option<KindRow>, bool)> {
        if let Some(id) = self.selection_id().await? {
            if let Some(team) = resolution::team_by_id(self.mysql, id).await? {
                return Ok((Some(team), true));
            }
            self.redis.del(self.team_key()).await?;
        }
        Ok((self.default_team(spec).await?, false))
    }

    pub(super) async fn task_team(&self, spec: &Value) -> Result<Option<KindRow>> {
        if let Some((_, name, namespace)) = crate::config::DefaultTeamsConfig::from_env()
            .parsed()
            .into_iter()
            .find(|(mode, _, _)| *mode == "task")
        {
            let resolvers = self.state.requests.entity_resolvers.for_execution();
            let directory = self
                .state
                .requests
                .entity_resolvers
                .execution_directory(self.state.requests.erp.as_ref());
            let kinds = KindCacheStore::new(self.mysql, Some(self.redis), directory, &resolvers);
            if let Some(team) =
                resolution::resolve_team(&kinds, self.user, &namespace, &name).await?
            {
                return Ok(Some(team));
            }
        }
        self.default_team(spec).await
    }

    pub(super) async fn teams(&self, arg: &str) -> Result<String> {
        let erp = ErpContext {
            erp: self.state.requests.erp.as_ref(),
            redis: Some(self.redis),
        };
        let context = resolve_namespace_context(
            self.mysql,
            &erp,
            &self.state.requests.entity_resolvers,
            self.user,
            "all",
            None,
        )
        .await
        .map_err(|e| anyhow::anyhow!("DingTalk team permissions: {e:?}"))?;
        let teams = accessible_teams(
            self.mysql,
            AccessibleTeamsQuery {
                user_id: self.user,
                scope: "all",
                group_namespaces: &context.group_namespaces,
                authorized_namespace_ids: &context.authorized_namespace_ids,
                restricted_namespaces: &context.restricted_namespaces,
                filters: &[],
                shared_only: false,
                skip: 0,
                limit: 100,
            },
        )
        .await?
        .unwrap_or_default();
        if teams.is_empty() {
            return Ok(format!(
                "{AGENTS_HEADER}{AGENTS_EMPTY}\n\n💡 您也可以尝试使用 `/agents default` 使用系统默认智能体"
            ));
        }
        let arg = arg.to_lowercase();
        if arg == "default" {
            self.redis.del(self.team_key()).await?;
            self.forget().await?;
            return Ok(match self.default_team(&self.spec().await?).await?{
 Some(team)=>format!("✅ 已恢复使用系统默认智能体: **{}**\n\n💡 现在开始使用系统配置的智能体进行对话",display_name(&team)),
 None=>"✅ 已清除智能体选择\n\n⚠️ 注意: 系统未配置默认智能体，请先使用 `/agents <序号>` 选择智能体".into()
 });
        }
        if arg.is_empty() {
            let mut out = format!("{AGENTS_HEADER}\n");
            let current = self.selection_id().await?;
            let default = self.spec().await?["defaultTeamId"].as_i64();
            for (i, t) in teams.iter().enumerate() {
                let mut flags = Vec::new();
                if Some(t.team_id) == current {
                    flags.push("⭐ 当前")
                }
                if Some(t.team_id) == default {
                    flags.push("系统默认")
                }
                let status = if flags.is_empty() {
                    String::new()
                } else {
                    format!(" - {}", flags.join(", "))
                };
                out.push_str(&format!(
                    "{}. **{}** ({}){status}\n",
                    i + 1,
                    fallback(&t.team_name, "Unnamed"),
                    fallback(&t.team_namespace, "default")
                ));
            }
            out.push_str(AGENTS_FOOTER);
            return Ok(out);
        }
        let team = if let Some(i) = index(&arg) {
            let Some(t) = teams.get(i) else {
                return Ok(format!(
                    "❌ 无效的智能体序号: {arg}\n\n当前有 {} 个智能体，请使用 `/agents` 查看列表",
                    teams.len()
                ));
            };
            t
        } else {
            let Some(t) = teams.iter().find(|t| t.team_name.to_lowercase() == arg) else {
                return Ok(format!(
                    "❌ 未找到智能体: `{arg}`\n\n使用 `/agents` 查看可用智能体列表"
                ));
            };
            t
        };
        let (name, namespace) = (
            fallback(&team.team_name, "Unnamed"),
            fallback(&team.team_namespace, "default"),
        );
        let data = json!({"team_id":team.team_id,"team_name":name,"display_name":name,"team_namespace":namespace});
        // Python's selection manager passes json.dumps(...) into the JSON cache.
        self.save(self.team_key(), Value::String(data.to_string()), 7)
            .await?;
        self.forget().await?;
        Ok(format!(
            "✅ 已切换到智能体: **{name}**\n\n命名空间: `{namespace}`\n💡 现在开始使用新智能体进行对话"
        ))
    }
}
