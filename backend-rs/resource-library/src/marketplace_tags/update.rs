// SPDX-License-Identifier: Apache-2.0
use super::{
    MARKETPLACE_TAGS_CONFIG_KEY, MarketplaceTagItem, MarketplaceTagsResponse, get_config,
    sorted_items, system_config, valid_item,
};
use crate::{ResourceLibraryState, auth::AdminUser, http_compat::FastApiError};
use brz_http_server::StatusCode;
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_python_compat::json_compat::python_json_value_no_ascii;

fn conflict() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Marketplace tag configuration has changed; reload and retry",
    )
}
fn bad(msg: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, msg)
}
fn parse(body: Value) -> Result<(i64, Vec<MarketplaceTagItem>), FastApiError> {
    let invalid = |field: &str| {
        FastApiError::request_validation([
            json!({"type":"value_error","loc":["body",field],"msg":"Invalid catalog field","input":body[field]}),
        ])
    };
    let version = body["expected_version"]
        .as_i64()
        .filter(|x| *x >= 0)
        .ok_or_else(|| invalid("expected_version"))?;
    let entries = body["items"]
        .as_array()
        .filter(|a| a.len() <= 30)
        .ok_or_else(|| invalid("items"))?;
    let mut seen = BTreeSet::new();
    let mut duplicates = BTreeSet::new();
    let mut items = Vec::with_capacity(entries.len());
    for item in entries {
        let entry = serde_json::from_value(item.clone())
            .ok()
            .and_then(valid_item)
            .ok_or_else(|| invalid("items"))?;
        if !seen.insert(entry.id.clone()) {
            duplicates.insert(entry.id.clone());
        }
        items.push(entry);
    }
    if !duplicates.is_empty() {
        return Err(bad(format!(
            "Duplicate marketplace tag IDs: {}",
            duplicates.into_iter().collect::<Vec<_>>().join(", ")
        )));
    }
    Ok((version, sorted_items(items)))
}
fn serialize(
    current: &MarketplaceTagsResponse,
    expected: i64,
    items: &[MarketplaceTagItem],
) -> Result<String, FastApiError> {
    if current.version != expected {
        return Err(conflict());
    }
    let ids = items.iter().map(|x| x.id.as_str()).collect::<BTreeSet<_>>();
    let removed = current
        .items
        .iter()
        .map(|x| x.id.as_str())
        .filter(|x| !ids.contains(x))
        .collect::<BTreeSet<_>>();
    if !removed.is_empty() {
        return Err(bad(format!(
            "Marketplace tags cannot be deleted; disable them instead: {}",
            removed.into_iter().collect::<Vec<_>>().join(", ")
        )));
    }
    let serialized = python_json_value_no_ascii(&json!({"items":items}));
    if serialized.chars().count() > 4096 {
        return Err(bad("Marketplace tag configuration is too large"));
    }
    Ok(serialized)
}
#[brz_http_server::put("/api/admin/system-config/marketplace-tags")]
async fn update_marketplace_tags_config(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] admin: AdminUser,
    body: Value,
) -> Result<MarketplaceTagsResponse, FastApiError> {
    let (expected, items) = parse(body)?;
    let mysql = &state.mysql;
    let current = get_config(mysql).await?;
    let serialized = serialize(&current, expected, &items)?;
    let lookup = async || {
        system_config(mysql, MARKETPLACE_TAGS_CONFIG_KEY)
            .await
            .map_err(|_| FastApiError::internal())
    };
    let existing = lookup().await?.is_some();
    let user = admin.0.id;
    let inserted = transaction_outcome::run(
        mysql,
        async |tx| {
            if existing {
                let write = tx
                    .execute(
                        "UPDATE system_configs SET config_value=?, version=?, updated_by=?, \
                 updated_at=now() WHERE system_configs.config_key = 'marketplace_tags' AND \
                 system_configs.version = ?",
                        (serialized, expected + 1, user, expected),
                    )
                    .await
                    .map_err(|_| FastApiError::internal())?;
                if write.rows_affected != 1 {
                    return Err(conflict());
                }
                Ok(Completion::Commit(None))
            } else {
                let write = tx
                    .execute("INSERT INTO system_configs (config_key, config_value, version, updated_by) \
                 VALUES ('marketplace_tags', ?, 1, ?)", (serialized, user))
                    .await
                    .map_err(|e| {
                        if e.is_duplicate_key() {
                            conflict()
                        } else {
                            FastApiError::internal()
                        }
                    })?;
                Ok(Completion::Commit(Some(write.last_insert_id as i64)))
            }
        },
        FastApiError::internal,
    )
    .await?;
    let id = match inserted {
        Some(id) => id,
        None => {
            lookup()
                .await?
                .ok_or_else(FastApiError::internal)?
                .system_configs_id
        }
    };
    #[derive(brz_mysql::FromMysqlRow)]
    struct RefreshedConfig {
        version: i64,
    }
    let row: RefreshedConfig = mysql
        .fetch_one(
            format!(
                "SELECT system_configs.id, system_configs.config_key, system_configs.config_value, \
                 system_configs.version, system_configs.updated_by, system_configs.created_at, \
                 system_configs.updated_at FROM system_configs \
                 WHERE system_configs.id = {id}"
            ),
            (),
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    Ok(MarketplaceTagsResponse {
        version: row.version,
        items,
    })
}
#[test]
fn catalog_requires_current_version_and_preserves_ids() {
    let tag = json!({"id":" tag ","name_zh":"中文","name_en":"Title","sort":2});
    let (_, items) = parse(json!({"expected_version":2,"items":[tag]})).unwrap();
    assert_eq!(items[0].id, "tag");
    let current = MarketplaceTagsResponse { version: 2, items };
    assert!(serialize(&current, 1, &current.items).is_err());
    assert!(serialize(&current, 2, &[]).is_err());
    assert!(
        serialize(&current, 2, &current.items)
            .unwrap()
            .contains("中文")
    );
    assert!(parse(json!({"expected_version":2,"items":[tag,tag]})).is_err());
}
