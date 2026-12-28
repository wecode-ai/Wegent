// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Shared Kind-backed collaboration configuration; marketplace references keep
//! using the existing resource-library publication and installation protocol.

mod schema;

use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use brz_redis::RedisService;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{auth::SessionUser, http_compat::FastApiError};

const COLUMNS: &str = "id,user_id,name,namespace,json,0 AS granted";

#[derive(Debug, FromMysqlRow)]
struct Row {
    id: i64,
    user_id: i64,
    name: String,
    namespace: String,
    json: Json<Value>,
    granted: i64,
}

#[derive(FromMysqlRow)]
struct IdRow {
    id: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveRequest {
    document: Value,
    expected_revision: Option<String>,
    expected_id: Option<i64>,
    creation_id: Option<String>,
}

impl SaveRequest {
    fn validate_identity(&self) -> Result<(), FastApiError> {
        let invalid_id = self
            .expected_id
            .is_some_and(|id| id <= 0 || self.expected_revision.is_none());
        let invalid_creation = self.creation_id.as_deref().is_some_and(|id| {
            self.expected_revision.is_some()
                || !(1..=64).contains(&id.len())
                || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
        if invalid_id || invalid_creation {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid template write identity",
            ));
        }
        Ok(())
    }

    fn matches(&self, row: &Row) -> bool {
        self.expected_id.is_none_or(|id| id == row.id)
            && self
                .creation_id
                .as_deref()
                .is_none_or(|id| row.json.0["spec"]["configurationCreationId"].as_str() == Some(id))
    }
}

fn internal(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%error, "collaboration template operation failed");
    FastApiError::unhandled()
}

fn not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Collaboration template not found")
}

fn collaboration(row: &Row) -> bool {
    row.json.0["spec"]["category"] == "collaboration"
}

fn revision(row: &Row) -> String {
    row.json.0["spec"]["configurationRevision"]
        .as_u64()
        .unwrap_or(0)
        .to_string()
}

fn portable(row: &Row) -> Value {
    let spec = &row.json.0["spec"];
    json!({"apiVersion":"agent.wecode.io/v1","kind":"Template",
        "metadata":{"name":row.name,"namespace":row.namespace},
        "spec":{"category":"collaboration","displayName":spec["displayName"],
            "description":spec["description"],"version":spec["version"],"resources":spec["resources"]}})
}

fn record(row: &Row, user_id: i64) -> Value {
    let source = if row.user_id == user_id && row.namespace == "default" {
        "personal"
    } else {
        "downloaded"
    };
    json!({"id":row.id,"ownerId":row.user_id,"document":portable(row),
        "revision":revision(row),"source":source})
}

fn summary(row: &Row) -> Value {
    let spec = &row.json.0["spec"];
    json!({"id":row.id,"ownerId":row.user_id,"namespace":row.namespace,"name":row.name,
        "displayName":spec["displayName"],"description":spec["description"],
        "version":spec["version"],"revision":revision(row)})
}

const GROUP_BATCH: usize = 128;

fn template_grants_query(
    batch: &[crate::permissions::GroupRoleEntry],
    template_id: Option<i64>,
) -> (String, Vec<crate::sql_support::StatementArg>) {
    use crate::sql_support::{
        StatementArg::{Int, Str},
        placeholders,
    };
    use crate::task_store::escape_like_pattern;

    // The index is case and accent insensitive. Keep the indexed range and
    // require the same exact spelling as the shared role resolver.
    let scope = |column: &str| {
        let descendants = vec![format!("{column} LIKE ? ESCAPE '/'"); batch.len()].join(" OR ");
        format!(
            "{column} IN ({}) OR {descendants}",
            placeholders(batch.len())
        )
    };
    let mut args: Vec<_> = batch
        .iter()
        .map(|entry| Str(entry.group_name.clone()))
        .collect();
    args.extend(
        batch
            .iter()
            .map(|entry| Str(format!("{}//%", escape_like_pattern(&entry.group_name)))),
    );
    args.extend_from_within(..);
    // In both grant queries CONCAT on a numeric ID lets the indexed column
    // determine collation. Keep the binary check for exact ID spelling.
    // FirstMatch prevents materializing every unrelated template grant per batch.
    let (index, target) = if let Some(id) = template_id {
        args.push(Int(id));
        ("uniq_resource_members_entity", "AND m.resource_id=?")
    } else {
        ("idx_resource_members_entity_lookup", "")
    };
    let sql = format!(
        "SELECT /*+ INDEX(n ix_namespace_name) */ n.name,n.id
         FROM namespace n WHERE n.is_active=true AND ({}) AND ({})
         AND EXISTS (SELECT /*+ SEMIJOIN(FIRSTMATCH) INDEX(m {index}) */ 1 FROM resource_members m
             WHERE m.entity_type='namespace' AND m.resource_type='Template'
               AND m.entity_id=CONCAT(n.id)
               AND BINARY m.entity_id=BINARY CONCAT(n.id)
               AND m.status='approved' {target})",
        scope("n.name"),
        scope("BINARY n.name")
    );
    (sql, args)
}

async fn template_group_ids(
    lookup: ResourceLookup<'_>,
    user_id: i64,
    template_id: Option<i64>,
) -> Result<Vec<String>, FastApiError> {
    use crate::permissions::{effective_roles_in_groups, iter_user_groups_with_roles};

    let memberships =
        iter_user_groups_with_roles(lookup.mysql, lookup.entity_resolvers, lookup.redis, user_id)
            .await
            .map_err(internal)?;
    let mut candidates = std::collections::HashMap::new();
    for batch in memberships.chunks(GROUP_BATCH) {
        let (sql, args) = template_grants_query(batch, template_id);
        let rows: Vec<(String, i64)> = lookup.mysql.fetch_all(sql, args).await.map_err(internal)?;
        candidates.extend(rows);
    }
    let names = candidates.keys().cloned().collect::<Vec<_>>();
    Ok(effective_roles_in_groups(&memberships, &names)
        .into_iter()
        .filter_map(|(name, _)| candidates.get(&name).map(i64::to_string))
        .collect())
}

fn visible(row: &Row, user_id: i64) -> bool {
    if !collaboration(row) {
        return false;
    }
    if row.granted > 0 || (row.user_id == user_id && row.namespace == "default") {
        return true;
    }
    let capability = &row.json.0["spec"]["capability"];
    if row.user_id == 0 && row.namespace == "system" {
        capability["visibility"].as_str().unwrap_or("public") == "public"
            && capability["publishStatus"].as_str().unwrap_or("published") == "published"
    } else {
        capability["visibility"] == "public" && capability["publishStatus"] == "published"
    }
}

async fn can_read(
    lookup: ResourceLookup<'_>,
    row: &Row,
    user_id: i64,
) -> Result<bool, FastApiError> {
    if !collaboration(row) {
        return Ok(false);
    }
    if visible(row, user_id) {
        return Ok(true);
    }
    let reference: Option<IdRow> = lookup.mysql.fetch_optional("SELECT id FROM resource_members WHERE resource_type='Template' AND resource_id=? AND entity_type='user' AND entity_id=? AND status='approved' LIMIT 1", (row.id, user_id.to_string())).await.map_err(internal)?;
    if reference.is_some_and(|reference| reference.id > 0) {
        return Ok(true);
    }
    // Resolve small audiences by name. If the template is widely shared,
    // intersect its grants with the caller's memberships in MySQL instead.
    let grants: Vec<(String,)> = lookup
        .mysql
        .fetch_all(
            "SELECT n.name FROM resource_members m
         STRAIGHT_JOIN namespace n ON n.id=CAST(m.entity_id AS UNSIGNED)
           AND BINARY m.entity_id=BINARY CONCAT(n.id) AND n.is_active=true
         WHERE m.resource_type='Template' AND m.resource_id=?
           AND m.entity_type='namespace' AND m.status='approved' LIMIT ?",
            (row.id, GROUP_BATCH as i64 + 1),
        )
        .await
        .map_err(internal)?;
    if grants.is_empty() {
        return Ok(false);
    }
    if grants.len() > GROUP_BATCH {
        return Ok(!template_group_ids(lookup, user_id, Some(row.id))
            .await?
            .is_empty());
    }
    let names = grants.into_iter().map(|(name,)| name).collect::<Vec<_>>();
    let roles = crate::permissions::effective_roles_for_names(
        lookup.mysql,
        lookup.entity_resolvers,
        lookup.redis,
        user_id,
        &names,
        true,
    )
    .await
    .map_err(internal)?;
    Ok(!roles.is_empty())
}

#[brz_http_server::get("/api/v1/collaboration-templates")]
async fn list_templates(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let user_id = i64::from(user.id);
    let namespaces = Json(json!(
        template_group_ids(
            ResourceLookup {
                mysql,
                redis: redis.as_ref(),
                entity_resolvers: resolvers
            },
            user_id,
            None
        )
        .await?
    ));
    // Start each branch at its indexed owner or member. A combined OR on kinds
    // reads every deleted template, and rechecking grants per result repeats SQL.
    let rows: Vec<Row> = mysql.fetch_all(
        "WITH candidates AS (
            SELECT id,0 AS granted FROM kinds
            WHERE user_id=? AND kind='Template' AND namespace='default' AND is_active=true
            UNION ALL
            SELECT id,0 FROM kinds
            WHERE user_id=0 AND kind='Template' AND namespace='system' AND is_active=true
            UNION ALL
            SELECT resource_id,1 FROM resource_members
            WHERE entity_type='user' AND entity_id=? AND status='approved' AND resource_type='Template'
            UNION ALL
            SELECT m.resource_id,1 FROM JSON_TABLE(?, '$[*]' COLUMNS(
                id BIGINT PATH '$'
            )) n STRAIGHT_JOIN resource_members m
              ON m.entity_type='namespace' AND m.entity_id=CONCAT(n.id)
             AND BINARY m.entity_id=BINARY CONCAT(n.id) AND m.status='approved' AND m.resource_type='Template'
        )
        SELECT k.id,k.user_id,k.name,k.namespace,k.json,v.granted
        FROM (SELECT id,MAX(granted) AS granted FROM candidates GROUP BY id) v
        STRAIGHT_JOIN kinds k ON k.id=v.id
        WHERE k.kind='Template' AND k.is_active=true
          AND JSON_UNQUOTE(JSON_EXTRACT(k.json,'$.spec.category'))='collaboration'
        ORDER BY k.id DESC",
        (user_id, user_id.to_string(), namespaces),
    ).await.map_err(internal)?;
    let items: Vec<_> = rows
        .iter()
        .filter(|row| visible(row, user_id))
        .map(summary)
        .collect();
    Ok(json!({"items":items}))
}

#[brz_http_server::get("/api/v1/collaboration-templates/:template_id")]
async fn get_template(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    template_id: i64,
) -> Result<Value, FastApiError> {
    // Resolve the immutable numeric locator, then read the complete Kind identity.
    let locator: Option<Row> = mysql
        .fetch_optional(
            format!(
                "SELECT {COLUMNS} FROM kinds WHERE id=? AND kind='Template' AND is_active=true"
            ),
            (template_id,),
        )
        .await
        .map_err(internal)?;
    let locator = locator.ok_or_else(not_found)?;
    if !can_read(
        ResourceLookup {
            mysql,
            redis: redis.as_ref(),
            entity_resolvers: resolvers,
        },
        &locator,
        i64::from(user.id),
    )
    .await?
    {
        return Err(not_found());
    }
    let row: Option<Row> = mysql.fetch_optional(format!("SELECT {COLUMNS} FROM kinds WHERE kind='Template' AND user_id=? AND namespace=? AND name=? AND id=? AND is_active=true"), (locator.user_id, locator.namespace.as_str(), locator.name.as_str(), locator.id)).await.map_err(internal)?;
    let row = row.ok_or_else(not_found)?;
    // Permission is checked on the returned version, including concurrent revocation.
    if !can_read(
        ResourceLookup {
            mysql,
            redis: redis.as_ref(),
            entity_resolvers: resolvers,
        },
        &row,
        i64::from(user.id),
    )
    .await?
    {
        return Err(not_found());
    }
    schema::validate_stored(&portable(&row))?;
    Ok(record(&row, i64::from(user.id)))
}

enum SaveResult {
    Saved(i64),
    Conflict,
    Deleted,
}

// The name index supports both legacy checks by owner/name and exact retries by
// creation ID. Two unpadded digests fit in 100 characters even for a long name.
// '~' cannot start a live name. The document retains its original metadata.
fn retired_prefix(user_id: i64, name: &str) -> String {
    let identity = format!("{user_id}:{}", name.to_ascii_lowercase());
    format!(
        "~tmpl-{}-",
        URL_SAFE_NO_PAD.encode(Sha256::digest(identity))
    )
}

fn retired_name(user_id: i64, name: &str, creation_id: &str) -> String {
    let prefix = retired_prefix(user_id, name);
    format!(
        "{prefix}{}",
        URL_SAFE_NO_PAD.encode(Sha256::digest(creation_id))
    )
}

// A request can reach the server after another window has already created and
// deleted the draft. Check its retained Kind under the same owner lock as DELETE.
async fn retired_creation(
    tx: &mut impl MysqlTransaction,
    user_id: i64,
    name: &str,
    creation_id: Option<&str>,
) -> MysqlResult<bool> {
    let row: Option<IdRow> = if let Some(key) = creation_id {
        tx.fetch_optional(
            "SELECT id FROM kinds WHERE name=? AND kind='Template' AND namespace='default'
         AND is_active=false AND user_id=?
         AND BINARY JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.configurationCreationId'))=? LIMIT 1",
            (retired_name(user_id, name, key), user_id, key),
        )
        .await?
    } else {
        // A legacy client cannot distinguish a retry from a deliberate recreation.
        // Older deletions kept the live name instead of recording a creation ID.
        let prefix = crate::task_store::escape_like_pattern(&retired_prefix(user_id, name));
        tx.fetch_optional(
            "SELECT id FROM kinds WHERE (name=? OR name LIKE ? ESCAPE '/')
             AND kind='Template' AND namespace='default' AND is_active=false AND user_id=?
             AND JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.category'))='collaboration' LIMIT 1",
            (name, format!("{prefix}%"), user_id),
        )
        .await?
    };
    Ok(row.is_some())
}

#[brz_http_server::delete("/api/v1/collaboration-templates/:template_id")]
async fn delete_template(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    template_id: i64,
    #[header("if-match")] if_match: Option<&str>,
) -> Result<Value, FastApiError> {
    let user_id = i64::from(user.id);
    let matched = mysql.with_transaction(async |tx| {
        // Use the same identity lock as save; deletion must not race with a save.
        let _: Option<IdRow> = tx.fetch_optional("SELECT id FROM users WHERE id=? FOR UPDATE", (user_id,)).await?;
        let row: Option<Row> = tx.fetch_optional(format!("SELECT {COLUMNS} FROM kinds WHERE id=? AND user_id=? AND namespace='default' AND kind='Template' AND is_active=true FOR UPDATE"), (template_id,user_id)).await?;
        if let Some(row) = row.filter(collaboration) {
            // Read and compare under the same row lock. Another client may
            // have saved a revision while the confirmation dialog was open.
            if if_match.is_some_and(|value| value != format!("\"{}\"", revision(&row))) {
                return Ok(false);
            }
            let archived = row.json.0["spec"]["configurationCreationId"].as_str()
                .map(|key| retired_name(user_id, &row.name, key));
            tx.execute("UPDATE kinds SET is_active=false,name=?,updated_at=NOW()
                WHERE id=? AND user_id=? AND namespace=? AND name=? AND kind='Template'",
                (archived.as_deref().unwrap_or(&row.name),row.id,user_id,row.namespace.as_str(),row.name.as_str())).await?;
        }
        Ok(true)
    }).await.map_err(internal)?;
    if !matched {
        return Err(FastApiError::detail(
            StatusCode::PRECONDITION_FAILED,
            "Template changed since it was selected",
        ));
    }
    // Idempotent and non-disclosing, including retries after local cache failures.
    Ok(json!({"deleted": true}))
}

#[brz_http_server::put("/api/v1/collaboration-templates/:name")]
async fn save_template(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    name: String,
    body: Value,
) -> Result<Value, FastApiError> {
    let request: SaveRequest = serde_json::from_value(body).map_err(|_| {
        FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid template request")
    })?;
    request.validate_identity()?;
    schema::validate(&request.document)?;
    if request.document["metadata"]["name"] != name
        || request.document["metadata"]["namespace"] != "default"
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Personal templates must use their own default namespace",
        ));
    }
    let user_id = i64::from(user.id);
    let outcome = mysql.with_transaction(async |tx| {
        // Serialize identity creation without relying on a nonexistent Kind uniqueness constraint.
        let _: Option<IdRow> = tx.fetch_optional("SELECT id FROM users WHERE id=? FOR UPDATE", (user_id,)).await?;
        // A locking miss on the shared name index takes a gap lock across
        // owners. The user lock already serializes creation for this owner.
        let locator: Option<IdRow> = tx.fetch_optional(
            "SELECT id FROM kinds WHERE kind='Template' AND user_id=? AND namespace='default'
             AND name=? AND is_active=true LIMIT 1", (user_id, name.as_str())).await?;
        let existing: Option<Row> = if let Some(locator) = locator {
            let current = tx.fetch_optional(
                format!("SELECT {COLUMNS} FROM kinds WHERE id=? AND user_id=? AND namespace='default'
                         AND name=? AND kind='Template' AND is_active=true FOR UPDATE"),
                (locator.id, user_id, name.as_str())).await?;
            if current.is_none() { return Ok(SaveResult::Conflict); }
            current
        } else {
            None
        };
        if let Some(existing) = &existing {
            if !collaboration(existing) || !request.matches(existing) { return Ok(SaveResult::Conflict); }
            if portable(existing) == request.document { return Ok(SaveResult::Saved(existing.id)); }
            if request.expected_revision.as_deref() != Some(revision(existing).as_str()) || existing.json.0["spec"]["version"] == request.document["spec"]["version"] {
                return Ok(SaveResult::Conflict);
            }
        } else if request.expected_revision.is_some() {
            return Ok(SaveResult::Conflict);
        } else if retired_creation(tx, user_id, &name, request.creation_id.as_deref()).await? {
            return Ok(SaveResult::Deleted);
        }
        let mut document = request.document.clone();
        let next_revision = existing.as_ref().and_then(|row| row.json.0["spec"]["configurationRevision"].as_u64()).unwrap_or(0) + 1;
        document["spec"]["configurationRevision"] = next_revision.into();
        if let Some(key) = request.creation_id.as_deref().or_else(|| {
            existing.as_ref()?.json.0["spec"]["configurationCreationId"].as_str()
        }) {
            document["spec"]["configurationCreationId"] = key.into();
        }
        if let Some(existing) = &existing {
            if let Some(capability) = existing.json.0["spec"].get("capability") { document["spec"]["capability"] = capability.clone(); }
            tx.execute("UPDATE kinds SET json=?,updated_at=NOW() WHERE id=? AND user_id=? AND namespace='default' AND name=? AND kind='Template'", (Json(document),existing.id,user_id,name.as_str())).await?;
            Ok(SaveResult::Saved(existing.id))
        } else {
            let result = tx.execute("INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'Template',?,'default',?,true,NOW(),NOW())", (user_id,name.as_str(),Json(document))).await?;
            Ok(SaveResult::Saved(result.last_insert_id as i64))
        }
    }).await.map_err(internal)?;
    let id = match outcome {
        SaveResult::Saved(id) => id,
        SaveResult::Deleted => {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "This template was deleted. Create a new template with the latest client or choose another name.",
            ));
        }
        SaveResult::Conflict => {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Template name or version already exists; save under a new name or version",
            ));
        }
    };
    let row: Option<Row> = mysql.fetch_optional(format!("SELECT {COLUMNS} FROM kinds WHERE id=? AND user_id=? AND namespace='default' AND name=? AND kind='Template' AND is_active=true"), (id,user_id,name.as_str())).await.map_err(internal)?;
    Ok(record(&row.ok_or_else(not_found)?, user_id))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) async fn verify_recreation(mysql: &brz_mysql::MysqlService) -> anyhow::Result<()> {
        let state = crate::app_test_support::app(mysql.clone());
        let account = async |name: &str| {
            SessionUser(
                mysql
                    .fetch_one(crate::auth::USER_BY_NAME_QUERY, (name,))
                    .await
                    .unwrap(),
            )
        };
        let document = serde_json::from_str::<Vec<Value>>(include_str!(
            "../../../../shared/data/collaboration-templates.json"
        ))?
        .remove(0);
        let save = async |actor: &str, name: &str, key: Option<&str>| {
            let mut template = document.clone();
            template["metadata"] = json!({"name": name, "namespace": "default"});
            let mut body = json!({"document": template});
            if let Some(key) = key {
                body["creationId"] = key.into();
            }
            save_template(&state.mysql, account(actor).await, name.into(), body)
                .await
                .map(|row| row["id"].as_i64().unwrap())
                .map_err(|e| e.status())
        };
        let owner = "qa-owner";
        for (name, key) in [("catalog", None), ("Choir", Some("first"))] {
            let original = save(owner, name, key).await.unwrap();
            assert_eq!(save(owner, name, key).await, Ok(original));
            delete_template(&state.mysql, account(owner).await, original, Some("\"1\""))
                .await
                .unwrap();
            assert_eq!(
                save(owner, &name.to_ascii_lowercase(), None).await,
                Err(StatusCode::CONFLICT)
            );
            assert_eq!(save(owner, name, key).await, Err(StatusCode::CONFLICT));
            assert!(save("qa-observer", name, None).await.is_ok());
            let recreated = save(owner, name, Some("second")).await.unwrap();
            assert_ne!(recreated, original);
        }
        Ok(())
    }

    #[test]
    fn retries_only_target_the_original_creation_or_record() {
        let row = Row {
            id: 42,
            granted: 0,
            user_id: 7,
            name: "workflow".into(),
            namespace: "default".into(),
            json: Json(json!({"spec":{"category":"collaboration",
                "configurationCreationId":"draft-a","configurationRevision":1}})),
        };
        let mut request = SaveRequest {
            document: portable(&row),
            expected_revision: None,
            expected_id: None,
            creation_id: Some("draft-a".into()),
        };
        assert!(request.validate_identity().is_ok() && request.matches(&row));
        let archived = retired_name(7, "workflow", "draft-a");
        assert!(archived.starts_with(&retired_prefix(7, "WorkFlow")));
        assert!(retired_name(i64::MAX, &"x".repeat(100), &"a".repeat(64)).len() <= 100);
        assert_ne!(archived, retired_name(8, "workflow", "draft-a"));
        assert_ne!(archived, retired_name(7, "other", "draft-a"));
        assert_ne!(archived, retired_name(7, "workflow", "draft-b"));
        assert!(schema::identity(&json!(archived), "metadata.name").is_err());
        assert!(
            request.document["spec"]
                .get("configurationCreationId")
                .is_none()
        );
        request.creation_id = Some("draft-b".into());
        assert!(!request.matches(&row));
        request.expected_revision = Some("1".into());
        assert!(request.validate_identity().is_err());
        request.creation_id = None;
        request.expected_id = Some(43);
        assert!(!request.matches(&row));
        request.expected_id = Some(42);
        assert!(request.validate_identity().is_ok() && request.matches(&row));
    }

    #[test]
    fn records_classify_only_owned_default_templates_as_personal() {
        let mut row = Row {
            id: 42,
            granted: 0,
            user_id: 7,
            name: "workflow".into(),
            namespace: "default".into(),
            json: Json(json!({"spec":{"category":"collaboration"}})),
        };
        assert_eq!(record(&row, 7)["source"], "personal");
        assert_eq!(record(&row, 8)["source"], "downloaded");
        row.namespace = "system".into();
        assert_eq!(record(&row, 7)["source"], "downloaded");
    }
}
