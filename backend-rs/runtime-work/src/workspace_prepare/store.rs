// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{Error, Request, StatusCode, Value, json, python_str, python_truthy};
use crate::{
    json_compat::python_json_value,
    runtime_work_transcript::{device_workspace_kind_name, hex_sha256},
};
use brz_mysql::{FromMysqlRow, MysqlService, MysqlTransaction};
use chrono::NaiveDateTime;
use wegent_backend_persistence::{
    project_projection::PROJECT_COLUMNS, sql_support::quote_sql_literal,
};
use wegent_identity::user_reader::users_projection;

#[derive(FromMysqlRow)]
pub(super) struct Project {
    pub projects_name: String,
    pub projects_config: Option<Value>,
}

pub(super) async fn project(mysql: &MysqlService, user: i64, id: i64) -> Result<Project, Error> {
    let sql = format!(
        "SELECT {PROJECT_COLUMNS} \nFROM projects \nWHERE projects.id = {id} \
         AND projects.user_id = {user} AND projects.is_active = true \n LIMIT 1"
    );
    mysql
        .fetch_optional(sql, ())
        .await
        .map_err(|_| Error::unhandled())?
        .ok_or_else(|| Error::detail(StatusCode::NOT_FOUND, "Project not found"))
}

#[derive(FromMysqlRow)]
struct GitUser {
    users_git_info: Option<Value>,
}

pub(super) async fn identity(
    mysql: &MysqlService,
    user: i64,
    domain: Option<&str>,
) -> Result<Option<(String, String)>, Error> {
    let sql = format!(
        "SELECT {} \nFROM users \nWHERE users.id = {user} \n LIMIT 1",
        users_projection()
    );
    let row: Option<GitUser> = mysql
        .fetch_optional(sql, ())
        .await
        .map_err(|_| Error::unhandled())?;
    Ok(row
        .and_then(|r| r.users_git_info)
        .and_then(|v| git_identity(&v, domain)))
}

fn git_identity(value: &Value, domain: Option<&str>) -> Option<(String, String)> {
    let entries = value
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(value));
    let selected = domain
        .filter(|d| !d.is_empty())
        .and_then(|d| entries.iter().find(|v| v["git_domain"] == d))
        .or_else(|| entries.first())?;
    let name = selected["git_login"].as_str().filter(|s| !s.is_empty())?;
    let email = selected["git_email"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            python_truthy(&selected["git_id"]).then(|| {
                format!(
                    "{}+{name}@users.noreply.github.com",
                    python_str(&selected["git_id"])
                )
            })
        })?;
    Some((name.into(), email))
}

const SELECT: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, \
    kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
    kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at \nFROM kinds \n";

#[derive(FromMysqlRow)]
struct Mapping {
    kinds_id: i64,
    kinds_json: Value,
    kinds_is_active: i8,
    kinds_created_at: NaiveDateTime,
    kinds_updated_at: NaiveDateTime,
}

fn document(
    request: &Request,
    repo: Option<&str>,
    name: &str,
    hash: &str,
    status: &Value,
) -> Value {
    let status = status.as_object().cloned().unwrap_or_default();
    json!({"apiVersion":"agent.wecode.io/v1","kind":"DeviceWorkspace",
        "metadata":{"name":name,"namespace":"runtime-work"},
        "spec":{"projectId":request.project,"deviceId":request.device.trim(),"workspacePath":request.path,"workspacePathHash":hash,"repoUrl":repo,"repoRootFingerprint":null,"label":request.label},
        "status":status})
}

fn iso(date: NaiveDateTime) -> String {
    date.format(if date.and_utc().timestamp_subsec_micros() == 0 {
        "%Y-%m-%dT%H:%M:%S"
    } else {
        "%Y-%m-%dT%H:%M:%S%.6f"
    })
    .to_string()
}

pub(super) async fn save(
    mysql: &MysqlService,
    user: i64,
    request: &Request,
    repo: Option<&str>,
) -> Result<Value, Error> {
    let hash = hex_sha256(request.path.as_bytes());
    let name = device_workspace_kind_name(&request.device, &hash);
    let quoted = quote_sql_literal(&name);
    // Include inactive mappings so preparing the same directory can reactivate its row.
    let lookup = format!(
        "{SELECT}WHERE kinds.user_id = {user} AND kinds.kind = 'DeviceWorkspace' \
         AND kinds.namespace = 'runtime-work' AND kinds.name = {quoted} \n LIMIT 1"
    );
    let id = mysql.with_transaction(async |tx| {
        let old: Option<Mapping> = tx.fetch_optional(lookup, ()).await?;
        let status = old.as_ref().map_or(&Value::Null, |r| &r.kinds_json["status"]);
        let resource = document(request, repo, &name, &hash, status);
        let payload = quote_sql_literal(&python_json_value(&resource));
        if let Some(old) = old {
            let mut changes = Vec::new();
            if old.kinds_json != resource {
                changes.push(format!("json={payload}"));
            }
            if old.kinds_is_active == 0 {
                changes.push("is_active=true".into());
            }
            if !changes.is_empty() {
                let sql = format!(
                    "UPDATE kinds SET {}, updated_at=now() WHERE kinds.id = {}",
                    changes.join(", "), old.kinds_id
                );
                tx.execute(sql, ()).await?;
            }
            return Ok(old.kinds_id);
        }
        let sql = format!(
            "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
             VALUES ({user}, 'DeviceWorkspace', {quoted}, 'runtime-work', {payload}, true, now(), now())"
        );
        let result = tx.execute(sql, ()).await?;
        Ok(result.last_insert_id as i64)
    }).await.map_err(|_|Error::unhandled())?;
    let row: Option<Mapping> = mysql
        .fetch_optional(format!("{SELECT}WHERE kinds.id = {id}"), ())
        .await
        .map_err(|_| Error::unhandled())?;
    let row = row.ok_or_else(Error::unhandled)?;
    let spec = &row.kinds_json["spec"];
    Ok(json!({
        "id": row.kinds_id, "userId": user, "projectId": spec["projectId"],
        "deviceId": spec["deviceId"], "workspacePath": spec["workspacePath"],
        "repoUrl": spec["repoUrl"], "repoRootFingerprint": spec["repoRootFingerprint"],
        "label": spec["label"], "createdAt": iso(row.kinds_created_at),
        "updatedAt": iso(row.kinds_updated_at), "lastSeenAt": row.kinds_json["status"]["lastSeenAt"]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_prefers_domain_or_first_account() {
        let accounts = json!([{"git_login":"first","git_id":8},{"git_domain":"example.org","git_login":"second","git_email":"a@example.org"}]);
        assert_eq!(
            git_identity(&accounts, Some("example.org")).unwrap().0,
            "second"
        );
        assert_eq!(
            git_identity(&accounts, None).unwrap().1,
            "8+first@users.noreply.github.com"
        );
        assert!(git_identity(&json!({}), None).is_none());
    }
    #[test]
    fn mapping_keeps_status_and_resets_missing_fields() {
        let r = Request {
            device: " d ".into(),
            project: 4,
            path: "/tmp/work".into(),
            create: false,
            label: None,
        };
        let doc = document(&r, None, "mapping", "hash", &json!({"lastSeenAt":"time"}));
        assert_eq!(doc["spec"]["deviceId"], "d");
        assert_eq!(doc["status"]["lastSeenAt"], "time");
        assert_eq!(doc["spec"]["repoUrl"], Value::Null);
    }
}
