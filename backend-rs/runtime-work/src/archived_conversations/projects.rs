// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::collections::HashMap;

use super::{FastApiError, Value, normalize_workspace_path};
use brz_collections::BrzHashSet;
use brz_mysql::{FromMysqlRow, MysqlService};
use wegent_backend_persistence::project_projection::PROJECT_COLUMNS;

pub(super) struct Project {
    pub id: i64,
    pub device: String,
    pub path: String,
    pub name: Option<String>,
}

#[derive(FromMysqlRow)]
struct Workspace {
    kinds_json: Value,
}

#[derive(FromMysqlRow)]
struct ActiveProject {
    projects_id: i64,
    projects_name: String,
}

pub(super) fn integer(v: &Value) -> Option<i64> {
    match v {
        Value::Bool(b) => Some(i64::from(*b)),
        Value::String(s) => s.trim().parse().ok(),
        _ => v.as_i64().or_else(|| {
            v.as_f64()
                .filter(|n| n.fract() == 0.0 && n.abs() < i64::MAX as f64)
                .map(|n| n as i64)
        }),
    }
}

fn mapping(row: Workspace) -> Result<Project, FastApiError> {
    let spec = &row.kinds_json["spec"];
    Ok(Project {
        id: integer(&spec["projectId"]).ok_or_else(FastApiError::unhandled)?,
        device: spec["deviceId"]
            .as_str()
            .ok_or_else(FastApiError::unhandled)?
            .into(),
        path: spec["workspacePath"]
            .as_str()
            .and_then(normalize_workspace_path)
            .ok_or_else(FastApiError::unhandled)?,
        name: spec["label"].as_str().map(str::to_owned),
    })
}

fn workspace_sql(user: i64) -> String {
    format!(
        "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, \
        kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
        kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at \nFROM kinds \n\
        WHERE kinds.user_id = {user} AND kinds.kind = 'DeviceWorkspace' AND kinds.namespace = 'runtime-work' \
        AND kinds.is_active = 1 ORDER BY kinds.updated_at DESC, kinds.id DESC"
    )
}

fn project_sql(user: i64, mappings: &[Project]) -> Option<String> {
    let ids = mappings.iter().map(|p| p.id).collect::<BrzHashSet<i64>>();
    if ids.is_empty() {
        return None;
    }
    let ids = ids
        .into_iter()
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!(
        "SELECT {PROJECT_COLUMNS} \nFROM projects \nWHERE projects.user_id = {user} AND projects.id IN ({ids}) AND projects.is_active = true"
    ))
}

pub(super) async fn load(mysql: &MysqlService, user: i64) -> Result<Vec<Project>, FastApiError> {
    let rows: Vec<Workspace> = mysql
        .fetch_all(workspace_sql(user), ())
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let mut projects = rows
        .into_iter()
        .map(mapping)
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(sql) = project_sql(user, &projects) {
        let active: Vec<ActiveProject> = mysql
            .fetch_all(sql, ())
            .await
            .map_err(|_| FastApiError::unhandled())?;
        let active_by_id = active
            .into_iter()
            .map(|row| (row.projects_id, row.projects_name))
            .collect::<HashMap<_, _>>();
        for p in &mut projects {
            if let Some(name) = active_by_id.get(&p.id) {
                p.name = Some(name.clone())
            }
        }
    }
    Ok(projects)
}
