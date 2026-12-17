use super::*;
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit},
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

fn cipher(secret: &str) -> Api<Aes256Gcm> {
    if secret.is_empty() {
        return Err(denied());
    }
    let mut key = Sha256::new();
    key.update(b"project-workbench-distribution/");
    key.update(secret);
    Ok(Aes256Gcm::new(&key.finalize()))
}
pub(super) fn invitation(secret: &str, project: i64) -> Api<String> {
    let mut bytes = [0u8; 12];
    getrandom::getrandom(&mut bytes).map_err(|_| invalid())?;
    let sealed = cipher(secret)?
        .encrypt(Nonce::from_slice(&bytes), project.to_be_bytes().as_slice())
        .map_err(|_| invalid())?;
    Ok(URL_SAFE_NO_PAD.encode([bytes.as_slice(), &sealed].concat()))
}
fn invited(secret: &str, token: &str) -> Api<i64> {
    let bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| invalid())?;
    if bytes.len() != 36 {
        return Err(invalid());
    }
    let raw = cipher(secret)?
        .decrypt(Nonce::from_slice(&bytes[..12]), &bytes[12..])
        .map_err(|_| denied())?;
    Ok(i64::from_be_bytes(raw.try_into().map_err(|_| invalid())?))
}

use base64::Engine;
use brz_mysql::MysqlResult;
use std::collections::HashSet;
fn reject(reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: reason.to_owned(),
    }
}
fn stale() -> MysqlError {
    reject("wb_conflict")
}
fn bad() -> MysqlError {
    reject("wb_invalid")
}
fn unauthorized() -> MysqlError {
    reject("wb_denied")
}
fn required<'a>(v: &'a Value, k: &str) -> MysqlResult<&'a str> {
    field(v, k, 128).map_err(|_| bad())
}
#[derive(FromMysqlRow)]
struct Id {
    id: i64,
}
#[derive(FromMysqlRow)]
struct Current {
    app_id: i64,
    release_id: String,
    previous_release_id: Option<String>,
    config: Json<Value>,
    previous_config: Option<Json<Value>>,
}
#[derive(FromMysqlRow)]
struct Version {
    app_id: i64,
    manifest: Json<Value>,
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/workbenches",group=project_coordination)]
async fn edit_workbenches(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let m = member(state, parse_project_id(project_id)?, user.0.id).await?;
    if !m.manage() {
        return Err(denied());
    }
    if body["action"] == "generate" {
        return generate::draft(&body).await;
    }
    if body["action"] == "preview" {
        return preview::prepare(state, user.0.id, Some(m.project), body).await;
    }
    if body["action"] == "create" {
        return create_for_project(state, &m, body).await;
    }
    let minimal = body["minimal"] == true;
    let installed = body["installedOnly"] == true;
    let id = mutate(state, &user, Some(&m), body).await?;
    if minimal {
        return Ok(json!({"ok": true,"id":id}));
    }
    let query = if installed {
        catalog::Query::installed()
    } else {
        catalog::Query::default()
    };
    listing(state, &m, &query).await
}

#[brz_http_server::post("/api/v1/smart-apps/project-releases", group=project_coordination)]
async fn edit_project_releases(
    #[inject(state)] state: &ProjectState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    if body["action"] == "preview" {
        return preview::prepare(state, user.0.id, None, body).await;
    }
    let id = mutate(state, &user, None, body).await?;
    Ok(json!({"ok":true,"id":id}))
}

// The author surface has no implied project. Only an invitation can select
// a grant recipient. An invitation never authorizes installation or reads.
fn target_project(
    secret: &str,
    action: &str,
    project: Option<i64>,
    body: &Value,
) -> Api<Option<i64>> {
    match (action, body.get("targetProjectId")) {
        ("grant" | "revoke", Some(v)) => {
            Ok(Some(invited(secret, v.as_str().ok_or_else(invalid)?)?))
        }
        ("grant" | "revoke", None) if project.is_none() => Err(invalid()),
        ("publish" | "withdraw", None) => Ok(project),
        (_, None) if project.is_some() => Ok(project),
        _ => Err(invalid()),
    }
}
async fn mutate(
    state: &ProjectState,
    actor: &SessionUser,
    member: Option<&Member>,
    body: Value,
) -> Api<String> {
    let user = actor.0.id;
    let platform_admin = actor.0.role == "admin";
    let (body, scan) = if body["action"] == "publish" && enabled() {
        let (input, report) = scan::inspect(body).await?;
        (input, Some(report))
    } else {
        (body, None)
    };
    let body = &body;
    let action = field(body, "action", 40)?;
    if !enabled() && !matches!(action, "revoke" | "withdraw") {
        return Err(missing());
    }
    let project = target_project(&state.jwt_key, action, member.map(|m| m.project), body)?;
    let id = state
        .mysql
        .with_transaction(async |tx| {
            let target = match action {
                "withdraw" => withdraw(tx, user, platform_admin, body).await?,
                "publish" => publish(tx, user, body, scan.as_ref().ok_or_else(bad)?).await?,
                "grant" | "revoke" => {
                    grant(tx, user, project.ok_or_else(bad)?, body, action == "grant").await?
                }
                _ => {
                    let m = member.ok_or_else(unauthorized)?;
                    match action {
                        "purge" => purge(tx, m, body).await?,
                        "default" | "reorder" => preference(tx, m.project, body, action).await?,
                        "install" | "restore" | "upgrade" | "configure" | "disable" | "enable"
                        | "rollback" | "archive" => install(tx, m.project, body, action).await?,
                        _ => return Err(bad()),
                    }
                }
            };
            // Zero is reserved for author-level events with no target project.
            tx.execute(
                AUDIT,
                (project.unwrap_or_default(), user, action, target.as_str()),
            )
            .await?;
            Ok(target)
        })
        .await
        .map_err(db)?;
    if action == "withdraw" {
        invalidation::invalidate_release(state, &id).await;
    } else if !matches!(action, "publish" | "default")
        && let Some(id) = project
    {
        invalidate_project(state, id).await;
    }
    Ok(id)
}
async fn withdraw(
    tx: &mut impl MysqlTransaction,
    user: i32,
    platform_admin: bool,
    b: &Value,
) -> MysqlResult<String> {
    let app = required(b, "appId")?.parse::<i64>().map_err(|_| bad())?;
    if !platform_admin {
        check_owner(tx, user, app).await?;
    }
    let release = required(b, "releaseId")?;
    let changed=tx.execute("UPDATE loop_items SET status='withdrawn',path=NULL WHERE resource_type='wb_release' AND id=? AND CAST(metadata->>'$.app' AS SIGNED)=? AND status='passed'",(release,app)).await?;
    if changed.rows_affected != 1 {
        return Err(stale());
    }
    tx.execute("UPDATE loop_items i JOIN loop_items p ON p.storage_prefix=CONCAT('wb:p:',i.parent_id)
        SET p.name=NULL WHERE i.cloud_project_id IS NULL AND i.path=? AND i.resource_type='wb_install'
        AND p.resource_type='wb_preference' AND p.name=i.id",(release,)).await?;
    Ok(release.to_owned())
}
async fn purge(tx: &mut impl MysqlTransaction, m: &Member, b: &Value) -> MysqlResult<String> {
    if b["confirm"] != true {
        return Err(bad());
    }
    let id = required(b, "installationId")?;
    let revision = b["revision"].as_i64().ok_or_else(bad)?;
    let removed=tx.execute("DELETE FROM loop_items WHERE resource_type='wb_archive' AND parent_id=CONCAT(?) AND id=? AND version=?",(m.project,id,revision)).await?;
    if removed.rows_affected != 1 {
        return Err(stale());
    }
    // Installation children are removed atomically by the parent_id foreign key.
    Ok(id.to_owned())
}
async fn check_owner(tx: &mut impl MysqlTransaction, user: i32, app: i64) -> MysqlResult<()> {
    let row: Option<Id> = tx
        .fetch_optional(
            "SELECT id FROM smart_apps WHERE id=? AND owner_user_id=? FOR UPDATE",
            (app, user),
        )
        .await?;
    row.ok_or_else(unauthorized)?;
    Ok(())
}
pub(super) async fn grant(
    tx: &mut impl MysqlTransaction,
    user: i32,
    project: i64,
    b: &Value,
    enabled: bool,
) -> MysqlResult<String> {
    let app = required(b, "appId")?.parse::<i64>().map_err(|_| bad())?;
    check_owner(tx, user, app).await?;
    tx.execute(
        "INSERT INTO loop_items
         (resource_type,description,created_at,updated_at,id,parent_id,name,status,storage_prefix,path)
         VALUES ('wb_grant','',NOW(),NOW(),UUID(),?,?,IF(?,'enabled','disabled'),CONCAT('wb:g:',parent_id,':',name),
            IF(status='enabled',CONCAT('wb:g:',parent_id,':',LPAD(name,20,'0')),NULL))
          ON DUPLICATE KEY UPDATE status=VALUES(status),path=VALUES(path),version=version+1",
        (project,app,enabled),
    ).await?;
    if !enabled {
        tx.execute(
            "UPDATE loop_items p JOIN loop_items i ON p.name=i.id SET p.name=NULL
          WHERE p.resource_type='wb_preference' AND p.storage_prefix=CONCAT('wb:p:',?)
          AND i.resource_type='wb_install' AND CAST(i.metadata->>'$.app' AS SIGNED)=?",
            (project, app),
        )
        .await?;
    }
    Ok(app.to_string())
}

fn valid_capabilities(value: &Value, required: bool) -> bool {
    value.as_array().is_some_and(|caps| {
        caps.len() <= 128
            && caps.iter().all(|cap| {
                cap.as_str().is_some_and(|name| {
                    !name.is_empty()
                        && name.len() <= 128
                        && (!required || sessions::supported(name))
                })
            })
    })
}

fn valid_settings_schema(schema: &Value) -> bool {
    let properties = &schema["properties"];
    schema["type"] == "object"
        && schema.get("properties").is_none_or(|value| {
            value.as_object().is_some_and(|map| {
                map.values().all(|property| {
                    matches!(
                        property["type"].as_str(),
                        Some("string" | "number" | "integer" | "boolean")
                    )
                })
            })
        })
        && schema.get("required").is_none_or(|value| {
            value.as_array().is_some_and(|keys| {
                keys.iter().all(|key| {
                    key.as_str()
                        .is_some_and(|key| properties.get(key).is_some())
                })
            })
        })
}

pub(super) fn validate(manifest: &Value, files: &Value) -> MysqlResult<()> {
    let version = required(manifest, "version")?;
    let entry = field(manifest, "entry", 255).map_err(|_| bad())?;
    let files = files.as_object().ok_or_else(bad)?;
    if manifest.to_string().len() > 65536
        || !valid_capabilities(&manifest["required"], true)
        || !manifest
            .get("optional")
            .is_none_or(|caps| valid_capabilities(caps, false))
        || !manifest
            .get("settingsSchema")
            .is_none_or(valid_settings_schema)
        || manifest
            .get("dataSchemaVersion")
            .is_some_and(|v| v.as_u64().is_none_or(|n| n == 0))
        || manifest["surface"] != "project"
        || manifest["runtime"] != "web"
        || manifest["schemaVersion"] != 1
        || manifest["protocolMajor"] != 1
        || version.len() > 64
        || !version
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
        || !entry.ends_with(".html")
        || !files.contains_key(entry)
        || files.len() > 512
        || files
            .values()
            .map(|v| v.as_str().map_or(0, str::len))
            .sum::<usize>()
            > 8 * 1024 * 1024
        || files.keys().any(|path| assets::mime(path).is_none())
    {
        return Err(bad());
    }
    if !durable::valid_manifest(manifest) {
        return Err(bad());
    }
    if let Some(panel) = manifest.get("issuePanel") {
        field(panel, "title", 128).map_err(|_| bad())?;
        if !["ui.issuePanel", "issues.read"].iter().all(|cap| {
            ["required", "optional"].iter().any(|group| {
                manifest[*group]
                    .as_array()
                    .is_some_and(|caps| caps.iter().any(|c| c == *cap))
            })
        }) {
            return Err(bad());
        }
    }
    Ok(())
}

// Project creation must never grant an existing same-name application's other releases.
async fn create_for_project(state: &ProjectState, m: &Member, body: Value) -> Api<Value> {
    if !enabled() {
        return Err(missing());
    }
    if body.get("appId").is_some() || body.get("targetProjectId").is_some() {
        return Err(invalid());
    }
    let name = field(&body, "name", 100)?.trim().to_owned();
    if name.is_empty() {
        return Err(invalid());
    }
    let (body, scan) = scan::inspect(body).await?;
    let (id, app) = state.mysql.with_transaction(async |tx| {
        let app = tx.execute(
            "INSERT INTO smart_apps(owner_user_id,name,display_name,status,visibility) VALUES (?,?,?,'draft','private')",
            (m.user,name.as_str(),name.as_str()),
        ).await.map_err(|e| if e.is_duplicate_key() { stale() } else { e })?.last_insert_id as i64;
        let release = store_release(tx,app,&body,&scan).await?;
        let identity = json!({"appId":app.to_string()});
        let app_id = grant(tx,m.user,m.project,&identity,true).await?;
        tx.execute(
            "INSERT INTO loop_items
             (resource_type,description,created_at,updated_at,id,project_space,user_id,kind,name)
             VALUES ('wb_audit','',NOW(),NOW(),UUID(),?,?,'publish',?),('wb_audit','',NOW(),NOW(),UUID(),?,?,'grant',?)",
            (m.project,m.user,release.as_str(),m.project,m.user,app_id.as_str()),
        ).await?;
        Ok((release,app_id))
    }).await.map_err(db)?;
    invalidate_project(state, m.project).await;
    Ok(json!({"id":id,"appId":app}))
}

async fn publish(
    tx: &mut impl MysqlTransaction,
    user: i32,
    b: &Value,
    scan: &scan::Scan,
) -> MysqlResult<String> {
    let app = if b.get("appId").is_some() {
        required(b, "appId")?.parse::<i64>().map_err(|_| bad())?
    } else {
        let name = field(b, "name", 100).map_err(|_| bad())?;
        tx.execute("INSERT INTO smart_apps(owner_user_id,name,display_name,status,visibility) VALUES (?,?,?,'draft','private') ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)",(user,name,name)).await?.last_insert_id as i64
    };
    check_owner(tx, user, app).await?;
    store_release(tx, app, b, scan).await
}

pub(super) async fn store_release(
    tx: &mut impl MysqlTransaction,
    app: i64,
    b: &Value,
    scan: &scan::Scan,
) -> MysqlResult<String> {
    let manifest = &b["manifest"];
    let id = fresh_id();
    let files = b["files"].as_object().ok_or_else(bad)?;
    let mut values = Vec::with_capacity(files.len() * 3);
    for (path, value) in files {
        let encoded = value.as_str().ok_or_else(bad)?;
        values.extend([id.as_str(), path.as_str(), encoded]);
    }
    let version = required(manifest, "version")?;
    // The unique storage key reserves a version even after withdrawal.
    tx.execute(
        "INSERT INTO loop_items
         (resource_type,description,created_at,updated_at,id,metadata,name,sha256,status,storage_prefix,path)
         VALUES ('wb_release','',NOW(),NOW(),?,JSON_OBJECT('app',CAST(? AS SIGNED),
             'manifest',CAST(? AS JSON),'report',CAST(? AS JSON)),?,?,'passed',
             CONCAT('wb:r:',metadata->>'$.app',':',HEX(name)),storage_prefix)",
        (id.as_str(),app,scan.manifest.as_str(),scan.report.to_string(),version,scan.digest.as_str()),
    ).await.map_err(|err|if err.is_duplicate_key(){stale()}else{err})?;
    tx.execute(
        format!(
            "INSERT INTO loop_items(id,resource_type,description,created_at,updated_at,parent_id,relative_path,metadata,storage_prefix) VALUES {}",
            vec!["(UUID(),'wb_asset','',NOW(),NOW(),?,?,JSON_OBJECT('content',?),CONCAT('wb:f:',parent_id,':',SHA2(relative_path,256)))"; files.len()].join(",")
        ),
        values,
    )
    .await?;
    Ok(id)
}

pub(super) async fn preference(
    tx: &mut impl MysqlTransaction,
    project: i64,
    b: &Value,
    action: &str,
) -> MysqlResult<String> {
    if action == "default" {
        let id = b["installationId"].as_str();
        if let Some(id) = id {
            let found: Option<Id> = tx
                .fetch_optional(
                    format!(
                        "SELECT CAST(i.parent_id AS SIGNED) AS id {ACTIVE}
                         WHERE i.parent_id=CONCAT(?) AND i.id=? FOR UPDATE"
                    ),
                    (project, id),
                )
                .await?;
            found.ok_or_else(stale)?;
        }
        tx.execute("INSERT INTO loop_items(resource_type,description,created_at,updated_at,id,parent_id,name,storage_prefix) VALUES ('wb_preference','',NOW(),NOW(),UUID(),?,?,CONCAT('wb:p:',parent_id)) ON DUPLICATE KEY UPDATE name=VALUES(name)",(project,id)).await?;
        return Ok(id.unwrap_or_default().to_owned());
    }
    let id = required(b, "installationId")?;
    let revision = b["revision"].as_i64().ok_or_else(bad)?;
    let current:Id=tx.fetch_optional("SELECT CAST(sort_order AS SIGNED) AS id FROM loop_items WHERE parent_id=CONCAT(?) AND id=? AND resource_type='wb_install' AND version=? FOR UPDATE",(project,id,revision)).await?.ok_or_else(stale)?;
    let (cmp, order) = match required(b, "direction")? {
        "up" => ("<", "DESC"),
        "down" => (">", "ASC"),
        _ => return Err(bad()),
    };
    let slot:Id=tx.fetch_optional(format!("SELECT CAST(sort_order AS SIGNED) AS id FROM loop_items FORCE INDEX(idx_loop_items_parent_type) WHERE parent_id=CONCAT(?) AND resource_type='wb_install' AND sort_order {cmp} ? ORDER BY sort_order {order} LIMIT 1 FOR UPDATE"),(project,current.id)).await?.ok_or_else(stale)?;
    let changed = tx
        .execute(
            "UPDATE loop_items SET sort_order=IF(sort_order=?, ?, ?), version=version+1
      WHERE parent_id=CONCAT(?) AND resource_type='wb_install' AND sort_order IN (?,?)",
            (slot.id, current.id, slot.id, project, slot.id, current.id),
        )
        .await?;
    if changed.rows_affected != 2 {
        return Err(stale());
    }
    Ok(id.to_owned())
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !matches!(
            s.to_ascii_lowercase().as_str(),
            "__proto__"
                | "prototype"
                | "constructor"
                | "password"
                | "token"
                | "secret"
                | "authorization"
                | "apikey"
                | "api_key"
                | "api-key"
                | "api.key"
        )
        && !["sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"]
            .iter()
            .any(|prefix| s.starts_with(prefix))
        && !(s.starts_with("eyJ") && s.contains('.'))
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
fn binding(key: &str, value: &Value, input: &Value) -> bool {
    let approved = |cap: &str| {
        input["approved"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|a| a == cap))
    };
    match key {
        "agentIds" => {
            approved("agents.invoke")
                && value.as_array().is_some_and(|arr| {
                    arr.len() <= 128
                        && arr.iter().all(|v| {
                            v.as_str()
                                .is_some_and(|id| id.len() <= 64 && identifier(id))
                        })
                })
        }
        "connectors" => {
            approved("connectors.invoke")
                && value.as_object().is_some_and(|map| {
                    map.len() <= 64
                        && map.iter().all(|(slug, ops)| {
                            identifier(slug)
                                && ops.as_object().is_some_and(|entries| {
                                    entries.len() <= 128
                                        && entries.iter().all(|(alias, tool)| {
                                            identifier(alias)
                                                && tool.as_str().is_some_and(identifier)
                                        })
                                })
                        })
                })
        }
        _ => false,
    }
}
fn config(input: &Value, manifest: &Value) -> MysqlResult<Value> {
    let name = required(input, "name")?;
    let mut settings = input["settings"].clone();
    if settings.is_null() {
        settings = json!({})
    }
    if !settings.is_object() {
        return Err(bad());
    }
    let schema = &manifest["settingsSchema"];
    for key in schema["required"].as_array().into_iter().flatten() {
        if settings.get(key.as_str().ok_or_else(bad)?).is_none() {
            return Err(bad());
        }
    }
    for (k, v) in settings.as_object().unwrap() {
        if matches!(k.as_str(), "connectors" | "agentIds") {
            if !binding(k, v, input) {
                return Err(bad());
            }
            continue;
        }
        let valid = match schema["properties"][k]["type"].as_str() {
            Some("string") => v.is_string(),
            Some("number") => v.is_number(),
            Some("integer") => v.is_i64(),
            Some("boolean") => v.is_boolean(),
            Some("object") => v.is_object(),
            Some("array") => v.is_array(),
            None => schema["additionalProperties"] != false,
            _ => false,
        };
        if !valid {
            return Err(bad());
        }
    }
    let required = manifest["required"].as_array().into_iter().flatten();
    let all: HashSet<_> = required
        .clone()
        .chain(manifest["optional"].as_array().into_iter().flatten())
        .collect();
    let approved: Vec<_> = input["approved"].as_array().into_iter().flatten().collect();
    if approved
        .iter()
        .any(|c| !all.contains(c) || !c.as_str().is_some_and(sessions::supported))
    {
        return Err(bad());
    }
    for c in required {
        if !approved.contains(&c) {
            return Err(unauthorized());
        }
    }
    Ok(json!({"name":name,"settings":settings,"approved":approved}))
}
async fn next_position(tx: &mut impl MysqlTransaction, project: i64) -> MysqlResult<i64> {
    let last:Option<Id>=tx.fetch_optional(
        "SELECT CAST(sort_order AS SIGNED) AS id FROM loop_items FORCE INDEX(idx_loop_items_parent_type)
         WHERE parent_id=CONCAT(?) AND resource_type='wb_install' ORDER BY sort_order DESC LIMIT 1 FOR UPDATE",
        (project,)
    ).await?;
    Ok(last.map_or(1, |slot| slot.id + 1))
}

pub(super) async fn install(
    tx: &mut impl MysqlTransaction,
    project: i64,
    b: &Value,
    action: &str,
) -> MysqlResult<String> {
    let id = if action == "install" {
        fresh_id()
    } else {
        required(b, "installationId")?.to_owned()
    };
    let previous: Option<Current> = if action == "install" {
        None
    } else {
        let revision = b["revision"].as_i64().ok_or_else(bad)?;
        let current = tx.fetch_optional(
            "SELECT CAST(metadata->>'$.app' AS SIGNED) AS app_id,
                    path COLLATE utf8mb4_unicode_ci AS release_id,
                    (metadata->>'$.previousRelease') COLLATE utf8mb4_unicode_ci AS previous_release_id,
                    metadata->'$.config' AS config,metadata->'$.previousConfig' AS previous_config
             FROM loop_items WHERE parent_id=CONCAT(?) AND id=?
             AND resource_type=IF(?,'wb_archive','wb_install') AND version=? FOR UPDATE",
            (project,id.as_str(),action=="restore",revision),
        ).await?;
        Some(current.ok_or_else(stale)?)
    };
    if matches!(action, "archive" | "disable") {
        tx.execute("UPDATE loop_items SET status='disabled',resource_type=IF(?,'wb_archive','wb_install'),version=version+1 WHERE resource_type='wb_install' AND id=?",(action=="archive",id.as_str())).await?;
        tx.execute("UPDATE loop_items SET name=NULL WHERE resource_type='wb_preference' AND storage_prefix=CONCAT('wb:p:',?) AND name=?",(project,id.as_str())).await?;
        return Ok(id);
    }
    let (release, input) = match (action, &previous) {
        ("rollback", Some(old)) => (
            old.previous_release_id.as_deref().ok_or_else(stale)?,
            &old.previous_config.as_ref().ok_or_else(stale)?.0,
        ),
        ("enable" | "restore", Some(old)) => (old.release_id.as_str(), &old.config.0),
        ("configure", Some(old)) => (old.release_id.as_str(), b),
        _ => (required(b, "releaseId")?, b),
    };
    let version:Version=tx.fetch_optional(
        "SELECT CAST(r.metadata->>'$.app' AS SIGNED) AS app_id,r.metadata->'$.manifest' AS manifest
         FROM loop_items r JOIN loop_items g ON g.resource_type='wb_grant'
           AND g.storage_prefix=CONCAT('wb:g:',?,':',r.metadata->>'$.app')
         WHERE r.id=? AND r.resource_type='wb_release' AND r.status='passed' AND g.status='enabled' FOR UPDATE",
        (project,release),
    ).await?.ok_or_else(unauthorized)?;
    let cfg = config(input, &version.manifest.0)?.to_string();
    if previous
        .as_ref()
        .is_some_and(|old| old.app_id != version.app_id)
    {
        return Err(unauthorized());
    }
    match (action, previous.as_ref()) {
        ("upgrade" | "rollback", Some(old)) => {
            let source: Version = tx.fetch_optional(
                "SELECT CAST(metadata->>'$.app' AS SIGNED) AS app_id,metadata->'$.manifest' AS manifest
                 FROM loop_items WHERE resource_type='wb_release' AND id=?",
                (old.release_id.as_str(),),
            ).await?.ok_or_else(stale)?;
            let schema = |v: &Value| v["dataSchemaVersion"].as_u64().unwrap_or(1);
            if schema(&source.manifest.0) != schema(&version.manifest.0) {
                return Err(stale());
            }
            tx.execute(
                "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.previousRelease',path,
                    '$.previousConfig',metadata->'$.config','$.config',CAST(? AS JSON)),
                    path=?,version=version+1 WHERE resource_type='wb_install' AND id=?",
                (cfg, release, id.as_str()),
            )
            .await?;
        }
        ("restore", _) => {
            let position = next_position(tx, project).await?;
            tx.execute(
                "UPDATE loop_items SET resource_type='wb_install',sort_order=?,version=version+1
                 WHERE resource_type='wb_archive' AND id=?",
                (position, id.as_str()),
            )
            .await?;
        }
        ("install", _) => {
            let position = next_position(tx, project).await?;
            tx.execute(
                "INSERT INTO loop_items
                 (resource_type,description,created_at,updated_at,id,parent_id,metadata,path,sort_order,status)
                 VALUES ('wb_install','',NOW(),NOW(),?,?,JSON_OBJECT('app',CAST(? AS SIGNED),
                         'config',CAST(? AS JSON)),?,?,'enabled')",
                (id.as_str(),project,version.app_id,cfg,release,position),
            ).await?;
        }
        _ => {
            tx.execute(
                "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.config',CAST(? AS JSON)),
                 status=IF(?,'enabled',status),version=version+1 WHERE resource_type='wb_install' AND id=?",
                (cfg,action=="enable",id.as_str()),
            ).await?;
        }
    }
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn author_needs_invitation_and_cannot_manage_target_project() {
        let invite = invitation("issuer", 52).unwrap();
        let body = json!({"targetProjectId":invite});
        assert_eq!(
            target_project("issuer", "grant", None, &body).unwrap(),
            Some(52)
        );
        assert!(target_project("issuer", "revoke", None, &json!({})).is_err());
        assert!(target_project("issuer", "install", None, &body).is_err());
        assert!(target_project("issuer", "default", None, &json!({})).is_err());
        assert_eq!(
            target_project("issuer", "publish", None, &json!({})).unwrap(),
            None
        );
        assert_eq!(
            target_project("issuer", "install", Some(42), &json!({})).unwrap(),
            Some(42)
        );
    }
    #[test]
    fn only_matching_invitation_issuer_can_resolve_target() {
        let token = invitation("issuer", 1001).unwrap();
        assert_eq!(invited("issuer", &token).unwrap(), 1001);
        assert!(invited("other", &token).is_err());
        assert!(invited("issuer", "1001").is_err());
    }
    #[test]
    fn binding_requires_exact_capability_and_public_identifiers() {
        let manifest = json!({"required":["connectors.invoke"],"settingsSchema":{"type":"object","additionalProperties":false}});
        let mut input = json!({"name":"app","settings":{"connectors":{"orders":{"get":"orders_read"}}},"approved":[]});
        assert!(config(&input, &manifest).is_err());
        input["approved"] = json!(["connectors.invoke"]);
        assert!(config(&input, &manifest).is_ok());
        input["settings"]["connectors"]["orders"]["get"] = json!("sk-placeholder");
        assert!(config(&input, &manifest).is_err());
    }
    #[test]
    fn unknown_project_capabilities_cannot_be_required_or_approved() {
        let mut manifest = json!({"schemaVersion":1,"protocolMajor":1,"surface":"project","runtime":"web","version":"1.0.0","entry":"dist/index.html","required":["device.exec"]});
        let files = json!({"dist/index.html":"YWJj"});
        assert!(validate(&manifest, &files).is_err());
        manifest["required"] = json!(["project.context"]);
        manifest["optional"] = json!(["device.exec"]);
        assert!(validate(&manifest, &files).is_ok());
        assert!(
            config(
                &json!({"name":"app","approved":["project.context","device.exec"]}),
                &manifest
            )
            .is_err()
        );
        assert!(
            config(
                &json!({"name":"app","approved":["project.context"]}),
                &manifest
            )
            .is_ok()
        );
    }
    #[test]
    fn cannot_approve_an_undeclared_capability() {
        let manifest = json!({"required":["data.read"]});
        let input = json!({"name":"example","approved":["data.write"]});
        assert!(config(&input, &manifest).is_err());
    }
}
