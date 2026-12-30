// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Reserve a task id without creating an executable task or workspace.
use crate::TaskMutationsState;
use brz_http_server::StatusCode;
use brz_mysql::MysqlTransaction;
use serde_json::json;
use wegent_http_compat::FastApiError;
use wegent_identity::auth::SessionUser;
use wegent_task_store::sql_support::quote_sql_literal as quote;

#[derive(serde::Serialize)]
struct Placeholder {
    task_id: i64,
}

fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Unable to allocate task ID: Failed to allocate task ID",
    )
}

fn document(name: &str, sharded: bool) -> String {
    let mut value = json!({"kind":"Placeholder","metadata":{"name":name,"namespace":"default"}});
    if !sharded {
        value["spec"] = json!({});
        value["status"] = json!({"state":"Reserved"});
    }
    wegent_python_compat::py_json::python_dumps(&value)
}

#[brz_http_server::post("/api/tasks")]
async fn reserve_task_id(
    #[inject(state)] state: &TaskMutationsState,
    #[auth] user: SessionUser,
) -> Result<Placeholder, FastApiError> {
    let task_id = reserve_placeholder(
        &state.views.mysql,
        state.views.task_store.as_ref(),
        i64::from(user.id),
    )
    .await?;
    Ok(Placeholder { task_id })
}

pub async fn reserve_placeholder(
    mysql: &brz_mysql::MysqlService,
    task_store: &dyn wegent_task_store::task_store::TaskStore,
    owner: i64,
) -> Result<i64, FastApiError> {
    for _ in 0..3 {
        let allocation = task_store
            .reserve_placeholder(owner)
            .await
            .map_err(|_| unavailable())?;
        let suffix = wegent_socket_events::socketio_emit::uuid4_hex();
        let name = format!("temp-placeholder-{suffix}");
        let payload = quote(&document(&name, allocation.is_some()));
        let name = quote(&name);
        let sql = if let Some((table, id)) = &allocation {
            format!(
                "INSERT INTO {table} (id, user_id, kind, name, namespace, json, is_active, created_at, updated_at, project_id, client_origin, is_group_chat) VALUES ({id}, {owner}, 'Placeholder', {name}, 'default', {payload}, 0, now(), now(), 0, 'frontend', 0)"
            )
        } else {
            let created = chrono::Local::now();
            let now = created.format("%Y-%m-%d %H:%M:%S%.6f");
            format!(
                "INSERT INTO tasks (user_id, kind, name, namespace, json, is_active, created_at, updated_at, project_id, is_group_chat) VALUES ({owner}, 'Placeholder', {name}, 'default', {payload}, false, '{now}', '{now}', 0, false)"
            )
        };
        let result = mysql
            .with_transaction(async |tx| {
                let inserted = tx.execute(sql, ()).await?;
                let id = allocation
                    .as_ref()
                    .map_or(inserted.last_insert_id as i64, |(_, id)| *id);
                if id <= 0 {
                    return Err(brz_mysql::MysqlError::InvalidQuery {
                        reason: "Failed to allocate task ID".into(),
                    });
                }
                Ok(id)
            })
            .await;
        match result {
            Ok(task_id) => return Ok(task_id),
            Err(e) if allocation.is_some() && e.database_code() == Some(1062) => continue,
            Err(e) => {
                tracing::error!(%e,"task placeholder insertion failed");
                return Err(FastApiError::detail(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Unable to allocate task ID: Failed to allocate task ID",
                ));
            }
        }
    }
    Err(unavailable())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn placeholder_keeps_storage_specific_shape() {
        for sharded in [false, true] {
            let value: serde_json::Value =
                serde_json::from_str(&document("temp-placeholder-id", sharded)).unwrap();
            assert_eq!(value["kind"], "Placeholder");
            assert_eq!(
                value["metadata"],
                json!({"name":"temp-placeholder-id","namespace":"default"})
            );
            assert_eq!(value.get("spec").is_none(), sharded);
            if sharded {
                assert!(value.get("status").is_none());
            } else {
                assert_eq!(value["status"]["state"], "Reserved");
            }
        }
    }
}
