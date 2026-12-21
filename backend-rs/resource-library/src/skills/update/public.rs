// SPDX-License-Identifier: Apache-2.0
//! System-owned skills. Package storage is shared with personal uploads.
use super::{
    FastApiError, KIND_COLUMNS, KindRow, Package, ResourceLibraryState, bad, db, git::literal,
    source, store, upload,
};
use crate::{
    admin_public_shells::require_admin,
    auth::SessionUser,
    resource_library_listings::service::update_publication::validate_tags,
    skills::{
        auth::SkillDownloadUser, skill_options::catalog::PublicSkill, skills_api::percent_encode,
    },
};
use brz_http_server::{Binary, HttpResponse, Multipart, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_python_compat::json_compat::python_json_value;

fn lookup(id: i64, active: bool) -> String {
    let active = if active {
        " AND kinds.is_active = true"
    } else {
        ""
    };
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = 'Skill' AND kinds.id = {id}{active} LIMIT 1"
    )
}

pub(super) async fn detail(state: &ResourceLibraryState, id: i64) -> Result<Value, FastApiError> {
    let row: PublicSkill = state
        .mysql
        .fetch_optional(lookup(id, true), ())
        .await
        .map_err(db)?
        .ok_or_else(|| FastApiError::not_found("Skill not found"))?;
    Ok(row.detail())
}

#[derive(Deserialize, Serialize)]
struct Patch {
    description: Option<String>,
    prompt: Option<String>,
    version: Option<Value>,
    author: Option<String>,
    tags: Option<Vec<String>>,
    visible: Option<bool>,
}
impl Patch {
    fn apply(self, doc: &mut Value) -> Result<(), FastApiError> {
        let fields = serde_json::to_value(self).map_err(|_| FastApiError::internal())?;
        if doc["spec"].is_null() {
            doc["spec"] = json!({});
        }
        let spec = doc["spec"]
            .as_object_mut()
            .ok_or_else(FastApiError::unhandled)?;
        for (key, v) in fields.as_object().unwrap() {
            if v.is_null() {
                continue;
            }
            let value = if key == "version" && !v.is_string() {
                Value::String(wegent_python_compat::json_compat::python_str(v))
            } else {
                v.clone()
            };
            spec.insert(key.clone(), value);
        }
        Ok(())
    }
}
#[derive(FromMysqlRow)]
struct PublicDocument {
    kinds_namespace: String,
    kinds_name: String,
    kinds_json: Json<Value>,
}

// The ORM evicts the kind and both indexes on flush, before commit.
async fn write_public_skill(
    state: &ResourceLibraryState,
    skill_id: i64,
    namespace: &str,
    name: &str,
    query: String,
) -> Result<(), FastApiError> {
    state
        .mysql
        .with_transaction(async |tx| {
            tx.execute(query, ()).await?;
            super::invalidate(state, skill_id, 0, namespace, name).await;
            Ok(())
        })
        .await
        .map_err(db)
}

#[brz_http_server::put("/api/v1/kinds/skills/public/:skill_id")]
async fn edit_public_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
    body: Patch,
) -> Result<Value, FastApiError> {
    require_admin(&user.0)?;
    let row: PublicDocument = state
        .mysql
        .fetch_optional(lookup(skill_id, true), ())
        .await
        .map_err(db)?
        .ok_or_else(|| FastApiError::not_found("Skill not found"))?;
    let mut doc = row.kinds_json.0;
    let original = doc.clone();
    body.apply(&mut doc)?;
    if doc != original {
        let payload = literal(&python_json_value(&doc));
        write_public_skill(
            state,
            skill_id,
            &row.kinds_namespace,
            &row.kinds_name,
            format!(
                "UPDATE kinds SET json={payload}, updated_at=now() WHERE kinds.id = {skill_id}"
            ),
        )
        .await?;
    }
    // SQLAlchemy refresh reloads the unlabelled columns by primary key.
    let query = format!(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = {skill_id}"
    );
    let row = state.mysql.fetch_one(query, ()).await.map_err(db)?;
    Ok(PublicSkill::refreshed(row).map_err(db)?.detail())
}

#[brz_http_server::delete("/api/v1/kinds/skills/public/:skill_id")]
async fn delete_public_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
) -> Result<Response, FastApiError> {
    require_admin(&user.0)?;
    let row: KindRow = state
        .mysql
        .fetch_optional(lookup(skill_id, false), ())
        .await
        .map_err(db)?
        .ok_or_else(|| FastApiError::not_found("Skill not found"))?;
    write_public_skill(
        state,
        skill_id,
        &row.kinds_namespace,
        &row.kinds_name,
        format!("DELETE FROM kinds WHERE kinds.id = {skill_id}"),
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

fn parse_tags(raw: &str) -> Result<Vec<String>, FastApiError> {
    let values: Value =
        serde_json::from_str(raw).map_err(|_| bad("Marketplace tags must be a JSON array"))?;
    let strings: Vec<String> = serde_json::from_value(values)
        .map_err(|_| bad("Marketplace tags must be a JSON array of strings"))?;
    let mut tags = Vec::new();
    for item in strings {
        let tag = item.trim();
        if !tag.is_empty() && !tags.iter().any(|s| s == tag) {
            tags.push(tag.to_owned());
        }
    }
    Ok(tags)
}
pub(super) async fn tags(
    state: &ResourceLibraryState,
    form: &Multipart,
) -> Result<Vec<String>, FastApiError> {
    let tags = parse_tags(
        form.get("marketplace_tags")
            .and_then(|f| f.text().ok())
            .filter(|s| !s.is_empty())
            .unwrap_or("[]"),
    )?;
    validate_tags(&state.mysql, &tags, &[], true).await?;
    Ok(tags)
}

#[brz_http_server::post("/api/v1/kinds/skills/public/upload")]
async fn create_public_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    form: Multipart,
) -> Result<HttpResponse<Value>, FastApiError> {
    require_admin(&user.0)?;
    upload::create(state, 0, form, Some(user)).await
}

#[brz_http_server::put("/api/v1/kinds/skills/public/:skill_id/upload")]
async fn replace_public_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
    form: Multipart,
) -> Result<Value, FastApiError> {
    require_admin(&user.0)?;
    let file = form.get("file").ok_or_else(|| {
        FastApiError::request_validation(
            json!([{"type":"missing","loc":["body","file"],"msg":"Field required","input":null}]),
        )
    })?;
    let skill = active_public_skill(state, skill_id).await?;
    let filename = file
        .filename
        .as_deref()
        .filter(|f| f.ends_with(".zip"))
        .ok_or_else(|| bad("File must be a ZIP package (.zip)"))?;
    let doc = store(
        state,
        skill_id,
        &skill,
        filename,
        Package::Upload(&file.bytes),
        source(&form)?,
        None,
    )
    .await?;
    let spec = &doc["spec"];
    Ok(
        json!({"id":skill_id,"name":skill.kinds_name,"namespace":skill.kinds_namespace,"description":spec["description"],"prompt":spec["prompt"],"version":spec["version"],"author":spec["author"],"tags":spec["tags"],"bindShells":spec["bindShells"],"is_active":true,"is_public":true,"created_at":null,"updated_at":null}),
    )
}

async fn active_public_skill(
    state: &ResourceLibraryState,
    skill_id: i64,
) -> Result<KindRow, FastApiError> {
    active_by_id(state, skill_id)
        .await?
        .ok_or_else(|| FastApiError::not_found("Public skill not found"))
}
async fn active_by_id(
    state: &ResourceLibraryState,
    skill_id: i64,
) -> Result<Option<KindRow>, FastApiError> {
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {skill_id} AND kinds.user_id = 0 AND kinds.kind = 'Skill' AND kinds.is_active = true LIMIT 1"
    );
    state.mysql.fetch_optional(query, ()).await.map_err(db)
}
#[derive(brz_mysql::FromMysqlRow)]
struct Archive {
    skill_binaries_binary_data: Option<Vec<u8>>,
}

#[brz_http_server::get("/api/v1/kinds/skills/public/:skill_id/download")]
async fn public_download(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SkillDownloadUser,
    skill_id: i64,
) -> Result<HttpResponse<Binary>, FastApiError> {
    if !user.is_admin() && !user.runtime_download {
        return Err(FastApiError::forbidden(
            "System skills cannot be downloaded by individual users",
        ));
    }
    let skill = active_public_skill(state, skill_id).await?;
    // The binary service independently verifies ownership before reading bytes.
    let missing = || FastApiError::not_found("Public skill binary not found");
    active_by_id(state, skill_id).await?.ok_or_else(missing)?;
    let row: Option<Archive> = state
        .mysql
        .fetch_optional(super::BINARY_SELECT, (skill_id,))
        .await
        .map_err(db)?;
    let data = row
        .and_then(|r| r.skill_binaries_binary_data)
        .filter(|b| !b.is_empty())
        .ok_or_else(missing)?;
    let name = percent_encode(&format!("{}.zip", skill.kinds_name));
    HttpResponse::new(Binary::new(data))
        .header("content-type", "application/zip")
        .and_then(|r| {
            r.header(
                "content-disposition",
                &format!("attachment; filename*=UTF-8''{name}"),
            )
        })
        .map_err(|_| FastApiError::internal())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_routes() {
        let routes = crate::registered_routes();
        for (suffix, method) in [
            (":skill_id", 1),
            (":skill_id", 64),
            ("upload", 32),
            (":skill_id/upload", 64),
            (":skill_id/download", 2),
        ] {
            let path = format!("/api/v1/kinds/skills/public/{suffix}");
            assert!(
                routes.iter().any(|(p, m)| *p == path && m & method != 0),
                "{path}"
            );
        }
    }
    #[test]
    fn public_patch_keeps_unset_and_unknown_fields() {
        let mut doc = json!({"spec":{"author":"a","capability":{"tags":["x"]}}});
        let patch: Patch = serde_json::from_value(
            json!({"author":null,"version":2.5,"visible":false,"tags":[],"source":"ignored"}),
        )
        .unwrap();
        patch.apply(&mut doc).unwrap();
        assert_eq!(
            doc,
            json!({"spec":{"author":"a","capability":{"tags":["x"]},"visible":false,"version":"2.5","tags":[]}})
        );
    }
    #[test]
    fn tags_follow_catalog_order_of_first_occurrence() {
        assert_eq!(parse_tags(r#"[" b ","a","b",""]"#).unwrap(), ["b", "a"]);
        for raw in ["x", "{}", "[3]"] {
            assert!(parse_tags(raw).is_err());
        }
    }
    #[test]
    fn only_delete_can_address_inactive_public_skills() {
        assert!(!lookup(3, false).contains("AND kinds.is_active"));
        assert!(lookup(3, true).contains("AND kinds.is_active = true"));
    }
}
