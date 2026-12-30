// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `runner_catalog.annotate_queue` candidate and eligible-runner resolution.
//!
//! Mirrors `app.services.runner_catalog.annotate_queue` and the runner-routing
//! helpers it calls (`runner_routing._candidates`, `_device_candidates`,
//! `eligible_runner`, `runner_recovery`, `runner_cloud_models`). Only the
//! dependencies reachable from the queue annotation are modelled here; the
//! claim/resolve write path keeps its own implementation in `be-server`.
//!
//! Known gap on the recorded path: `_validate_model` inside
//! `validate_team_execution_readiness` (only a Bot without a fixed execution
//! policy) needs the model lookup the readiness path does not exercise here.

use std::collections::{BTreeSet, HashMap};

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlError, MysqlResult};
use serde_json::Value;
use wegent_device_identity::resolve_owned_device_alias;
use wegent_python_compat::py_set_order::SetOrder;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

use super::executions::QueueExecution;
use crate::DevicePresence;
use crate::board_snapshot::repository::{BoardSnapshotRepository, has_permission};
use crate::cloud_projects::LOOP_ITEMS_COLUMNS;
use crate::cloud_projects::members::{MEMBERSHIP_COLUMNS, MembershipRow};

const FIXED_MODE: &str = "fixed";
const DEVICE_GRANT_ROLES: &str = "('Owner', 'Maintainer', 'Developer')";
pub(super) const ACTIVE_AGENT_STATUS: &str = "active";
const ACTIVE_EXECUTION_STATUS: &str = "queued";

/// One routing failure carrying the Source `routing_error` message. The caller
/// projects it onto `error_message` exactly like `annotate_queue` does for an
/// `HTTPException` detail.
#[derive(Debug, Clone)]
pub(crate) struct RoutingFailure {
    pub message: String,
}

impl RoutingFailure {
    fn new(message: &str) -> Self {
        Self {
            message: message.to_string(),
        }
    }
}

/// A candidate resolution failure: a Source routing error (projected onto the
/// row) or an infrastructure error (propagated as a 500).
#[derive(Debug)]
pub(crate) enum CandidateError {
    Routing(RoutingFailure),
    Mysql(MysqlError),
}

impl From<MysqlError> for CandidateError {
    fn from(error: MysqlError) -> Self {
        Self::Mysql(error)
    }
}

/// The per-row runner resolution `annotate_queue` applies. The candidate
/// devices feed one request-wide online-status read after every row resolves
/// (`devices_by_id` in the source), so the wait reason is assigned later.
#[derive(Debug, Default)]
pub(super) struct QueueAnnotation {
    pub runner_routing: Option<Value>,
    pub error_message: Option<String>,
    pub candidates: Vec<KindRow>,
}

// The API exposes an explicit null for a pool without a pinned environment.
// Keep the persisted selection unchanged.
pub(super) fn routing_view(mut selection: Value) -> Value {
    if let Some(Value::Object(policy)) = selection.pointer_mut("/runner_routing/execution_policy")
        && policy.get("mode").and_then(Value::as_str) == Some("project_pool")
    {
        policy.entry("environment_id").or_insert(Value::Null);
    }
    selection
}

/// Resolve one reloaded queue row's runner annotation.
///
/// `issues` is the loop-item identity map the task-display annotation already
/// loaded (`list_queue`/`annotate_queue` share the request session), so
/// `_require_issue` and `issue_binding` do not re-read the issue row.
pub(super) async fn annotate<M: Mysql>(
    mysql: &M,
    redis: Option<&brz_redis::RedisService>,
    cloud_models: &dyn crate::RunnerCloudModels,
    execution: &QueueExecution,
    issues: &HashMap<String, IssueMeta>,
    viewer: &wegent_identity::auth::UserRow,
) -> MysqlResult<QueueAnnotation> {
    let selection = &execution.selection;
    let Some(route) = selection
        .get("runner_routing")
        .filter(|value| value.is_object())
    else {
        return Ok(QueueAnnotation::default());
    };
    let mut annotation = QueueAnnotation {
        runner_routing: Some(routing_view(selection.clone())),
        ..Default::default()
    };
    if execution.status != ACTIVE_EXECUTION_STATUS {
        return Ok(annotation);
    }

    let automatic = execution.automatic();

    let project_id = match execution.cloud_project_id.parse::<i64>() {
        Ok(project_id) => project_id,
        Err(_) => return Ok(annotation),
    };
    let context = RunnerContext::Annotation { viewer, issues };
    let candidates = match candidates(
        mysql,
        project_id,
        route,
        execution.assigner_user_id,
        execution.agent_id.as_deref().unwrap_or(""),
        automatic,
        context,
    )
    .await
    {
        Ok((candidates, _)) => candidates,
        Err(CandidateError::Routing(error)) => {
            annotation.error_message = Some(error.message);
            return Ok(annotation);
        }
        Err(CandidateError::Mysql(error)) => return Err(error),
    };

    let mut kept: Vec<KindRow> = Vec::new();
    for device in candidates {
        if super::runner_eligibility::eligible_runner(
            mysql,
            redis,
            cloud_models,
            execution,
            &device,
            context,
        )
        .await?
        {
            kept.push(device);
        }
    }
    if kept.is_empty() {
        annotation.error_message = Some(
            "RUNNER_CONFIGURATION_CONFLICT: the bound environment is no longer authorized \
             or does not support this model"
                .to_string(),
        );
        return Ok(annotation);
    }
    annotation.candidates = kept;
    Ok(annotation)
}

/// One already-loaded issue row (`LoopItem` identity map).
#[derive(Debug, Clone, Default)]
pub(crate) struct IssueMeta {
    pub cloud_project_id: String,
    pub metadata: Value,
}

#[derive(Clone, Copy)]
pub(super) enum RunnerContext<'a> {
    Annotation {
        viewer: &'a wegent_identity::auth::UserRow,
        issues: &'a HashMap<String, IssueMeta>,
    },
    Discovery(&'a super::agent_offer::DiscoveryOffers),
}

/// `runner_routing._candidates`: current project role, authorized environment
/// ids, then the device candidates for the policy.
pub(super) async fn candidates<M: Mysql>(
    mysql: &M,
    project_id: i64,
    route: &Value,
    user_id: i32,
    agent_id: &str,
    automatic: bool,
    context: RunnerContext<'_>,
) -> Result<(Vec<KindRow>, Option<super::agent_offer::ModelOffer>), CandidateError> {
    let repository = BoardSnapshotRepository::new(mysql);
    let access = match context {
        RunnerContext::Annotation { viewer, .. } => {
            repository
                .require_cloud_project_role_as(project_id, user_id, viewer.id)
                .await?
        }
        RunnerContext::Discovery(_) => repository.runner_project_role(project_id, user_id).await?,
    }
    .ok_or_else(|| {
        CandidateError::Routing(RoutingFailure::new(
            "The triggering user no longer has permission to execute in the project",
        ))
    })?;
    // `require_cloud_project_role(..., BaseRole.Developer)`: a role below
    // Developer raises the same routing error as a missing project.
    if !has_permission(&access.role, "Developer") {
        return Err(CandidateError::Routing(RoutingFailure::new(
            "The triggering user no longer has permission to execute in the project",
        )));
    }
    let policy = &route["execution_policy"];
    let offers = match context {
        RunnerContext::Discovery(batch) => batch.checked(&project_id.to_string(), agent_id, route),
        RunnerContext::Annotation { .. } => {
            super::agent_offer::checked_on(&mut &*mysql, &project_id.to_string(), agent_id, route)
                .await?
        }
    }
    .ok_or_else(|| {
        CandidateError::Routing(RoutingFailure::new("Project resource offer revoked"))
    })?;
    let authorized = if let Some(device) = offers.device {
        [device.resource].into_iter().collect()
    } else if matches!(context, RunnerContext::Discovery(_)) {
        super::queue_targets::project_devices(mysql, project_id, Some(agent_id)).await?
    } else {
        execution_environment_ids(
            mysql,
            project_id,
            access.workspace_id,
            &access.project.status,
            access
                .project
                .metadata
                .as_ref()
                .and_then(|m| m.0.legacy_device_revocations.as_deref()),
            agent_id,
        )
        .await?
    };
    let devices = if let Some(device) = offers.device {
        mysql.fetch_all(
            format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id=? AND kinds.user_id=? AND kinds.kind='Device' AND kinds.is_active=true"),
            (device.resource,device.owner)
        ).await?
    } else {
        device_candidates(mysql, &authorized, policy, user_id, !automatic).await?
    };
    if devices.is_empty() {
        super::queue_targets::log_denial(mysql, project_id, user_id, agent_id, policy, &authorized)
            .await?;
        return Err(CandidateError::Routing(RoutingFailure::new(
            "No execution environment is authorized for this selection",
        )));
    }
    Ok((devices, offers.model))
}

/// `execution_environment_ids`: the explicit workspace/project device consent
/// intersection plus the agent's legacy owner-installed device reference.
pub(super) async fn execution_environment_ids<M: Mysql>(
    mysql: &M,
    project_id: i64,
    workspace_id: Option<i64>,
    project_status: &str,
    revoked: Option<&[i64]>,
    agent_id: &str,
) -> MysqlResult<SetOrder> {
    let Some(workspace_id) = workspace_id else {
        return Ok(SetOrder::new());
    };
    let workspace = device_grants(mysql, "workspace", &workspace_id.to_string()).await?;
    let project = device_grants(mysql, "project", &project_id.to_string()).await?;
    let mut ids = workspace.intersection(&project);
    if !agent_id.is_empty() && project_status == ACTIVE_AGENT_STATUS {
        ids = ids.union(
            &legacy_project_environment_ids(mysql, project_id, workspace_id, revoked, agent_id)
                .await?,
        );
    }
    Ok(ids)
}

/// `device_grants`: approved `Device` grants for one workspace/project entity.
pub(crate) async fn device_grants<M: Mysql>(
    mysql: &M,
    entity_type: &str,
    entity_id: &str,
) -> MysqlResult<SetOrder> {
    #[derive(FromMysqlRow)]
    struct GrantRow {
        #[mysql(rename = "resource_members_resource_id")]
        resource_id: i64,
    }
    let columns = "resource_members.resource_id AS resource_members_resource_id";
    let sql = format!(
        "SELECT {columns} \nFROM resource_members \n\
         WHERE resource_members.resource_type = 'Device' \
         AND resource_members.entity_type = '{entity_type}' \
         AND resource_members.entity_id = '{entity_id}' \
         AND resource_members.status = 'approved' \
         AND resource_members.`role` IN {DEVICE_GRANT_ROLES}"
    );
    let rows: Vec<GrantRow> = mysql.fetch_all(sql, ()).await?;
    Ok(rows.into_iter().map(|row| row.resource_id).collect())
}

/// `legacy_project_environment_ids`: the agent's V1 owner-installed device
/// reference, revoked or unapproved references excluded.
pub(super) async fn legacy_project_environment_ids<M: Mysql>(
    mysql: &M,
    project_id: i64,
    workspace_id: i64,
    revoked: Option<&[i64]>,
    agent_id: &str,
) -> MysqlResult<SetOrder> {
    #[derive(FromMysqlRow)]
    struct LegacyAgentRow {
        #[mysql(rename = "loop_items_created_by_user_id")]
        created_by_user_id: Option<i64>,
        #[mysql(rename = "loop_items_metadata")]
        metadata: Option<Json<Value>>,
    }
    let revoked: BTreeSet<i64> = revoked.unwrap_or_default().iter().copied().collect();
    let agent_filter = if agent_id.is_empty() {
        String::new()
    } else {
        format!(
            "AND loop_items.id = {} ",
            wegent_backend_persistence::sql_support::quote_sql_literal(agent_id)
        )
    };
    let sql = format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.cloud_project_id = '{project_id}' AND loop_items.status = 'active' \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         {agent_filter}AND loop_items.resource_type IN ('chat_agent')"
    );
    let agents: Vec<LegacyAgentRow> = mysql.fetch_all(sql, ()).await?;
    let mut ids = SetOrder::new();
    for agent in agents {
        let Some((created_by, device_id)) =
            legacy_device(agent.created_by_user_id, agent.metadata.as_ref())
        else {
            continue;
        };
        let Some(device) = resolve_owned_device_alias(mysql, created_by, device_id).await? else {
            continue;
        };
        if revoked.contains(&device.id) {
            continue;
        }
        if device_consent(mysql, project_id, workspace_id, device.id).await?
            != DeviceConsent::Denied
        {
            ids.add(device.id);
        }
    }
    Ok(ids)
}

pub(super) fn legacy_device(
    owner: Option<i64>,
    metadata: Option<&Json<Value>>,
) -> Option<(i64, &str)> {
    let data = &metadata?.0;
    let alias = data["device_id"].as_str().filter(|s| !s.is_empty())?;
    let owner = owner.filter(|id| *id != 0)?;
    (!truthy(&data["authorization_version"])).then_some((owner, alias))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum DeviceConsent {
    Shared,
    LegacyOnly,
    Denied,
}

// The unique resource/entity key gives at most one row per scope. Either
// denial overrides a legacy installation, which may predate explicit grants.
pub(super) async fn device_consent(
    mysql: &impl Mysql,
    project_id: i64,
    workspace_id: i64,
    device_id: i64,
) -> MysqlResult<DeviceConsent> {
    let columns = MEMBERSHIP_COLUMNS;
    let grants: Vec<MembershipRow> = mysql
        .fetch_all(
            format!(
                "SELECT {columns} FROM resource_members \
             WHERE resource_members.resource_type = 'Device' \
             AND resource_members.resource_id = {} \
             AND (resource_members.entity_type = 'workspace' \
             AND resource_members.entity_id = '{workspace_id}' \
             OR resource_members.entity_type = 'project' \
             AND resource_members.entity_id = '{project_id}')",
                device_id
            ),
            (),
        )
        .await?;

    Ok(
        if grants.iter().any(|grant| {
            grant.status != "approved"
                || !matches!(grant.role.as_str(), "Owner" | "Maintainer" | "Developer")
        }) {
            DeviceConsent::Denied
        } else if grants.len() == 2 {
            DeviceConsent::Shared
        } else {
            DeviceConsent::LegacyOnly
        },
    )
}

/// Render Source `_device_candidates` (`runner_routing.py::_device_candidates`):
/// the authority membership list and the personal fixed-device branch are
/// inlined so the statement travels as the Source's text `COM_QUERY`.
fn device_candidates_sql(
    allowed: &SetOrder,
    policy: &Value,
    user_id: i32,
    allow_personal: bool,
) -> String {
    let fixed = integer(&policy["environment_id"]).unwrap_or_default();
    let authority = if allowed.is_empty() {
        "kinds.id IN (NULL) AND (1 != 1)".to_string()
    } else {
        format!(
            "kinds.id IN ({})",
            allowed
                .order()
                .iter()
                .map(i64::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let authority = if allow_personal && policy["mode"] == FIXED_MODE {
        format!("({authority} OR kinds.id = {fixed} AND kinds.user_id = {user_id})")
    } else {
        authority
    };
    let mut sql = format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE {authority} \
         AND kinds.kind = 'Device' AND kinds.namespace = 'default' \
         AND kinds.is_active IS true"
    );
    if policy["mode"] == FIXED_MODE {
        sql.push_str(&format!(" AND kinds.id = {fixed}"));
    }
    sql
}

/// `_device_candidates`: the policy-filtered devices, keeping only authorized
/// rows or the personal fixed-device owner.
pub(crate) async fn device_candidates<M: Mysql>(
    mysql: &M,
    allowed: &SetOrder,
    policy: &Value,
    user_id: i32,
    allow_personal: bool,
) -> MysqlResult<Vec<KindRow>> {
    let sql = device_candidates_sql(allowed, policy, user_id, allow_personal);
    let devices: Vec<KindRow> = mysql.fetch_all(sql, ()).await?;
    Ok(devices
        .into_iter()
        .filter(|device| allowed.contains(&device.id) || personal_owner(device) == Some(user_id))
        .collect())
}

/// `_personal_device_owner`: the owner of a personal device, or `None` when
/// the row is workspace-owned.
fn personal_owner(device: &KindRow) -> Option<i32> {
    let spec = &device.json.0["spec"];
    if truthy(&spec["workspaceOwnerId"]) {
        return None;
    }
    i32::try_from(device.user_id).ok()
}

/// `execution_environment_statuses`: the same online-key presence read the
/// device providers use.
pub(super) async fn execution_environment_statuses(
    presence: &dyn DevicePresence,
    devices: &[KindRow],
) -> HashMap<i64, String> {
    let active: Vec<&KindRow> = devices
        .iter()
        .filter(|device| device.is_active != 0)
        .filter(|device| i32::try_from(device.user_id).is_ok())
        .collect();
    let probes: Vec<(i32, String)> = active
        .iter()
        .map(|device| {
            (
                i32::try_from(device.user_id).unwrap_or_default(),
                route_id(device),
            )
        })
        .collect();
    let online = presence.online_statuses(&probes).await;
    let mut by_id: HashMap<i64, Option<String>> = HashMap::new();
    for (device, raw) in active.iter().zip(online) {
        by_id.insert(device.id, raw);
    }
    devices
        .iter()
        .map(|device| {
            let status = if matches!(
                by_id.get(&device.id).and_then(Option::as_deref),
                Some("online" | "busy")
            ) {
                "online"
            } else {
                "offline"
            };
            (device.id, status.to_string())
        })
        .collect()
}

/// `runtime_device_route_id`: `app-record-<id>` for App devices, otherwise the
/// logical id (`spec.deviceId` / `cloudConfig.deviceId` / `name`).
pub(super) fn route_id(device: &KindRow) -> String {
    let spec = &device.json.0["spec"];
    if spec["deviceType"].as_str() == Some("app") {
        return format!("app-record-{}", device.id);
    }
    for value in [
        spec["deviceId"].as_str(),
        spec["cloudConfig"]["deviceId"].as_str(),
    ]
    .into_iter()
    .flatten()
    {
        let value = value.trim();
        if !value.is_empty() {
            return value.to_string();
        }
    }
    device.name.clone()
}

/// Source `integer(value)`: numeric strings and numbers; `null` and blanks are
/// absent.
pub(super) fn integer(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.parse().ok(),
        _ => None,
    }
}

/// `python_truthy`.
pub(super) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(values) => !values.is_empty(),
        Value::Object(values) => !values.is_empty(),
    }
}

pub(super) fn invalid_query(reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: reason.to_string(),
    }
}

#[cfg(test)]
#[path = "runner_annotation_tests.rs"]
mod tests;
