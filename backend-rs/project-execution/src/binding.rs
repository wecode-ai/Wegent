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
    require_execution_binding_on(&mut mysql, project_id, actor, origin).await
}

pub async fn require_execution_binding_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    project_id: &str,
    actor: i64,
    origin: &Value,
) -> anyhow::Result<()> {
    use anyhow::{Context, bail};
    let Some(context) = origin.get("project_coordination") else {
        return Ok(());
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
    let device = wegent_device_identity::resolve_owned_device_alias_on(
        query,
        actor,
        context["deviceId"].as_str().unwrap(),
    )
    .await?
    .and_then(|device| wegent_device_identity::identity_from_device(&device))
    .context("Project coordination device is unavailable")?;
    if device.runtime_device_id != context["deviceId"] {
        bail!("Project coordination device identity changed");
    }
    Ok(())
}
