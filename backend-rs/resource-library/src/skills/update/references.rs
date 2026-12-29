// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Skill references in Ghost documents. Explicit IDs override legacy names.

use super::{db, git::literal, invalidate, invalidate_kind, manageable, owned};
use crate::auth::SessionUser;
use crate::resource_library_listings::repository::{KIND_COLUMNS, KindRow};
use crate::{ResourceLibraryState, http_compat::FastApiError};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde::Serialize;
use serde_json::{Value, json};
use wegent_python_compat::json_compat::python_json_value;

#[derive(FromMysqlRow)]
struct Ghost {
    kinds_id: i64,
    kinds_name: String,
    kinds_namespace: String,
    kinds_user_id: i64,
    kinds_json: Option<Json<Value>>,
}

#[derive(Serialize)]
struct Reference {
    id: i64,
    name: String,
    namespace: String,
}

#[derive(Serialize)]
struct References {
    skill_id: i64,
    skill_name: String,
    referenced_ghosts: Vec<Reference>,
}

#[derive(Serialize)]
struct Removal {
    removed_count: usize,
    affected_ghosts: Vec<String>,
}

const FIELDS: [(&str, &str); 2] = [
    ("skill_refs", "skills"),
    ("preload_skill_refs", "preload_skills"),
];

fn matches(spec: &Value, name: &str, id: i64) -> [bool; 2] {
    let explicit = FIELDS
        .iter()
        .any(|(refs, _)| spec[*refs].get(name).is_some());
    FIELDS.map(|(refs, names)| {
        if explicit {
            spec[refs][name]["skill_id"].as_i64() == Some(id)
        } else {
            spec[names]
                .as_array()
                .is_some_and(|a| a.iter().any(|n| n == name))
        }
    })
}

fn remove(doc: &mut Value, name: &str, id: i64) -> bool {
    let matched = matches(&doc["spec"], name, id);
    for ((refs, names), remove) in FIELDS.into_iter().zip(matched) {
        if !remove {
            continue;
        }
        let spec = &mut doc["spec"];
        if let Some(map) = spec.get_mut(refs).and_then(Value::as_object_mut) {
            map.shift_remove(name);
        }
        if let Some(list) = spec.get_mut(names).and_then(Value::as_array_mut) {
            list.retain(|n| n.is_string() && n != name);
        } else {
            spec[names] = json!([]);
        }
    }
    matched.contains(&true)
}

async fn candidates(
    state: &ResourceLibraryState,
    user: &SessionUser,
    id: i64,
    action: &str,
) -> Result<(KindRow, Vec<Ghost>), FastApiError> {
    let skill = manageable(
        state,
        id,
        i64::from(user.id),
        &user.role,
        &format!("You don't have permission to {action} this skill"),
    )
    .await?;
    let owner = skill.kinds_user_id;
    // The service also checks ownership after the management policy has run.
    owned(state, id, owner).await?;
    let predicate = if skill.kinds_namespace == "default" {
        format!("kinds.user_id = {owner}")
    } else {
        format!(
            "(kinds.namespace = {} OR kinds.user_id = {owner})",
            literal(&skill.kinds_namespace)
        )
    };
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Ghost' AND kinds.is_active = true AND {predicate}"
    );
    let ghosts = state.mysql.fetch_all(sql, ()).await.map_err(db)?;
    Ok((skill, ghosts))
}

fn references(skill_id: i64, skill_name: String, ghosts: Vec<Ghost>) -> References {
    let referenced_ghosts = ghosts
        .into_iter()
        .filter(|g| {
            g.kinds_json
                .as_ref()
                .is_some_and(|doc| matches(&doc.0["spec"], &skill_name, skill_id).contains(&true))
        })
        .map(|g| Reference {
            id: g.kinds_id,
            name: g.kinds_name,
            namespace: g.kinds_namespace,
        })
        .collect();
    References {
        skill_id,
        skill_name,
        referenced_ghosts,
    }
}

#[brz_http_server::get("/api/v1/kinds/skills/:skill_id/references")]
async fn get_references(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
) -> Result<References, FastApiError> {
    let (skill, ghosts) = candidates(state, &user, skill_id, "inspect references for").await?;
    Ok(references(skill_id, skill.kinds_name, ghosts))
}

fn ensure_deletable(refs: &References) -> Result<(), FastApiError> {
    let name = &refs.skill_name;
    if !refs.referenced_ghosts.is_empty() {
        return Err(FastApiError::json_body(
            StatusCode::BAD_REQUEST,
            json!({"detail":{
                "code":"SKILL_REFERENCED",
                "message":format!("Cannot delete Skill '{name}' because it is referenced by Ghosts"),
                "skill_name":name,"referenced_ghosts":refs.referenced_ghosts
            }}),
        ));
    }
    Ok(())
}

#[brz_http_server::delete("/api/v1/kinds/skills/:skill_id")]
async fn delete_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
) -> Result<Response, FastApiError> {
    let (skill, ghosts) = candidates(state, &user, skill_id, "delete").await?;
    let refs = references(skill_id, skill.kinds_name, ghosts);
    let name = &refs.skill_name;
    ensure_deletable(&refs)?;
    state
        .mysql
        .with_transaction(async |tx| {
            tx.execute(
                format!("DELETE FROM skill_binaries WHERE skill_binaries.kind_id = {skill_id}"),
                (),
            )
            .await?;
            tx.execute(
                format!(
                    "UPDATE kinds SET is_active=0, updated_at=now() WHERE kinds.id = {skill_id}"
                ),
                (),
            )
            .await?;
            invalidate(
                state,
                skill_id,
                skill.kinds_user_id,
                &skill.kinds_namespace,
                name,
            )
            .await;
            Ok(())
        })
        .await
        .map_err(db)?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

#[brz_http_server::post("/api/v1/kinds/skills/:skill_id/remove-references")]
async fn remove_references(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
) -> Result<Removal, FastApiError> {
    let (skill, mut ghosts) = candidates(state, &user, skill_id, "remove references from").await?;
    ghosts.retain_mut(|g| {
        g.kinds_json
            .as_mut()
            .is_some_and(|doc| remove(&mut doc.0, &skill.kinds_name, skill_id))
    });
    if !ghosts.is_empty() {
        state
            .mysql
            .with_transaction(async |tx| {
                // ORM flush orders UPDATEs by primary key, then triggers cache hooks.
                let mut updates: Vec<_> = ghosts.iter().collect();
                updates.sort_unstable_by_key(|g| g.kinds_id);
                for ghost in &updates {
                    if let Some(doc) = &ghost.kinds_json {
                        let payload = literal(&python_json_value(&doc.0));
                        let sql = format!(
                            "UPDATE kinds SET json={payload}, updated_at=now() WHERE kinds.id = {}",
                            ghost.kinds_id
                        );
                        tx.execute(sql, ()).await?;
                    }
                }
                for g in updates {
                    invalidate_kind(
                        state,
                        "Ghost",
                        g.kinds_id,
                        g.kinds_user_id,
                        &g.kinds_namespace,
                        &g.kinds_name,
                    )
                    .await;
                }
                Ok(())
            })
            .await
            .map_err(db)?;
    }
    Ok(Removal {
        removed_count: ghosts.len(),
        affected_ghosts: ghosts.into_iter().map(|g| g.kinds_name).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn referenced_skill_returns_structured_error_until_references_are_removed() {
        let ghost = Ghost {
            kinds_id: 5,
            kinds_user_id: 7,
            kinds_name: "team".into(),
            kinds_namespace: "default".into(),
            kinds_json: Some(Json(json!({"spec":{"skills":["demo"]}}))),
        };
        let refs = references(12, "demo".into(), vec![ghost]);
        let err = ensure_deletable(&refs).unwrap_err();
        assert_eq!(err.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            err.body_json(),
            json!({"detail":{
                "code":"SKILL_REFERENCED",
                "message":"Cannot delete Skill 'demo' because it is referenced by Ghosts",
                "skill_name":"demo",
                "referenced_ghosts":[{"id":5,"name":"team","namespace":"default"}]
            }})
        );
        assert!(ensure_deletable(&references(12, "demo".into(), vec![])).is_ok());
    }
    #[test]
    fn references_have_separate_routes() {
        let routes = crate::registered_routes();
        for entry in [
            ("/api/v1/kinds/skills/:skill_id", 1),
            ("/api/v1/kinds/skills/:skill_id/references", 2),
            ("/api/v1/kinds/skills/:skill_id/remove-references", 32),
        ] {
            assert!(routes.contains(&entry));
        }
    }
    #[test]
    fn ids_block_legacy_fallback_across_both_lists() {
        let mut doc = json!({"spec":{"skills":["a"],"preload_skills":["a","b"],"skill_refs":{"a":{"skill_id":5}}}});
        assert!(!remove(&mut doc, "a", 4));
        assert!(remove(&mut doc, "a", 5));
        assert_eq!(
            doc["spec"],
            json!({"skills":[],"preload_skills":["a","b"],"skill_refs":{}})
        );
    }
    #[test]
    fn strips_legacy_duplicates_and_keeps_unrelated_fields() {
        let mut doc =
            json!({"spec":{"skills":["a","a",3,"b"],"preload_skills":["a"],"extra":true}});
        assert!(remove(&mut doc, "a", 7));
        assert_eq!(
            doc["spec"],
            json!({"skills":["b"],"preload_skills":[],"extra":true})
        );
        assert!(!remove(&mut doc, "a", 7));
        assert!(!remove(&mut Value::Null, "a", 7));
    }
}
