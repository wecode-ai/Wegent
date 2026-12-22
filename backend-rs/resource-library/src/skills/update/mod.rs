// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
mod git;
mod package;
mod public;
mod references;
mod upload;
use brz_redis::Redis;

use super::{auth::Publisher, skill_options::permitted};
use crate::{
    ResourceLibraryState,
    http_compat::FastApiError,
    resource_library_listings::repository::{KIND_COLUMNS, KindRow},
};
use brz_http_server::{Multipart, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_python_compat::json_compat::python_json_value;

fn bad(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, message)
}
fn db(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error,"skill update failed");
    FastApiError::unhandled()
}

fn source(form: &Multipart) -> Result<Value, FastApiError> {
    let text = |name: &str| {
        form.get(name)
            .and_then(|f| std::str::from_utf8(&f.bytes).ok())
            .filter(|s| !s.is_empty())
    };
    match text("source_type").unwrap_or("upload") {
        "upload" => Ok(json!({"type":"upload"})),
        "marketplace" => {
            let (Some(provider), Some(skill), Some(original)) = (
                text("source_provider_key"),
                text("source_skill_key"),
                text("source_original_skill_key"),
            ) else {
                return Err(bad(
                    "Marketplace source requires provider_key, skill_key, and original_skill_key",
                ));
            };
            Ok(
                json!({"type":"marketplace","provider_key":provider,"skill_key":skill,"original_skill_key":original,"imported_at":wegent_python_compat::py_json::utc_isoformat(chrono::Utc::now())}),
            )
        }
        _ => Err(bad("Unsupported skill source type")),
    }
}

#[derive(FromMysqlRow)]
struct Document {
    kinds_json: Json<Value>,
}

#[brz_http_server::put("/api/v1/kinds/skills/:skill_id")]
async fn update_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] publisher: Publisher,
    skill_id: i64,
    form: Multipart,
) -> Result<Value, FastApiError> {
    let file = form.get("file").ok_or_else(|| {
        FastApiError::request_validation(
            json!([{"type":"missing","loc":["body","file"],"msg":"Field required"}]),
        )
    })?;
    let filename = file
        .filename
        .as_deref()
        .filter(|s| s.ends_with(".zip"))
        .ok_or_else(|| bad("File must be a ZIP package (.zip)"))?;
    let skill = manageable(
        state,
        skill_id,
        i64::from(publisher.0.id),
        &publisher.0.role,
        "Not authorized to update this skill",
    )
    .await?;
    let owner = skill.kinds_user_id;
    let name = &skill.kinds_name;
    let ns = &skill.kinds_namespace;
    let doc = store(
        state,
        (&skill).into(),
        filename,
        Package::Upload(&file.bytes),
        source(&form)?,
        None,
    )
    .await?;
    Ok(skill_response(doc, name, ns, skill_id, owner))
}

fn skill_response(mut doc: Value, name: &str, ns: &str, skill_id: i64, owner: i64) -> Value {
    let size = doc["status"]["fileSize"].clone();
    let hash = doc["status"]["fileHash"].clone();
    let mut spec = doc["spec"].take();
    if let Some(fields) = spec.as_object_mut() {
        fields.shift_remove("preload");
    }
    if spec.get("visible").is_none() {
        spec["visible"] = json!(true)
    }
    if spec.get("capability").is_none() {
        spec["capability"] = Value::Null
    }
    for key in [
        "repo_url",
        "skill_path",
        "provider_key",
        "skill_key",
        "original_skill_key",
        "imported_at",
    ] {
        if spec["source"].get(key).is_none() {
            spec["source"][key] = Value::Null
        }
    }
    json!({"apiVersion":doc.get("apiVersion").and_then(Value::as_str).unwrap_or("agent.wecode.io/v1"),"kind":"Skill","metadata":{"name":name,"namespace":ns,"displayName":null,"labels":{"id":skill_id.to_string(),"user_id":owner.to_string()}},"spec":spec,"status":{"state":doc["status"]["state"].as_str().unwrap_or("Available"),"message":doc["status"]["message"],"fileSize":size,"fileHash":hash}})
}

struct SkillUpdate<'a> {
    state: &'a ResourceLibraryState,
    skill_id: i64,
    owner: i64,
    name: &'a str,
    ns: &'a str,
    payload: &'a str,
    bytes: &'a [u8],
    size: i64,
    hash: &'a str,
    filename: &'a str,
}

impl SkillUpdate<'_> {
    async fn write(self, tx: &mut impl MysqlTransaction) -> brz_mysql::MysqlResult<()> {
        let Self {
            state,
            skill_id,
            owner,
            name,
            ns,
            payload,
            bytes,
            size,
            hash,
            filename,
        } = self;

        let binary: Option<git::Previous> = tx.fetch_optional(BINARY_SELECT, (skill_id,)).await?;
        tx.execute(
            "UPDATE kinds SET json=?, updated_at=now() WHERE kinds.id = ?",
            (payload, skill_id),
        )
        .await?;
        invalidate(state, skill_id, owner, ns, name).await;
        git::write_binary(tx, binary, skill_id, bytes, size, hash, filename).await?;
        Ok(())
    }
}

pub(crate) async fn invalidate(
    state: &ResourceLibraryState,
    skill_id: i64,
    owner: i64,
    ns: &str,
    name: &str,
) {
    invalidate_kind(state, "Skill", skill_id, owner, ns, name).await
}

fn kind_cache_keys(kind: &str, id: i64, owner: i64, ns: &str, name: &str) -> Vec<String> {
    let mut keys = vec![
        format!("kind:v2:data:{kind}:{id}"),
        format!("kind:v2:idx:personal:{kind}:{owner}:{ns}:{name}"),
    ];
    if owner == 0 {
        keys.push(format!("kind:v2:idx:public:{kind}:{ns}:{name}"))
    }
    if ns != "default" {
        keys.push(format!("kind:v2:idx:group:{kind}:{ns}:{name}"))
    }
    keys
}

#[test]
fn public_skill_writes_evict_data_and_both_indexes() {
    assert_eq!(
        kind_cache_keys("Skill", 41, 0, "default", "sample"),
        [
            "kind:v2:data:Skill:41",
            "kind:v2:idx:personal:Skill:0:default:sample",
            "kind:v2:idx:public:Skill:default:sample",
        ]
    );
}

pub(crate) async fn invalidate_kind(
    state: &ResourceLibraryState,
    kind: &str,
    id: i64,
    owner: i64,
    ns: &str,
    name: &str,
) {
    if let Some(redis) = state.redis.as_ref() {
        let keys = kind_cache_keys(kind, id, owner, ns, name);
        if let Err(error) = redis.del_many(keys).await {
            tracing::warn!(%error,"Kind cache invalidation failed")
        }
    }
}

pub(super) async fn manageable(
    state: &ResourceLibraryState,
    skill_id: i64,
    uid: i64,
    role: &str,
    denied: &str,
) -> Result<KindRow, FastApiError> {
    let missing = || FastApiError::not_found("Skill not found");
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {skill_id} AND kinds.kind = 'Skill' AND kinds.is_active = true LIMIT 1"
    );
    let skill: KindRow = state
        .mysql
        .fetch_optional(query, ())
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    require_manageable(
        state,
        skill.kinds_user_id,
        &skill.kinds_namespace,
        uid,
        role,
        denied,
    )
    .await?;
    Ok(skill)
}

pub(in crate::skills) async fn require_manageable(
    state: &ResourceLibraryState,
    owner: i64,
    ns: &str,
    uid: i64,
    role: &str,
    denied: &str,
) -> Result<(), FastApiError> {
    if uid != owner
        && role != "admin"
        && (ns == "default" || !permitted(state, uid, ns, "Maintainer").await?)
    {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            denied.to_owned(),
        ));
    }
    Ok(())
}
async fn owned(
    state: &ResourceLibraryState,
    skill_id: i64,
    owner: i64,
) -> Result<Value, FastApiError> {
    let query = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {skill_id} AND kinds.user_id = {owner} AND kinds.kind = 'Skill' AND kinds.is_active = true LIMIT 1"
    );
    let row: Document = state
        .mysql
        .fetch_optional(query, ())
        .await
        .map_err(db)?
        .ok_or_else(|| FastApiError::not_found("Skill not found"))?;
    Ok(row.kinds_json.0)
}
struct Prepared {
    fields: Value,
    bytes: Vec<u8>,
    size: i64,
    hash: String,
}

impl Prepared {
    fn parse(filename: &str, content: &[u8]) -> Result<Self, FastApiError> {
        let (fields, bytes) = package::parse(filename, content)?;
        Ok(Self {
            fields,
            bytes,
            hash: format!("{:x}", Sha256::digest(content)),
            size: content.len() as i64,
        })
    }
}

enum Package<'a> {
    Upload(&'a [u8]),
    Git(Prepared),
}

struct SkillTarget<'a> {
    id: i64,
    owner: i64,
    name: &'a str,
    namespace: &'a str,
}

impl<'a> From<&'a KindRow> for SkillTarget<'a> {
    fn from(skill: &'a KindRow) -> Self {
        Self {
            id: skill.kinds_id,
            owner: skill.kinds_user_id,
            name: &skill.kinds_name,
            namespace: &skill.kinds_namespace,
        }
    }
}

async fn store(
    state: &ResourceLibraryState,
    skill: SkillTarget<'_>,
    filename: &str,
    package: Package<'_>,
    source: Value,
    git_user: Option<&str>,
) -> Result<Value, FastApiError> {
    let SkillTarget {
        id: skill_id,
        owner,
        name,
        namespace: ns,
    } = skill;
    let mut doc = owned(state, skill_id, owner).await?;
    let Prepared {
        mut fields,
        bytes,
        hash,
        size,
    } = match package {
        Package::Upload(content) => Prepared::parse(filename, content)?,
        Package::Git(prepared) => prepared,
    };
    fields["source"] = source;
    let spec = doc["spec"]
        .as_object_mut()
        .ok_or_else(FastApiError::unhandled)?;
    spec.extend(fields.as_object().unwrap().clone());
    doc["status"]["fileSize"] = json!(size);
    doc["status"]["fileHash"] = json!(hash);
    let payload = python_json_value(&doc);
    let update = SkillUpdate {
        state,
        skill_id,
        owner,
        name,
        ns,
        payload: &payload,
        bytes: &bytes,
        size,
        hash: &hash,
        filename,
    };
    state
        .mysql
        .with_transaction(async |tx| match git_user {
            Some(user) => git::write(update, tx, user).await,
            None => update.write(tx).await,
        })
        .await
        .map_err(db)?;
    Ok(doc)
}
const BINARY_SELECT: &str = "SELECT skill_binaries.id AS skill_binaries_id, \
                skill_binaries.kind_id AS skill_binaries_kind_id, \
                skill_binaries.binary_data AS skill_binaries_binary_data, \
                skill_binaries.file_size AS skill_binaries_file_size, \
                skill_binaries.file_hash AS skill_binaries_file_hash, \
                skill_binaries.type AS skill_binaries_type, \
                skill_binaries.file_name AS skill_binaries_file_name, \
                skill_binaries.created_at AS skill_binaries_created_at FROM skill_binaries WHERE skill_binaries.kind_id = ? LIMIT 1";
