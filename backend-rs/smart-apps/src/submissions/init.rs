// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Validate package metadata and create the draft and submission atomically.
use super::*;
mod validation;
use semver::Version;
use serde_json::Map;
use wegent_python_compat::json_compat::python_json_value;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Init {
    smart_app_id: Option<i64>,
    name: String,
    display_name: String,
    version: String,
    filename: String,
    sha256: String,
    size_bytes: i64,
    summary: String,
    tags: Vec<String>,
    #[serde(default)]
    description_md: String,
    #[serde(default)]
    release_notes: String,
    #[serde(default)]
    extensions: Map<String, Value>,
    #[serde(default)]
    release_extensions: Map<String, Value>,
    scope: Option<String>,
    #[serde(default)]
    targets: Vec<Value>,
    icon_data_url: Option<String>,
    screenshot_data_urls: Option<Vec<String>>,
}
fn validate_extensions(map: &mut Map<String, Value>) -> Result<(), FastApiError> {
    if !map.is_empty() {
        map.entry("schemaVersion").or_insert(json!(1));
    }
    if serde_json::to_vec(map).map_err(db)?.len() > 65536 {
        return Err(invalid("extensions must not exceed 65536 bytes"));
    }
    Ok(())
}
impl Init {
    fn validate(&mut self) -> Result<(), FastApiError> {
        if self.sha256.len() != 64 || !self.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid("sha256 must be hexadecimal"));
        }
        if self.filename.contains(['/', '\\', '\0'])
            || matches!(self.filename.as_str(), "." | "..")
            || !(1..=50 * 1024 * 1024).contains(&self.size_bytes)
        {
            return Err(invalid("Invalid Smart app package"));
        }
        Version::parse(&self.version).map_err(|_| invalid("version must be SemVer"))?;
        validate_extensions(&mut self.extensions)?;
        validate_extensions(&mut self.release_extensions)?;
        Ok(())
    }
}
async fn tags(state: &SmartAppsState, requested: &[String]) -> Result<Vec<String>, FastApiError> {
    let query = format!(
        "SELECT {} FROM system_configs WHERE system_configs.config_key = 'marketplace_tags' LIMIT 1",
        columns(
            "system_configs",
            "id config_key config_value version updated_by created_at updated_at",
            true
        )
    );
    let row: Option<MysqlRow> = state.mysql.fetch_optional(query, ()).await.map_err(db)?;
    let config = match row {
        Some(row) => row.get_at::<Json<Value>>(2).map_err(db)?.0,
        None => {
            json!({"items":(["product_design","technical_development","marketing_operations","content_creation","data_analysis","sales_customer_service","human_resources","finance","legal_security","daily_work"].into_iter().map(|id|json!({"id":id})).collect::<Vec<_>>())})
        }
    };
    // `validate_resource_tags`: trim, drop blanks and duplicates, then reject
    // an empty result, unknown ids, and disabled ids as `HTTPException(400)`.
    let mut result = Vec::new();
    for tag in requested {
        let tag = tag.trim();
        if tag.is_empty() || result.iter().any(|t| t == tag) {
            continue;
        }
        result.push(tag.to_owned());
    }
    if result.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "At least one marketplace tag is required",
        ));
    }
    let items = config["items"].as_array();
    let unknown: Vec<&str> = result
        .iter()
        .map(String::as_str)
        .filter(|tag| {
            !items.is_some_and(|items| items.iter().any(|v| v["id"].as_str() == Some(tag)))
        })
        .collect();
    if !unknown.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Unknown marketplace tags: {}", unknown.join(", ")),
        ));
    }
    let disabled: Vec<&str> = result
        .iter()
        .map(String::as_str)
        .filter(|tag| {
            items.is_some_and(|items| {
                items
                    .iter()
                    .any(|v| v["id"].as_str() == Some(tag) && v["enabled"] == false)
            })
        })
        .collect();
    if !disabled.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!(
                "Disabled marketplace tags cannot be selected: {}",
                disabled.join(", ")
            ),
        ));
    }
    Ok(result)
}

async fn grants(state: &SmartAppsState, id: i64) -> Result<Vec<Value>, FastApiError> {
    let fields = "id resource_type resource_id entity_type entity_id entity_display_name user_id role status invited_by_user_id share_link_id reviewed_by_user_id reviewed_at copied_resource_id requested_at created_at updated_at";
    let query = format!(
        "SELECT {} FROM resource_members WHERE resource_members.resource_type IN ('SmartApp', 'SMART_APP') AND resource_members.resource_id = {id} AND resource_members.status IN ('approved', 'APPROVED')",
        columns("resource_members", fields, true)
    );
    let rows: Vec<MysqlRow> = state.mysql.fetch_all(query, ()).await.map_err(db)?;
    let mut targets = vec![];
    for row in rows {
        let kind: String = row.get_at(3).map_err(db)?;
        let entity: String = row.get_at(4).map_err(db)?;
        let name: String = row.get_at(5).map_err(db)?;
        targets.push(json!({"entityType":kind,"entityId":entity,"displayName":name}));
    }
    if targets.is_empty() {
        return Err(invalid("Restricted sharing requires at least one target"));
    }
    Ok(targets)
}

pub(super) async fn newer(
    state: &SmartAppsState,
    id: i64,
    version: &str,
) -> Result<(), FastApiError> {
    let candidate = Version::parse(version).map_err(|_| invalid("version must be SemVer"))?;
    let releases:Vec<MysqlRow>=state.mysql.fetch_all(format!("SELECT smart_app_releases.id AS smart_app_releases_id, smart_app_releases.version AS smart_app_releases_version FROM smart_app_releases WHERE smart_app_releases.smart_app_id = {id}"),()).await.map_err(db)?;
    let mut older = false;
    for row in releases {
        let existing: String = row.get_at(1).map_err(db)?;
        if version == existing {
            return Err(conflict("Smart app version already exists"));
        }
        let other = Version::parse(&existing)
            .map_err(|_| conflict("Stored Smart app release version is not SemVer"))?;
        older |= !candidate.cmp_precedence(&other).is_gt();
    }
    if older {
        return Err(conflict("Smart app version must be newer than latest"));
    }
    Ok(())
}

#[brz_http_server::post("/api/smart-apps/submissions/init")]
async fn initialize(
    #[inject(state)] state: &SmartAppsState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    // FastAPI binds the pydantic model before the endpoint. A malformed body
    // is a `RequestValidationError`, rendered by the app's 422 handler.
    let mut request: Init = if body.is_object() {
        let mut body = body;
        validation::fields(&mut body)?;
        serde_json::from_value(body).map_err(|error| {
            FastApiError::request_validation([serde_json::json!({
                "type": "value_error",
                "loc": ["body"],
                "msg": error.to_string(),
                "input": serde_json::Value::Null,
            })])
        })?
    } else {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type": "model_attributes_type",
            "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from",
            "input": body,
        })]));
    };
    request.validate()?;
    let uid = i64::from(user.id);
    let tags = tags(state, &request.tags).await?;
    let app: Option<MysqlRow> = match request.smart_app_id {
        Some(id) => state
            .mysql
            .fetch_optional(format!("{SMART_APP_SELECT}smart_apps.id = {id}"), ())
            .await
            .map_err(db)?,
        None => state
            .mysql
            .fetch_optional(
                format!(
                    "{SMART_APP_SELECT}smart_apps.owner_user_id = ? AND smart_apps.name = ? LIMIT 1"
                ),
                (uid, request.name.as_str()),
            )
            .await
            .map_err(db)?,
    };
    let missing = || FastApiError::not_found("Owned Smart app not found");
    let (existing, scope) = if let Some(app) = app {
        if app.get_at::<i64>(1).map_err(db)? != uid
            || app.get_at::<String>(6).map_err(db)? != "user"
        {
            return Err(missing());
        }
        if app.get_at::<String>(2).map_err(db)? != request.name {
            return Err(conflict("Smart app name cannot change"));
        }
        if request.icon_data_url.is_none() && app.get_at::<String>(10).map_err(db)?.is_empty() {
            return Err(invalid("Smart app icon is required"));
        }
        (
            Some(app.get_at::<i64>(0).map_err(db)?),
            request
                .scope
                .unwrap_or(app.get_at::<String>(7).map_err(db)?),
        )
    } else {
        if request.smart_app_id.is_some() {
            return Err(missing());
        }
        (
            None,
            request
                .scope
                .ok_or_else(|| invalid("Sharing scope is required"))?,
        )
    };
    let targets = if scope != "restricted" {
        vec![]
    } else if request.targets.is_empty() {
        grants(
            state,
            existing.ok_or_else(|| invalid("Restricted sharing requires at least one target"))?,
        )
        .await?
    } else {
        targets::normalize(state, uid, &request.targets).await?
    };
    if let Some(app_id) = existing {
        newer(state, app_id, &request.version).await?;
        let pending:Option<MysqlRow>=state.mysql.fetch_optional("SELECT smart_app_submissions.id AS smart_app_submissions_id FROM smart_app_submissions WHERE smart_app_submissions.smart_app_id = ? AND smart_app_submissions.version = ? AND smart_app_submissions.status IN ('uploading', 'scanning') LIMIT 1",(app_id,request.version.as_str())).await.map_err(db)?;
        if pending.is_some() {
            return Err(conflict("Smart app version is uploading"));
        }
    }
    let nonce = wegent_identity::wework_auth_tokens::uuid4_hex()
        .unwrap_or_default()
        .replace('-', "");
    if nonce.len() != 32 {
        return Err(FastApiError::internal());
    }
    let prefix = format!("smart-apps/staging/{uid}/{nonce}");
    let key = format!("{prefix}/{}", request.filename);
    let mut meta = json!({"filename":request.filename,"summary":request.summary,"descriptionMd":request.description_md,"tags":tags,"releaseNotes":request.release_notes,"extensions":request.extensions,"releaseExtensions":request.release_extensions,"scope":scope,"targets":targets});
    let mut staged = vec![];
    let saved:Result<(i64,i64),FastApiError>=async {
    assets::prepare(&prefix,request.icon_data_url.as_deref(),request.screenshot_data_urls.as_deref(),&mut meta,&mut staged).await?;
    let metadata=python_json_value(&meta);
    let draft=if existing.is_none(){
        Some((chrono::Local::now().naive_local(),chrono::Local::now().naive_local()))
    }else{None};
    let created = chrono::Local::now()
        .naive_local();
    let updated = chrono::Local::now()
        .naive_local();
    let digest = request.sha256.to_ascii_lowercase();
    state.mysql.with_transaction(async |tx|{
        let app_id=if let Some(id)=existing{id}else{
           let insert="INSERT INTO smart_apps (owner_user_id, name, display_name, summary, description_md, source_type, visibility, status, tags_json, icon_storage_key, screenshots_json, extensions_json, latest_release_id, featured_rank, is_listed, created_at, updated_at, published_at) VALUES (?, ?, ?, '', '', 'user', 'restricted', 'draft', '[]', '', '[]', '{}', 0, 0, 1, ?, ?, '1970-01-01 00:00:00')";
           let (first,last)=draft.ok_or(brz_mysql::MysqlError::InvalidQuery{reason:"Missing draft timestamps".to_owned()})?;
           tx.execute(insert,(uid,request.name.as_str(),request.display_name.as_str(),first,last)).await?.last_insert_id as i64
        };
        let sql="INSERT INTO smart_app_submissions (smart_app_id, owner_user_id, version, status, staging_storage_key, sha256, size_bytes, metadata_json, error_message, created_at, updated_at) VALUES (?, ?, ?, 'uploading', ?, ?, ?, ?, '', ?, ?)";
        let result=tx.execute(sql,(app_id,uid,request.version.as_str(),key.as_str(),digest.as_str(),request.size_bytes,metadata.as_str(),created,updated)).await?;
        Ok((app_id,result.last_insert_id as i64))
    }).await.map_err(db)
    }.await;
    let (app_id, id) = match saved {
        Ok(ids) => ids,
        Err(error) => {
            if !staged.is_empty()
                && let Ok(storage) = wegent_storage::plugin_package::Storage::new()
            {
                for key in staged {
                    let _ = storage.delete(&key).await;
                }
            }
            return Err(error);
        }
    };
    let query = format!("{SMART_APP_SELECT}smart_apps.id = {app_id}");
    let _: MysqlRow = state
        .mysql
        .fetch_one(
            format!(
                "SELECT {} FROM smart_app_submissions WHERE smart_app_submissions.id = {id}",
                columns("smart_app_submissions", FIELDS, false)
            ),
            (),
        )
        .await
        .map_err(db)?;
    let (url, expires) = marketplace_upload::issue_upload(Marketplace::SmartApp, id, uid).await?;
    let _: MysqlRow = state.mysql.fetch_one(query, ()).await.map_err(db)?;
    Ok(json!({"submissionId":id,"smartAppId":app_id,"uploadUrl":url,"expiresAt":expires}))
}
