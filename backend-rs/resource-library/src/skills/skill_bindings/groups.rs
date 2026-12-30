// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::resource_library_listings::repository::quote_literal;
use serde_json::json;
use wegent_python_compat::json_compat::python_json_value;

#[derive(serde::Deserialize)]
struct Groups {
    group_names: Vec<String>,
}

fn normalized(groups: Vec<String>) -> Result<Vec<String>, FastApiError> {
    if !(1..=100).contains(&groups.len()) {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Expected 1 to 100 groups",
        ));
    }
    let mut names = Vec::new();
    for raw in groups {
        let name = raw.trim();
        if !name.is_empty() && !names.iter().any(|n| n == name) {
            names.push(name.to_owned());
        }
    }
    if names.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "At least one group is required",
        ));
    }
    Ok(names)
}

#[brz_http_server::post("/api/v1/kinds/skills/:skill_id/bindings/groups")]
async fn add_groups(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
    body: Groups,
) -> Result<Vec<BindingResponse>, FastApiError> {
    let groups = normalized(body.group_names)?;
    let uid = i64::from(user.id);
    for group in &groups {
        if !permitted(state, uid, group, "Developer").await? {
            return Err(FastApiError::detail(
                StatusCode::FORBIDDEN,
                "Developer role is required to add a group Skill",
            ));
        }
    }
    let skill = accessible_skill(state, uid, skill_id).await?;
    let ids = state
        .mysql
        .with_transaction(async |tx| {
            let mut ids = Vec::with_capacity(groups.len());
            for group in &groups {
                ids.push(upsert_group(tx, &skill, uid, group).await?);
            }
            Ok(ids)
        })
        .await
        .map_err(dependency_error)?;
    let mut result = Vec::new();
    for id in ids {
        let row: KindRow = state
            .mysql
            .fetch_one(
                format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id}"),
                (),
            )
            .await
            .map_err(dependency_error)?;
        result.push(to_response(
            id,
            row.kinds_created_at,
            row.kinds_updated_at,
            row.payload().ok_or_else(FastApiError::unhandled)?,
            skill_id,
        ));
    }
    Ok(result)
}

#[test]
fn cleans_names_in_first_seen_order_without_writing_an_empty_batch() {
    assert_eq!(
        normalized(vec![" b ".into(), "a".into(), "b".into()]).unwrap(),
        ["b", "a"]
    );
    assert!(normalized(vec!["  ".into()]).is_err());
    assert!(normalized(vec!["a".into(); 101]).is_err());
}

fn group_binding_query(group: &str, skill_id: i64, active_only: bool) -> String {
    let group = quote_literal(group);
    let active = if active_only {
        " AND kinds.is_active = true"
    } else {
        ""
    };
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = 'SkillBinding' AND kinds.namespace = {group} AND kinds.name = 'group-skill-{skill_id}'{active} \n LIMIT 1"
    )
}

/// Refreshing a binding replaces stale reference metadata even for an active row.
/// The caller owns the transaction, so a later failed group check rolls back the batch.
pub(crate) async fn upsert_group(
    tx: &mut impl MysqlTransaction,
    skill: &KindRow,
    uid: i64,
    group: &str,
) -> MysqlResult<i64> {
    let skill_id = skill.kinds_id;
    let name = format!("group-skill-{skill_id}");
    let document = json!({
        "apiVersion":"agent.wecode.io/v1", "kind":"SkillBinding",
        "metadata":{"name":name,"namespace":group},
        "spec":{
            "skillRef":{"skillId":skill_id,"name":skill.kinds_name,"namespace":skill.kinds_namespace,"isPublic":skill.kinds_user_id==0},
            "targetType":"group","targetId":group,"createdBy":uid,"exceptions":[],"forcePreload":false
        }
    });
    let row: Option<KindRow> = tx
        .fetch_optional(group_binding_query(group, skill_id, false), ())
        .await?;
    let payload = quote_literal(&python_json_value(&document)).replace('"', "\\\"");
    if let Some(row) = row {
        let restore = if row.kinds_is_active == 0 {
            ", is_active=1"
        } else {
            ""
        };
        tx.execute(
            format!(
                "UPDATE kinds SET json={payload}{restore}, updated_at=now() WHERE kinds.id = {}",
                row.kinds_id
            ),
            (),
        )
        .await?;
        Ok(row.kinds_id)
    } else {
        let namespace = quote_literal(group);
        let inserted = tx.execute(format!("INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES ({uid}, 'SkillBinding', '{name}', {namespace}, {payload}, 1, now(), now())"),()).await?;
        Ok(inserted.last_insert_id as i64)
    }
}

pub(crate) async fn remove_group(
    tx: &mut impl MysqlTransaction,
    skill_id: i64,
    group: &str,
) -> MysqlResult<()> {
    let row: Option<KindRow> = tx
        .fetch_optional(group_binding_query(group, skill_id, true), ())
        .await?;
    if let Some(row) = row {
        tx.execute(
            format!(
                "UPDATE kinds SET is_active=0, updated_at=now() WHERE kinds.id = {}",
                row.kinds_id
            ),
            (),
        )
        .await?;
    }
    Ok(())
}
