// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wework identifies a local workspace by its owner, device and normalized path.
use super::super::{config::validate_project_config, dump_config};
use super::{Create, ProjectsState};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use serde_json::Value;

fn path(value: &str) -> &str {
    let value = value.trim();
    let trimmed = value.trim_end_matches('/');
    if !value.is_empty() && trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

pub(super) fn normalize(config: &mut Value) {
    if config["workspace"]["source"] == "local_path"
        && let Some(raw) = config["workspace"]["localPath"].as_str()
    {
        config["workspace"]["localPath"] = Value::String(path(raw).to_owned());
    }
}

fn key(config: &Value) -> Option<(&str, &str)> {
    let execution = &config["execution"];
    let workspace = &config["workspace"];
    if config["mode"] != "workspace"
        || execution["targetType"] != "local"
        || workspace["source"] != "local_path"
    {
        return None;
    }
    let device = execution["deviceId"].as_str()?;
    let local = path(workspace["localPath"].as_str()?);
    (!device.is_empty() && !local.is_empty()).then_some((device, local))
}

#[derive(FromMysqlRow)]
struct Candidate {
    id: i64,
    is_active: i8,
    config: Option<Json<Value>>,
}

fn matches(candidate: &Candidate, wanted: (&str, &str)) -> bool {
    let Some(Json(config)) = &candidate.config else {
        return false;
    };
    validate_project_config(config).is_ok_and(|stored| key(&dump_config(&stored)) == Some(wanted))
}

pub(super) async fn restore(
    state: &ProjectsState,
    tx: &mut impl MysqlTransaction,
    owner: i64,
    input: &Create,
) -> MysqlResult<Option<i64>> {
    if input.origin != "wework" {
        return Ok(None);
    }
    let Some(wanted) = key(&input.config) else {
        return Ok(None);
    };
    let rows:Vec<Candidate>=tx.fetch_all("SELECT projects.id, projects.is_active, projects.config FROM projects WHERE projects.user_id = ? AND projects.client_origin = 'wework' ORDER BY projects.id ASC FOR UPDATE",(owner,)).await?;
    let Some(row) = rows
        .into_iter()
        .filter(|r| matches(r, wanted))
        .min_by_key(|r| (r.is_active == 0, r.id))
    else {
        return Ok(None);
    };
    // Restore only unlinked, non-deleted tasks on the owner's authoritative
    // task tables. The base-table filter excludes migrated shard copies.
    for source in state.task_store.project_deletion_sources(owner) {
        let table = source.table;
        let filter = source
            .filter
            .map(|s| format!(" AND ({s})"))
            .unwrap_or_default();
        let sql = format!(
            "UPDATE {table} SET project_id = ?, updated_at = now() \
            WHERE {table}.user_id = ? AND {table}.client_origin = 'wework' \
            AND {table}.kind = 'Task' AND {table}.project_id = 0 AND {table}.is_active != 0 \
            AND CAST(JSON_UNQUOTE(JSON_EXTRACT({table}.json, '$.metadata.labels.projectId')) AS BINARY) = CAST(? AS BINARY){filter}"
        );
        tx.execute(sql, (row.id, owner, row.id.to_string())).await?;
    }
    if row.is_active == 0 {
        tx.execute("UPDATE projects SET is_active = 1, is_expanded = 1, updated_at = now() WHERE id = ? AND user_id = ? AND client_origin = 'wework'",(row.id,owner)).await?;
    }
    Ok(Some(row.id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn matching_preserves_root_and_device_identity() {
        assert_eq!(path(" /// "), "/");
        let mut config = json!({"mode":"workspace","execution":{"targetType":"local","deviceId":"d"},"workspace":{"source":"local_path","localPath":" /files/a/// "}});
        normalize(&mut config);
        assert_eq!(config["workspace"]["localPath"], "/files/a");
        assert_eq!(key(&config), Some(("d", "/files/a")));
        config["execution"]["targetType"] = json!("cloud");
        assert_eq!(key(&config), None);
    }
}
