// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Validate the live coordination binding and the device identity it names.
use brz_mysql::MysqlService;
use serde_json::Value;
use wegent_project_coordination::project_store as store;

pub const FIELD: &str = "projectCoordination";

pub fn binding_matches(binding: &Value, context: &Value, actor: i64) -> bool {
    binding["initiative"]["mode"] != "suggest" && source_matches(binding, context, actor)
}

pub fn source_matches(binding: &Value, context: &Value, actor: i64) -> bool {
    binding["enabled"] == true
        && binding["userId"] == actor
        && context["userId"] == actor
        && ["generation", "deviceId"].iter().all(|key| {
            context[*key]
                .as_str()
                .is_some_and(|value| !value.is_empty())
                && binding[*key] == context[*key]
        })
}

pub async fn require_execution_binding(
    mut mysql: &MysqlService,
    project_id: &str,
    actor: i64,
    origin: &Value,
) -> anyhow::Result<()> {
    require_execution_binding_on(&mut mysql, project_id, actor, origin)
        .await
        .map(|_| ())
}

pub async fn require_execution_binding_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    project_id: &str,
    actor: i64,
    origin: &Value,
) -> anyhow::Result<Option<i64>> {
    use anyhow::{Context, bail};
    let Some(context) = origin.get("project_coordination") else {
        return Ok(None);
    };
    if context["projectId"] != project_id {
        bail!("Project coordination context is invalid");
    }
    let group = context["groupId"]
        .as_str()
        .context("Project coordination group is missing")?;
    let project = store::get_on(query, "project", project_id)
        .await?
        .context("Project is unavailable")?;
    if project.status != "active"
        || !binding_matches(&project.metadata.0[FIELD][group], context, actor)
    {
        bail!("Project coordination binding is revoked or superseded");
    }
    coordination_device_on(query, actor, context)
        .await
        .map(Some)
}

async fn coordination_device_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    actor: i64,
    context: &Value,
) -> anyhow::Result<i64> {
    use anyhow::{Context, ensure};
    let runtime = context["deviceId"]
        .as_str()
        .context("Missing coordination device")?;
    let device = wegent_device_identity::resolve_owned_device_alias_on(query, actor, runtime)
        .await?
        .context("Project coordination device is unavailable")?;
    ensure!(
        wegent_device_identity::runtime_device_id(&device) == runtime && !runtime.is_empty(),
        "Project coordination device identity changed"
    );
    Ok(device.id)
}

/// Alias resolution belongs to admission. A model request must still find
/// that exact active record, owner and runtime under the live generation.
pub async fn require_claimed_device_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    project: &store::Node,
    actor: i64,
    context: &Value,
    record: i64,
) -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    use wegent_device_identity::{DeviceKindRow, KINDS_DEVICE_QUERY, runtime_device_id};
    let group = context["groupId"]
        .as_str()
        .context("Missing coordination group")?;
    ensure!(
        context["projectId"] == project.id
            && binding_matches(&project.metadata.0[FIELD][group], context, actor)
    );
    let device: DeviceKindRow = query.fetch_optional(
        format!("{KINDS_DEVICE_QUERY} AND kinds.id=? AND EXISTS (SELECT 1 FROM loop_items WHERE id=? AND resource_type='project' AND status='active' AND {})",store::LIVE),
        (actor,record,project.id.as_str()),
    ).await?.context("Project coordination device is unavailable")?;
    let runtime = runtime_device_id(&device);
    ensure!(
        context["deviceId"] == runtime
            && wegent_device_identity::device_identity_ids(&device).contains(&runtime)
    );
    Ok(())
}
