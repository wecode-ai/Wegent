// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::resource_library_listings::repository::quote_literal;
use brz_mysql::{Json, MysqlRow};
use serde_json::json;
use wegent_python_compat::json_compat::python_json_value;

#[brz_http_server::post("/api/v1/kinds/skills/:skill_id/bindings/me")]
async fn add_my_default_skill_binding(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
) -> Result<BindingResponse, FastApiError> {
    let uid = i64::from(user.id);
    let skill = accessible_skill(state, uid, skill_id).await?;
    let id = state
        .mysql
        .with_transaction(async |tx| upsert_personal(tx, uid, &skill).await)
        .await
        .map_err(dependency_error)?;
    refreshed(state, id, skill_id).await
}

#[derive(serde::Deserialize)]
struct Settings {
    #[serde(default)]
    exceptions: Vec<ExceptionResponse>,
    force_preload: Option<bool>,
}

#[brz_http_server::patch("/api/v1/kinds/skills/:skill_id/bindings/me")]
async fn patch_personal(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
    body: Settings,
) -> Result<BindingResponse, FastApiError> {
    let uid = i64::from(user.id);
    if body.exceptions.len() > 200
        || body.exceptions.iter().any(|e| {
            !matches!(e.kind.as_str(), "mode" | "agent" | "project")
                || !(1..=128).contains(&e.value.chars().count())
        })
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid skill binding exceptions",
        ));
    }
    accessible_skill(state, uid, skill_id).await?;
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {uid} AND kinds.kind = 'SkillBinding' AND kinds.namespace = 'default' AND kinds.name = 'user-{uid}-skill-{skill_id}' AND kinds.is_active = true LIMIT 1"
    );
    let row: MysqlRow = state
        .mysql
        .fetch_optional(query, ())
        .await
        .map_err(dependency_error)?
        .ok_or_else(|| FastApiError::not_found("Skill binding not found"))?;
    let id: i64 = row.get_at(0).map_err(dependency_error)?;
    let Json(mut doc): Json<serde_json::Value> = row.get_at(5).map_err(dependency_error)?;
    let mut normalized: Vec<ExceptionResponse> = Vec::new();
    for mut entry in body.exceptions {
        entry.value = entry.value.trim().to_owned();
        if !entry.value.is_empty()
            && !normalized
                .iter()
                .any(|e| e.kind == entry.kind && e.value == entry.value)
        {
            normalized.push(entry);
        }
    }
    if !doc.is_object() || doc.get("spec").is_some_and(|v| !v.is_object()) {
        return Err(FastApiError::internal());
    }
    doc["spec"]["exceptions"] = json!(normalized);
    if let Some(preload) = body.force_preload {
        doc["spec"]["forcePreload"] = json!(preload);
    }
    let payload = quote_literal(&python_json_value(&doc));
    state
        .mysql
        .with_transaction(async |tx| {
            tx.execute(
                format!("UPDATE kinds SET json={payload}, updated_at=now() WHERE kinds.id = {id}"),
                (),
            )
            .await?;
            Ok(())
        })
        .await
        .map_err(dependency_error)?;
    refreshed(state, id, skill_id).await
}

async fn refreshed(
    state: &ResourceLibraryState,
    id: i64,
    skill_id: i64,
) -> Result<BindingResponse, FastApiError> {
    let row: MysqlRow = state.mysql.fetch_one(format!(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, kinds.json, \
         kinds.is_active, kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = {id}"
    ), ()).await.map_err(dependency_error)?;
    let stored: Json<KindPayload> = row.get_at(5).map_err(dependency_error)?;
    Ok(to_response(
        id,
        row.get_at(7).map_err(dependency_error)?,
        row.get_at(8).map_err(dependency_error)?,
        &stored.0,
        skill_id,
    ))
}

pub(crate) async fn upsert_personal(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    skill: &KindRow,
) -> MysqlResult<i64> {
    let skill_id = skill.kinds_id;
    let name = format!("user-{uid}-skill-{skill_id}");
    let document = json!({
        "apiVersion": "agent.wecode.io/v1",
        "kind": "SkillBinding",
        "metadata": {"name":name,"namespace":"default"},
        "spec": {
            "skillRef":{"skillId":skill_id,"name":skill.kinds_name,
                        "namespace":skill.kinds_namespace,"isPublic":skill.kinds_user_id==0},
            "targetType":"user","targetId":format!("user:{uid}"),"createdBy":uid,
            "exceptions":[],"forcePreload":false
        }
    });
    let payload = quote_literal(&python_json_value(&document));
    // Inactive bindings must be restored under the original id.
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {uid} AND kinds.kind = 'SkillBinding' \
             AND kinds.namespace = 'default' AND kinds.name = '{name}' LIMIT 1"
    );
    let previous: Option<KindRow> = tx.fetch_optional(query, ()).await?;
    if let Some(row) = previous {
        tx.execute(
            update_sql(row.kinds_id, row.kinds_is_active != 0, &payload),
            (),
        )
        .await?;
        Ok(row.kinds_id)
    } else {
        let result = tx.execute(format!(
                "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
                 VALUES ({uid}, 'SkillBinding', '{name}', 'default', {payload}, 1, now(), now())"
            ), ()).await?;
        Ok(result.last_insert_id as i64)
    }
}

fn update_sql(id: i64, active: bool, payload: &str) -> String {
    let restore = if active { "" } else { ", is_active=1" };
    format!("UPDATE kinds SET json={payload}{restore}, updated_at=now() WHERE kinds.id = {id}")
}

#[test]
fn personal_binding_is_registered_and_reuses_existing_rows() {
    assert!(
        crate::registered_routes()
            .contains(&("/api/v1/kinds/skills/:skill_id/bindings/me", 1 << 5))
    );
    assert!(
        update_sql(7, false, "'{}'").contains("is_active=1, updated_at=now() WHERE kinds.id = 7")
    );
    assert!(!update_sql(7, true, "'{}'").contains("is_active"));
}
