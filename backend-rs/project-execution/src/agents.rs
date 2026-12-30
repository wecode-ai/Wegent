// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project Agent bindings compile the current Team, Bot, Ghost and Model.

use anyhow::{Context, Result, bail};
use brz_mysql::{Mysql, MysqlService};
use brz_redis::RedisService;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use wegent_access::permissions::{EntityResolvers, ResourceLookup};
use wegent_backend_persistence::transaction_view::TransactionView;
use wegent_capabilities::task_skills::kinds::KindCacheStore;
use wegent_directory::erp_provider::ErpProvider;
use wegent_execution_preparation::{ghost, model_config, resolution, shell};
use wegent_project_coordination::{
    project_authority as authority, project_profile::GroupMember, project_store::Node,
};

pub fn native_runtime(shell: &Value) -> Option<&'static str> {
    match shell.as_str()? {
        "Codex" => Some("codex"),
        "ClaudeCode" => Some("claude_code"),
        "ACP" => Some("acp"),
        _ => None,
    }
}

pub fn additional_skills(merged: &ghost::MergedGhostCapabilities) -> Vec<Value> {
    merged
        .skills
        .iter()
        .map(|name| {
            let namespace = merged
                .skill_refs
                .get(name)
                .and_then(|v| v["namespace"].as_str())
                .or_else(|| merged.skill_namespaces.get(name).and_then(Value::as_str))
                .unwrap_or("default");
            json!({"name":name,"namespace":namespace})
        })
        .collect()
}

fn config_metadata(raw: &Value) -> Value {
    let mut config = json!({});
    for key in [
        "runtime",
        "wegent_team_id",
        "permission_migration_reason",
        "execution_policy",
        "model_policy",
        "default_runtime_profile_id",
        "model",
        "model_type",
    ] {
        config[key] = raw[key].clone();
    }
    for (key, default) in [
        ("execution_environment", json!("local")),
        ("execution_mode", json!("auto")),
        ("plugins", json!([])),
        ("additional_skills", json!([])),
        ("mcp_servers", json!({})),
        ("model_options", json!({})),
        ("system_prompt", json!("")),
        ("routing_configuration_required", json!(false)),
    ] {
        config[key] = raw.get(key).cloned().unwrap_or(default);
    }
    config["visibility"] = json!(
        raw["visibility"]
            .as_str()
            .filter(|value| matches!(*value, "public" | "creator_admin" | "private"))
            .unwrap_or("public")
    );
    config["workspace_policy"] = json!(
        raw["workspace_policy"]
            .as_str()
            .filter(|value| matches!(*value, "project" | "git_worktree"))
            .unwrap_or("project")
    );
    config["max_concurrent_executions"] = json!(
        raw["max_concurrent_executions"]
            .as_i64()
            .filter(|value| (1..=20).contains(value))
            .unwrap_or(1)
    );
    config["capability_mode"] = raw["capability_mode"].clone();
    config
}

#[derive(Clone, Copy)]
enum Readiness<'a> {
    Execution,
    QueueScan(Option<&'a RedisService>),
}

impl Readiness<'_> {
    async fn member_kind(
        self,
        mysql: &impl Mysql,
        owner: i64,
        kind: &str,
        namespace: &str,
        name: &str,
    ) -> Result<Option<wegent_capabilities::kind_store::KindRecord>> {
        use wegent_capabilities::kind_store::KindStore;
        match self {
            Self::QueueScan(redis) => {
                // Only deployments registering the cache extension supply this client.
                // A database failure must abort the sweep, not revoke the assignment.
                let reader = KindStore { mysql, redis };
                reader
                    .get_by_name_and_namespace_text(owner, kind, namespace, name)
                    .await
                    .map_err(|error| {
                        brz_mysql::MysqlError::InvalidQuery {
                            reason: format!("kind read failed: {}", error.detail()),
                        }
                        .into()
                    })
            }
            Self::Execution => KindStore::<_, brz_redis::RedisService>::sql(mysql)
                .get_by_name_and_namespace_mysql(owner, kind, namespace, name)
                .await
                .context("kind read failed"),
        }
    }
}

/// `validate_team_execution_readiness` (`execution/team_readiness.py`): every
/// Team member's Bot, Ghost, Shell and (when the Bot declares no execution
/// policy) Model must resolve for an authorized Team. Authorization itself is
/// the caller's job, so this never re-queries the Team.
pub fn readiness<'a>(
    resources: ResourceLookup<'a>,
    team: &'a resolution::KindRow,
    execution_user: i64,
    override_model: Option<&'a str>,
) -> BoxFuture<'a, Result<()>> {
    Box::pin(execution_readiness(
        resources.mysql,
        resources.redis,
        resources.entity_resolvers,
        team,
        execution_user,
        override_model,
    ))
}

pub(super) async fn execution_readiness(
    mysql: &impl Mysql,
    redis: Option<&RedisService>,
    resolvers: &EntityResolvers,
    team: &resolution::KindRow,
    execution_user: i64,
    override_model: Option<&str>,
) -> Result<()> {
    check_readiness(
        mysql,
        redis,
        &resolvers.for_execution(),
        team,
        execution_user,
        override_model,
        Readiness::Execution,
    )
    .await
}

/// Keep pipeline validation on the transaction that resolved the Team.
pub fn readiness_on<'a>(
    mysql: &'a TransactionView<'_>,
    redis: Option<&'a RedisService>,
    resolvers: &'a EntityResolvers,
    team: &'a resolution::KindRow,
    execution_user: i64,
    override_model: Option<&'a str>,
) -> BoxFuture<'a, Result<()>> {
    Box::pin(execution_readiness(
        mysql,
        redis,
        resolvers,
        team,
        execution_user,
        override_model,
    ))
}

pub async fn scan_readiness(
    resources: ResourceLookup<'_>,
    kind_cache: Option<&RedisService>,
    team: &resolution::KindRow,
    execution_user: i64,
) -> Result<()> {
    check_readiness(
        resources.mysql,
        resources.redis,
        &resources.entity_resolvers.for_execution(),
        team,
        execution_user,
        None,
        Readiness::QueueScan(kind_cache),
    )
    .await
}

async fn check_readiness(
    mysql: &impl Mysql,
    redis: Option<&RedisService>,
    resolvers: &EntityResolvers,
    team: &resolution::KindRow,
    execution_user: i64,
    override_model: Option<&str>,
    policy: Readiness<'_>,
) -> Result<()> {
    let members = team.json.0["spec"]["members"]
        .as_array()
        .context("Team has no members")?;
    if members.is_empty() {
        bail!("Team has no members")
    }
    // `_validate_team_member` reads the Bot and its single Ghost reference
    // through `kindReader.get_by_name_and_namespace` (cached version/value
    // reads), never the whole Ghost chain, then resolves the Shell and, when
    // the Bot declares no execution policy, its Model.
    let mut checked = std::collections::BTreeSet::new();
    for member in members {
        let reference = &member["botRef"];
        let namespace = reference["namespace"].as_str().unwrap_or("default");
        let name = reference["name"].as_str().unwrap_or("");
        if !checked.insert((namespace, name)) {
            continue;
        }
        let bot = policy
            .member_kind(mysql, team.user_id, "Bot", namespace, name)
            .await?
            .with_context(|| format!("Team member Bot '{namespace}/{name}' is unavailable"))?;
        let spec = &bot.json.0["spec"];
        let ghost_namespace = spec["ghostRef"]["namespace"].as_str().unwrap_or("default");
        let ghost_name = spec["ghostRef"]["name"].as_str().unwrap_or("");
        policy
            .member_kind(mysql, team.user_id, "Ghost", ghost_namespace, ghost_name)
            .await?
            .with_context(|| {
                format!(
                    "Bot '{namespace}/{name}' Ghost '{ghost_namespace}/{ghost_name}' is unavailable"
                )
            })?;
        let shell_name = spec["shellRef"]["name"].as_str().unwrap_or("");
        let shell_namespace = spec["shellRef"]["namespace"].as_str().unwrap_or("default");
        if matches!(policy, Readiness::QueueScan(_)) && shell_namespace == "default" {
            wegent_capabilities::shell_lookup::resolve_default_shell(
                mysql,
                team.user_id,
                shell_name,
            )
            .await?
        } else {
            shell::resolve_shell(
                mysql,
                resolvers,
                redis,
                team.user_id,
                shell_name,
                shell_namespace,
            )
            .await?
        }
        .context("Wegent Team member Shell is unavailable")?;
        if !spec["execution_policy"].is_object() && override_model.is_none() {
            let name = resolution::resolve_model_name(spec, false, None).unwrap_or_default();
            let model = match policy {
                Readiness::QueueScan(_) => {
                    resolution::resolve_scan_model(mysql, resolvers, redis, execution_user, &name)
                        .await
                }
                Readiness::Execution => {
                    resolution::resolve_execution_model(
                        mysql,
                        resolvers,
                        redis,
                        execution_user,
                        &name,
                    )
                    .await
                }
            }
            .map_err(|error| match error {
                resolution::ModelResolutionError::Mysql(error) => anyhow::Error::from(error),
                resolution::ModelResolutionError::Invalid(message) => anyhow::Error::msg(message),
            })?
            .context("Wegent Team member Model is unavailable")?;
            model_config::extract_model_config(&model.json.0["spec"])
                .context("Wegent Team member Model configuration is unavailable")?;
        }
    }
    Ok(())
}

/// Resolve the Agent-private definition under the project Agent grant.
async fn private_team_config(
    mysql: &MysqlService,
    agent: &Node,
    team_id: i64,
    mut config: Value,
) -> Result<Value> {
    let namespace = format!("projects/{}", agent.cloud_project_id);
    let name = format!("agent-{}", agent.id);
    let reference = json!({"name":name, "namespace":namespace});
    let rows: Vec<resolution::KindRow> = mysql.fetch_all(
        format!("SELECT {} FROM kinds WHERE user_id=? AND namespace=? AND name=? AND is_active=1 AND kind IN ('Team','Bot','Ghost','Shell')",wegent_resource_store::kind_rows::KIND_COLUMNS),
        (agent.created_by_user_id, namespace, name)
    ).await?;
    let mut specs = std::collections::BTreeMap::new();
    if rows.len() != 4 {
        bail!("Project Agent Team definition unavailable");
    }
    for row in &rows {
        if row.json.0["metadata"]["migrationSource"] != agent.id
            || (row.kind == "Team" && row.id != team_id)
        {
            bail!("Project Agent Team identity changed");
        }
        specs.insert(row.kind.as_str(), &row.json.0["spec"]);
    }
    let (Some(team), Some(bot), Some(ghost), Some(shell)) = (
        specs.get("Team"),
        specs.get("Bot"),
        specs.get("Ghost"),
        specs.get("Shell"),
    ) else {
        bail!("Project Agent Team definition unavailable");
    };
    if team["members"] != json!([{"botRef":reference}])
        || bot["ghostRef"] != reference
        || bot["shellRef"] != reference
    {
        bail!("Project Agent Team dependency mismatch");
    }
    config["teamRef"] = json!(team_id);
    config["runtime"] =
        json!(native_runtime(&shell["shellType"]).context("Project Agent Team Shell unavailable")?);
    config["system_prompt"] = ghost["systemPrompt"].clone();
    config["mcp_servers"] = ghost["mcpServers"].clone();
    config["plugins"] = ghost["plugins"].clone();
    Ok(config)
}

fn native_team_binding(metadata: &Value) -> Result<Option<i64>> {
    metadata
        .get("teamRef")
        .map(|reference| {
            reference
                .as_i64()
                .filter(|id| *id > 0)
                .context("Project Agent has an invalid Team binding")
        })
        .transpose()
}

pub async fn compile(
    resources: ResourceLookup<'_>,
    erp: &dyn ErpProvider,
    agent: &Node,
    execution_user: i64,
) -> Result<Value> {
    compile_agent(resources, erp, agent, execution_user, None).await
}

pub async fn compile_member(
    resources: ResourceLookup<'_>,
    erp: &dyn ErpProvider,
    member: &GroupMember<'_>,
) -> Result<Value> {
    compile_agent(
        resources,
        erp,
        member.agent(),
        member.assigner(),
        member.team(),
    )
    .await
}

async fn compile_agent(
    resources: ResourceLookup<'_>,
    erp: &dyn ErpProvider,
    agent: &Node,
    execution_user: i64,
    authorized: Option<&resolution::KindRow>,
) -> Result<Value> {
    let ResourceLookup {
        mysql,
        redis,
        entity_resolvers,
    } = resources;
    let mut config = config_metadata(&agent.metadata.0);
    let runtime = config["runtime"].as_str().unwrap_or("").to_owned();
    if !matches!(runtime.as_str(), "codex" | "claude_code" | "acp" | "wegent") {
        bail!("Project chat agent '{}' has no valid runtime", agent.id)
    }
    if authority::truthy(&config["routing_configuration_required"]) {
        bail!(
            "RUNNER_CONFIGURATION_REQUIRED: Review the migrated agent's environment and model policies"
        )
    }
    if !matches!(
        config["capability_mode"].as_str(),
        Some("follow_device" | "manual")
    ) {
        config["capability_mode"] =
            json!(if ["model", "plugins", "additional_skills", "mcp_servers"]
                .iter()
                .any(|key| authority::truthy(&config[*key]))
            {
                "manual"
            } else {
                "follow_device"
            });
    }
    config["execution_device_id"] = json!(agent.device_id);
    if runtime != "wegent" {
        let Some(team_id) = native_team_binding(&agent.metadata.0)? else {
            return Ok(config);
        };
        return private_team_config(mysql, agent, team_id, config).await;
    }
    let team_id = authority::integer(&config["wegent_team_id"])
        .context("Project Agent has an invalid Team binding")?;
    let loaded;
    let team = if let Some(team) = authorized {
        team
    } else {
        loaded = authority::team_for_agent(mysql, agent, team_id).await?;
        &loaded
    };
    let resolvers = entity_resolvers.for_execution();
    check_readiness(
        mysql,
        redis,
        &resolvers,
        team,
        execution_user,
        None,
        Readiness::Execution,
    )
    .await?;
    let members = team.json.0["spec"]["members"]
        .as_array()
        .context("Team has no members")?;
    if members.is_empty() {
        bail!("Team has no members")
    }
    if team.json.0["spec"]["collaborationModel"] != "solo" || members.len() != 1 {
        return Ok(config);
    }
    let member = &members[0];
    let reference = &member["botRef"];
    let bot = resolution::resolve_bot(
        mysql,
        team.user_id,
        reference["namespace"].as_str().unwrap_or("default"),
        reference["name"].as_str().unwrap_or(""),
    )
    .await?
    .context("Team Bot is unavailable")?;
    let spec = &bot.json.0["spec"];
    let shell = shell::resolve_shell(
        mysql,
        &resolvers,
        redis,
        team.user_id,
        spec["shellRef"]["name"].as_str().unwrap_or(""),
        spec["shellRef"]["namespace"].as_str().unwrap_or("default"),
    )
    .await?
    .context("Team Shell is unavailable")?;
    let Some(native) = native_runtime(&shell.json.0["spec"]["shellType"]) else {
        return Ok(config);
    };
    let directory = entity_resolvers.execution_directory(erp);
    let cache = KindCacheStore::new(mysql, redis, directory, &resolvers);
    let chain = ghost::load_ghost_chain(
        &cache,
        team.user_id,
        spec["ghostRef"]["namespace"].as_str().unwrap_or("default"),
        spec["ghostRef"]["name"].as_str().unwrap_or(""),
    )
    .await?;
    let own = chain.last().context("Team Ghost is unavailable")?;
    let merged = ghost::merge_ghost_capabilities(if spec["capability_mode"] == "follow_device" {
        &[]
    } else {
        &chain
    });
    if authority::truthy(&spec["routing_configuration_required"]) {
        bail!(
            "RUNNER_CONFIGURATION_REQUIRED: Review the migrated agent's environment and model policies"
        )
    }
    wegent_project_coordination::cloud_projects::inherit_runner_policies(&mut config, spec);
    let policy_model = &config["model_policy"]["model"];
    let cloud = &policy_model["cloud_model"];
    let has_policy = config["execution_policy"].is_object();
    let has_cloud = policy_model["source"] == "cloud" && cloud.is_object();
    let mut model_options = json!({});
    let (model_name, model_type) = if has_policy {
        if has_cloud {
            model_options = json!({"weworkCloudModelNamespace":cloud["namespace"].as_str().unwrap_or("default"),"weworkCloudModelResourceUserId":authority::integer(&cloud["resource_user_id"]).unwrap_or(0).to_string()});
            (
                cloud["name"].as_str().unwrap_or("").into(),
                cloud["type"].as_str().unwrap_or("user").into(),
            )
        } else {
            (
                policy_model["model_id"].as_str().unwrap_or("").into(),
                "runtime".into(),
            )
        }
    } else {
        let name = resolution::resolve_model_name(spec, false, None).unwrap_or_default();
        let model = if spec["modelRef"].is_object() {
            resolution::model_by_name_namespace(
                mysql,
                execution_user,
                spec["modelRef"]["name"].as_str().unwrap_or(""),
                spec["modelRef"]["namespace"].as_str().unwrap_or("default"),
            )
            .await?
        } else {
            None
        };
        let kind = if let Some(model) = model {
            model_options = json!({"weworkCloudModelNamespace":model.namespace,"weworkCloudModelResourceUserId":model.user_id.to_string()});
            if model.user_id == 0 {
                "public"
            } else if model.namespace == "default" {
                "user"
            } else {
                "group"
            }
        } else {
            "runtime"
        };
        (name, kind.to_owned())
    };
    let additional = additional_skills(&merged);
    let prompt = [
        own.spec["systemPrompt"].as_str().unwrap_or("").trim(),
        member["prompt"].as_str().unwrap_or(""),
    ]
    .into_iter()
    .filter(|v| !v.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");
    config["runtime"] = json!(native);
    config["model"] = json!(model_name);
    config["model_type"] = json!(model_type);
    config["model_options"] = model_options;
    config["system_prompt"] = json!(if prompt.is_empty() {
        prompt
    } else {
        format!("<base_prompt>\n{prompt}\n</base_prompt>")
    });
    config["additional_skills"] = json!(additional);
    config["mcp_servers"] = json!(merged.mcp_servers);
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_agent_uses_stored_config_only_when_the_team_binding_is_absent() {
        let metadata = json!({"runtime":"codex","system_prompt":"original","plugins":["tools"],"execution_policy":{"mode":"project_pool"}});
        assert_eq!(native_team_binding(&metadata).unwrap(), None);
        let config = config_metadata(&metadata);
        for (key, value) in metadata.as_object().unwrap() {
            assert_eq!(&config[key], value);
        }
        assert_eq!(
            native_team_binding(&json!({"teamRef":17})).unwrap(),
            Some(17)
        );
        for invalid in [Value::Null, json!(false), json!("17"), json!(0)] {
            assert!(native_team_binding(&json!({"teamRef":invalid})).is_err());
        }
    }

    #[test]
    fn team_shell_resolves_acp_as_a_native_runtime() {
        assert_eq!(native_runtime(&json!("ACP")), Some("acp"));
        assert_eq!(native_runtime(&json!("ClaudeCode")), Some("claude_code"));
        assert_eq!(native_runtime(&json!("Chat")), None);
    }
}
