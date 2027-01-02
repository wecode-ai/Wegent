// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Non-secret runner selection snapshots. Runtime claims retain ownership of
//! final runner affinity, local capacity and credential materialization.

use super::{
    authority,
    store::{self, COLUMNS, LIVE, Node},
};
use crate::device_identity::DeviceKindRow;
use crate::permissions::ResourceLookup;
use anyhow::{Context, Result, bail};
use brz_mysql::FromMysqlRow;
use brz_mysql::MysqlExecutor;
use brz_mysql::MysqlService;
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(crate) struct DeferredChoice {
    pub runtime: String,
    pub devices: Vec<wegent_workspaces::RunnerDevice>,
    pub execution_policy: Value,
    pub model_policy: Value,
    pub recovery_from: Option<String>,
}

impl DeferredChoice {
    pub(crate) fn detail(&self) -> (&'static str, &'static str) {
        if self.recovery_from.is_some() {
            (
                "ISSUE_RUNNER_CONFLICT",
                "The Issue's runner does not satisfy this policy or is no longer authorized",
            )
        } else if self.devices.is_empty() {
            (
                "RUNNER_SELECTION_REQUIRED",
                "Choose an execution environment",
            )
        } else {
            ("RUNNER_MODEL_REQUIRED", "Select a model for this execution")
        }
    }
}

// Catalog documents stay in memory until the sanitized picker is built.
impl std::fmt::Debug for DeferredChoice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self, f)
    }
}

impl std::fmt::Display for DeferredChoice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (code, message) = self.detail();
        write!(f, "{code}: {message}")
    }
}

#[derive(FromMysqlRow)]
struct Grant {
    resource_id: i64,
    status: String,
    role: String,
}

const KIND_DEVICE_COLUMNS: &str = "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.name AS kinds_name, kinds.json AS kinds_json";

/// Render Source `_device_candidates`: the authority membership list and the
/// personal fixed-device branch are inlined so the statement travels as the
/// Source's text `COM_QUERY`, preserving SQLAlchemy's predicate nesting.
fn device_candidates_sql(
    allowed: &BTreeSet<i64>,
    policy: &Value,
    user_id: i64,
    allow_personal: bool,
) -> String {
    let fixed = authority::integer(&policy["environment_id"]).unwrap_or_default();
    let authority = if allowed.is_empty() {
        // SQLAlchemy renders an empty `in_(set())` as this pair.
        "kinds.id IN (NULL) AND (1 != 1)".to_owned()
    } else {
        format!(
            "kinds.id IN ({})",
            allowed
                .iter()
                .map(i64::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let authority = if allow_personal && policy["mode"] == "fixed" {
        format!("({authority} OR kinds.id = {fixed} AND kinds.user_id = {user_id})")
    } else {
        authority
    };
    let mut sql = format!(
        "SELECT {KIND_DEVICE_COLUMNS} \nFROM kinds \nWHERE {authority} \
         AND kinds.kind = 'Device' AND kinds.namespace = 'default' \
         AND kinds.is_active IS true"
    );
    if policy["mode"] == "fixed" {
        sql.push_str(&format!(" AND kinds.id = {fixed}"));
    }
    sql
}

pub(crate) async fn allowed_devices(
    mut mysql: &MysqlService,
    project_id: &str,
    agent_id: &str,
) -> Result<BTreeSet<i64>> {
    allowed_devices_on(&mut mysql, project_id, agent_id).await
}

pub(crate) async fn allowed_for_route_on(
    query: &mut impl MysqlExecutor,
    project: &str,
    agent: &str,
    route: &Value,
) -> Result<BTreeSet<i64>> {
    let offers = crate::loop_item_executions::agent_offer::checked_on(query, project, agent, route)
        .await?
        .context("Project resource offer revoked")?;
    if let Some(device) = offers.device {
        return Ok(BTreeSet::from([device.resource]));
    }
    allowed_devices_on(query, project, agent).await
}

pub(crate) async fn allowed_devices_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    agent_id: &str,
) -> Result<BTreeSet<i64>> {
    let workspace = authority::parent_on(query, project_id).await?;
    let workspace_grants:Vec<Grant>=query.fetch_all("SELECT resource_id,status,role FROM resource_members WHERE resource_type='Device' AND entity_type='workspace' AND entity_id=?",(workspace.to_string(),)).await?;
    let project_grants:Vec<Grant>=query.fetch_all("SELECT resource_id,status,role FROM resource_members WHERE resource_type='Device' AND entity_type='project' AND entity_id=?",(project_id,)).await?;
    let approved = |grant: &Grant| {
        grant.status == "approved"
            && matches!(grant.role.as_str(), "Owner" | "Maintainer" | "Developer")
    };
    let workspace_ids: BTreeSet<_> = workspace_grants
        .iter()
        .filter(|v| approved(v))
        .map(|v| v.resource_id)
        .collect();
    let mut ids: BTreeSet<_> = project_grants
        .iter()
        .filter(|v| approved(v) && workspace_ids.contains(&v.resource_id))
        .map(|v| v.resource_id)
        .collect();
    if agent_id.is_empty() {
        return Ok(ids);
    }
    let project = store::get_on(query, "project", project_id)
        .await?
        .context("Project unavailable")?;
    let agents:Vec<Node>=query.fetch_all(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='chat_agent' AND id=? AND cloud_project_id=? AND status='active' AND {LIVE}"),(agent_id,project_id)).await?;
    for agent in agents {
        if authority::truthy(&agent.metadata.0["authorization_version"])
            || agent.device_id.is_empty()
            || agent.created_by_user_id == 0
        {
            continue;
        }
        if let Some(device) = crate::device_identity::resolve_owned_device_alias_on(
            query,
            agent.created_by_user_id,
            &agent.device_id,
        )
        .await?
        {
            let revoked = project.metadata.0["legacy_device_revocations"]
                .as_array()
                .is_some_and(|values| {
                    values
                        .iter()
                        .any(|v| authority::integer(v) == Some(device.id))
                });
            if !revoked
                && !workspace_grants
                    .iter()
                    .chain(&project_grants)
                    .any(|grant| grant.resource_id == device.id && !approved(grant))
            {
                ids.insert(device.id);
            }
        }
    }
    Ok(ids)
}

// Routing evaluates the independent source policy, project, issue and actor.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve(
    mut lookup: ResourceLookup<'_>,
    config: &Value,
    agent_id: &str,
    project_id: &str,
    issue: &Node,
    user_id: i64,
    selection: &Value,
    automatic: bool,
    required_environment_id: Option<&str>,
    group_recovery: bool,
) -> Result<(Value, impl Iterator<Item = i64> + use<>)> {
    authority::require(lookup.mysql, project_id, user_id).await?;
    if !config["model_policy"].is_object() {
        bail!(
            "RUNNER_CONFIGURATION_REQUIRED: Review the agent execution environment and model configuration"
        )
    }
    let mut policy = config["execution_policy"].clone();
    let mut source = policy["mode"].as_str().unwrap_or("").to_owned();
    let binding = match required_environment_id {
        Some(environment) => Some(environment.to_owned()),
        None => super::runner_recovery::issue_binding(&issue.metadata.0)?,
    };
    let offers = if authority::integer(&config["wegent_team_id"]).is_some_and(|id| id > 0)
        && (source == "user_select" || config["model_policy"]["mode"] == "user_select")
    {
        crate::loop_item_executions::agent_offer::offers_on(&mut lookup.mysql, project_id, agent_id)
            .await?
    } else {
        Default::default()
    };
    let requested = &selection["execution_policy"];
    let device_offer = offers.device.filter(|device| {
        source == "user_select"
            && (!requested.is_object()
                || requested["mode"] == "user_select"
                || (requested["mode"] == "fixed"
                    && device.matches_environment(&requested["environment_id"])))
    });
    let mut deferred_pool = false;
    if source == "user_select" {
        if let Some(offer) = device_offer {
            policy = json!({"mode":"fixed","environment_id":offer.resource.to_string()});
            source = "project_agent".into();
        } else if requested.is_object() && requested["mode"] != "user_select" {
            policy = requested.clone();
            source = "execution_selection".into();
        } else if automatic {
            bail!(
                "AUTOMATION_RUNNER_REQUIRED: Configure the automation's runner policy before enabling it"
            )
        } else if let Some(binding) = binding.as_ref() {
            policy = json!({"mode":"fixed","environment_id":binding});
            source = "issue_binding".into();
        } else {
            policy = json!({"mode":"project_pool"});
            source = "project_pool".into();
            deferred_pool = true;
        }
    } else if selection["execution_policy"].is_object() && selection["execution_policy"] != policy {
        bail!("RUNNER_POLICY_FIXED: The agent's runner policy is fixed")
    }
    if !matches!(policy["mode"].as_str(), Some("project_pool" | "fixed")) {
        bail!("RUNNER_CONFIGURATION_REQUIRED: Invalid environment policy")
    }
    let allowed = match device_offer {
        Some(offer) => BTreeSet::from([offer.resource]),
        None => allowed_devices(lookup.mysql, project_id, agent_id).await?,
    };
    let fixed = authority::integer(&policy["environment_id"]);
    let devices: Vec<wegent_workspaces::RunnerDevice> = if let Some(device) = device_offer {
        lookup.mysql.fetch_all(
            format!("SELECT {KIND_DEVICE_COLUMNS} FROM kinds WHERE kinds.id=? AND kinds.user_id=? AND kinds.kind='Device' AND kinds.namespace='default' AND kinds.is_active=true"),
            (device.resource, device.owner),
        ).await?
    } else {
        lookup
            .mysql
            .fetch_all(
                device_candidates_sql(&allowed, &policy, user_id, !automatic),
                (),
            )
            .await?
    };
    let mut candidates: Vec<_> = devices
        .into_iter()
        .filter(|device| {
            (allowed.contains(&device.id)
                || super::device_access::personal_fixed_device(
                    &policy,
                    user_id,
                    automatic,
                    super::device_access::personal_owner(i64::from(device.user_id), &device.json.0),
                    device.id,
                ))
                && (policy["mode"] != "fixed" || Some(device.id) == fixed)
        })
        .collect();
    if candidates.is_empty() {
        super::routing_diagnostics::EnvironmentDenial {
            project_id,
            issue_id: &issue.id,
            agent_id,
            user_id,
            policy: &policy,
            policy_source: &source,
            authorized_ids: &allowed,
        }
        .record(&mut lookup.mysql)
        .await;
        if deferred_pool {
            return Err(anyhow::Error::msg(DeferredChoice {
                recovery_from: None,
                execution_policy: json!({"mode":"user_select"}),
                runtime: config["runtime"].as_str().unwrap_or_default().to_owned(),
                devices: vec![],
                model_policy: if config["model_policy"]["mode"] == "fixed" {
                    json!({"mode":"fixed","model":identity(&config["model_policy"]["model"])})
                } else {
                    json!({"mode":"user_select"})
                },
            }));
        }
        if source == "issue_binding" {
            bail!(
                "ISSUE_RUNNER_CONFLICT: The bound environment is no longer available or authorized"
            )
        }
        bail!(
            "RUNNER_ENVIRONMENT_UNAVAILABLE: No execution environment is authorized for this selection"
        )
    }
    let mut recovery_from = None;
    if let Some(binding) = binding {
        let compatible = candidates
            .iter()
            .any(|device| device.id.to_string() == binding);
        // Only offer an explicit switch to an already authorized fixed device.
        // Confirmation runs through the normal binding and live-work checks again.
        if !compatible
            && !automatic
            && required_environment_id.is_none()
            && config["execution_policy"]["mode"] == "fixed"
            && selection["recovery_from_environment_id"].is_null()
            && super::runner_recovery::available_on(&mut lookup.mysql, &issue.id, 0).await?
        {
            return Err(anyhow::Error::msg(DeferredChoice {
                runtime: config["runtime"].as_str().unwrap_or_default().to_owned(),
                execution_policy: policy,
                devices: candidates,
                model_policy: if config["model_policy"]["mode"] == "fixed" {
                    json!({"mode":"fixed","model":identity(&config["model_policy"]["model"])})
                } else {
                    json!({"mode":"user_select"})
                },
                recovery_from: Some(binding),
            }));
        }
        let recovery = (!compatible || group_recovery)
            && required_environment_id.is_none()
            && !automatic
            && selection["recovery_from_environment_id"] == binding
            && super::runner_recovery::available_on(&mut lookup.mysql, &issue.id, 0).await?;
        if recovery {
            recovery_from = Some(binding);
        } else if policy["mode"] != "project_pool"
            || required_environment_id.is_some()
            || !super::runner_failover::bound_device_offline(
                lookup.redis,
                &mut lookup.mysql,
                &binding,
            )
            .await?
        {
            candidates.retain(|device| device.id.to_string() == binding);
        }
        if candidates.is_empty() {
            bail!(
                "ISSUE_RUNNER_CONFLICT: The Issue's runner does not satisfy this policy or is no longer authorized"
            )
        }
    }
    let model_policy = &config["model_policy"];
    let selected = &selection["model"];
    let runtime = config["runtime"].as_str().unwrap_or_default();
    let model_offer = offers.model.filter(|m| {
        runtime != "acp"
            && model_policy["mode"] == "user_select"
            && (!selected.is_object() || *selected == m.identity(runtime))
    });
    let mut model = if let Some(offer) = &model_offer {
        offer.identity(runtime)
    } else if model_policy["mode"] == "fixed" {
        if selected.is_object() && identity(selected) != identity(&model_policy["model"]) {
            bail!("RUNNER_MODEL_FIXED: The agent's model is fixed")
        }
        model_policy["model"].clone()
    } else {
        selected.clone()
    };
    // Device catalogs contain native models only. A pool cannot select a device account.
    if device_offer.is_none()
        && !model.is_object()
        && !automatic
        && policy["mode"] == "fixed"
        && let Some(models) = candidates[0].json.0["spec"]["runnerCatalog"]["models"].as_array()
    {
        let mut defaults = models
            .iter()
            .filter(|model| model["runtime"] == config["runtime"] && model["is_default"] == true);
        if let Some(first) = defaults.next()
            && defaults.next().is_none()
        {
            model = identity(first);
        }
    }
    if !model.is_object() && !automatic && model_policy["mode"] == "user_select" {
        // The caller may still need to choose a model on a fixed or already
        // bound device. Never turn that choice into permission to move it.
        return Err(anyhow::Error::msg(DeferredChoice {
            recovery_from: None,
            runtime: runtime.to_owned(),
            execution_policy: if deferred_pool || source == "execution_selection" {
                json!({"mode":"user_select"})
            } else {
                policy
            },
            devices: candidates,
            model_policy: json!({"mode":"user_select"}),
        }));
    }
    if !model.is_object() {
        bail!("RUNNER_MODEL_REQUIRED: Select a model before starting this execution")
    }
    if model["runtime"] != config["runtime"] {
        bail!("RUNNER_RUNTIME_MISMATCH: The model does not support the agent's runtime")
    }
    model = identity(&model);
    if model["source"] == "cloud" {
        cloud_model_selection(lookup, user_id, &model, model_offer.as_ref()).await?;
    } else if device_offer.is_some() {
        bail!("RUNNER_CLOUD_MODEL_REQUIRED: Select a cloud model for the shared device")
    } else if (model["source"] == "native" || model["runtime"] == "acp")
        && policy["mode"] != "fixed"
    {
        bail!("RUNNER_MODEL_UNAVAILABLE: Local models require a fixed environment")
    }
    candidates.retain(|device| supports(&device.json.0, &model));
    if candidates.is_empty() {
        bail!(
            "RUNNER_MODEL_UNAVAILABLE: No authorized environment supports the selected model; choose an environment or repair its model configuration"
        )
    }
    let mut snapshot = json!({"version":1,"execution_policy":policy,"model":model,"source":source,"model_source":if model_policy["mode"]=="fixed"{"agent_fixed"}else if selected.is_object(){"execution_selection"}else{"environment_default"}});
    if let Some(offer) = device_offer {
        snapshot["project_device_offer"] = json!(offer.grant.to_string());
    }
    if let Some(offer) = model_offer {
        snapshot["project_model_offer"] = json!(offer.grant.to_string());
        snapshot["model_source"] = json!("project_agent");
    }
    if let Some(binding) = recovery_from {
        snapshot["recovery_from_environment_id"] = json!(binding);
    }
    Ok((snapshot, candidates.into_iter().map(|device| device.id)))
}

// Claim validation already has the current owned Device record.
pub(crate) async fn runner_matches_snapshot_on(
    query: &mut impl MysqlExecutor,
    project: &str,
    agent: &str,
    snapshot: &Value,
    actor: i64,
    automatic: bool,
    (owner, runner): (i64, &DeviceKindRow),
) -> Result<bool> {
    let allowed = allowed_for_route_on(query, project, agent, snapshot).await?;
    Ok(matches_snapshot(
        &allowed,
        snapshot,
        actor,
        automatic,
        runner.id,
        owner,
        &runner.json,
    ))
}

fn matches_snapshot(
    allowed: &BTreeSet<i64>,
    snapshot: &Value,
    actor: i64,
    automatic: bool,
    device_id: i64,
    owner: i64,
    device: &Value,
) -> bool {
    let policy = &snapshot["execution_policy"];
    (allowed.contains(&device_id)
        || super::device_access::personal_fixed_device(
            policy,
            actor,
            automatic,
            super::device_access::personal_owner(owner, device),
            device_id,
        ))
        && (policy["mode"] != "fixed"
            || Some(device_id) == authority::integer(&policy["environment_id"]))
        && supports(device, &snapshot["model"])
}

fn identity(model: &Value) -> Value {
    let mut value = json!({"runtime":model["runtime"],"provider":model["provider"],"model_id":model["model_id"]});
    for key in ["source", "cloud_model"] {
        if !model[key].is_null() {
            value[key] = model[key].clone()
        }
    }
    value
}
fn same_model(a: &Value, b: &Value) -> bool {
    a["runtime"] == b["runtime"] && a["provider"] == b["provider"] && a["model_id"] == b["model_id"]
}
fn supports(device: &Value, model: &Value) -> bool {
    let catalog = &device["spec"]["runnerCatalog"];
    let models = catalog["models"].as_array();
    if model["source"] == "cloud" {
        catalog["runtimes"]
            .as_array()
            .is_some_and(|v| v.contains(&model["runtime"]))
            || models.is_some_and(|models| models.iter().any(|v| v["runtime"] == model["runtime"]))
    } else {
        models.is_some_and(|models| models.iter().any(|v| same_model(v, model)))
    }
}

/// Resolve the stable model identity for a claimed runner. Cloud credentials
/// stay behind the gateway, and local credentials stay on the device.
pub(crate) async fn runner_model_selection(
    lookup: ResourceLookup<'_>,
    user_id: i64,
    device: &Value,
    model: &Value,
    offer: Option<&crate::loop_item_executions::agent_offer::ModelOffer>,
) -> Result<Option<Value>> {
    if model["source"] == "cloud" {
        return cloud_model_selection(lookup, user_id, model, offer)
            .await
            .map(Some);
    }
    Ok(native_model_selection(device, model))
}

fn native_model_selection(device: &Value, model: &Value) -> Option<Value> {
    let native = device["spec"]["runnerCatalog"]["models"]
        .as_array()?
        .iter()
        .find(|entry| same_model(entry, model))?;
    let id = native["local_model_id"]
        .as_str()
        .filter(|value| !value.is_empty())?;
    let provider = native["provider"]
        .as_str()
        .filter(|value| !value.is_empty())?;
    let mut options = json!({"runnerModelProvider": provider});
    if model["runtime"] == "acp" {
        options["providerInstanceId"] = json!(provider);
    }
    Some(json!({
        "model": id,
        "model_type": "runtime",
        "model_options": options,
        "account_label": native["account_label"].as_str().unwrap_or_default(),
    }))
}

async fn cloud_model_selection(
    lookup: ResourceLookup<'_>,
    user_id: i64,
    model: &Value,
    offer: Option<&crate::loop_item_executions::agent_offer::ModelOffer>,
) -> Result<Value> {
    let user_id = offer.map_or(user_id, |g| i64::from(g.grantor));
    if model["runtime"] == "acp" {
        bail!("RUNNER_MODEL_UNAVAILABLE: ACP instances resolve models on the execution device")
    }
    use crate::llm_proxy::model_config::Protocol;
    let reference = &model["cloud_model"];
    let name = reference["name"]
        .as_str()
        .context("Cloud model identity is unavailable")?;
    let user: crate::auth::UserRow = lookup
        .mysql
        .fetch_one(crate::user_reader::USER_BY_ID_QUERY, (user_id,))
        .await?;
    let model_type = reference["type"]
        .as_str()
        .context("Cloud model identity is unavailable")?;
    let namespace = reference["namespace"]
        .as_str()
        .context("Cloud model identity is unavailable")?;
    let owner = authority::integer(&reference["resource_user_id"])
        .context("Cloud model identity is unavailable")?;
    let (config, _, _) = crate::llm_proxy::resolve_model_config_with_spec(
        &lookup,
        &user,
        name,
        model_type,
        namespace,
        owner,
        offer.map(
            |g| crate::llm_proxy::ModelInterfaceSelection::ProjectOffer {
                kind_id: g.resource,
                preferred: None,
            },
        ),
    )
    .await
    .map_err(|error| {
        anyhow::anyhow!("RUNNER_MODEL_UNAVAILABLE: Cloud model is unavailable: {error:?}")
    })?;
    let protocol = crate::llm_proxy::model_config::resolve_llm_proxy_protocol(name, &config)
        .map_err(|error| {
            anyhow::anyhow!("RUNNER_MODEL_UNAVAILABLE: Cloud model protocol is invalid: {error:?}")
        })?;
    let protocol = match protocol {
        Protocol::OpenAiResponses => "openai-responses",
        Protocol::OpenAiChatCompletions => "openai-chat-completions",
        Protocol::AnthropicMessages => "anthropic-messages",
    };
    Ok(json!({
        "model": name,
        "model_type": model_type,
        "model_options": {
            "weworkCloudModelNamespace": namespace,
            "weworkCloudModelResourceUserId": owner.to_string(),
            "weworkCloudModelUpstreamApiFormat": protocol,
        },
        "account_label": format!("cloud_gateway:user:{user_id}"),
    }))
}

#[cfg(test)]
#[path = "project_routing/tests.rs"]
mod tests;
