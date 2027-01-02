// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Builtin installs use a slug for operation replay and a catalog identity for writes.
use super::*;
use crate::http_compat::validation::{Rule, optional, required_json, validate};
use crate::plugins_installed::{
    KindRow, auto_update::kind_name, builtin_cloud::legacy_kind_name,
    catalog_reconcile::reconcile_target, catalog_write::replace_kind,
    plugin_sync_protocol::write_sync_state, write_coordination::complete_plugin_write,
};
use brz_mysql::{MysqlTransaction, MysqlTransactionService};

pub(super) enum InstallTarget {
    Market(i64),
    Builtin(String),
}

impl std::fmt::Display for InstallTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Market(id) => write!(f, "{id}"),
            Self::Builtin(key) => f.write_str(key),
        }
    }
}

type Lease<'a> = PluginWriteLease<'a, brz_redis::RedisService>;
type Intent<'a> = local_mutation::LocalIntentRequest<'a, InstallTarget>;

fn device(body: &[u8]) -> Result<Option<String>, FastApiError> {
    let mut request = required_json(body)?;
    validate(&mut request, &[optional("device_id", Rule::Nonempty)])?;
    Ok(request["device_id"].as_str().map(str::to_owned))
}

#[brz_http_server::post("/api/plugins/builtin/:plugin_key/ensure-installed")]
#[allow(clippy::too_many_arguments)]
pub(in crate::plugins_installed) async fn ensure_builtin_plugin_installed(
    #[inject(state)] state: &PluginState,
    #[auth] user: auth::InstalledPluginsUser,
    plugin_key: String,
    source_device_id: Option<String>,
    delivery_mode: Option<String>,
    local_instance_id: Option<String>,
    local_intent_order: Option<i64>,
    operation_id: Option<String>,
    body: &[u8],
) -> Result<HttpResponse<Value>, FastApiError> {
    let params = InstallParams {
        device_id: device(body)?,
        source_device_id,
        delivery_mode,
        local_instance_id,
        local_intent_order,
        operation_id,
        restore_deleted: false,
        confirmation: None,
        release_id: None,
    };
    if validate_local_request(
        params.delivery_mode.as_deref(),
        params.local_instance_id.as_deref(),
        params.operation_id.as_deref(),
    )? {
        return local_install(state, &user, InstallTarget::Builtin(plugin_key), &params).await;
    }
    let user_id = user.id;
    let app = state.clone();
    let device = params.device_id.clone();
    let plugin = complete_plugin_write(&state.write_tracker, async move {
        let mut held = None;
        let result = app
            .mysql
            .with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |tx| {
                    let row =
                        install(tx, &app, user_id, &plugin_key, &params, None, &mut held).await?;
                    kind_to_item(&row).ok_or_else(conflict)
                },
            )
            .await;
        if let Some(lease) = held {
            lease.release().await;
        }
        result
    })
    .await
    .map_err(map_install_error)?;
    legacy::sync::finish(state, user_id, plugin, device).await
}

pub(super) async fn local<'a>(
    tx: &mut MysqlTransactionService,
    state: &'a PluginState,
    params: &InstallParams,
    intent: &Intent<'_>,
    operation: &Lease<'_>,
    held: &mut Option<Lease<'a>>,
) -> MysqlResult<Value> {
    let InstallTarget::Builtin(key) = &intent.target else {
        unreachable!()
    };
    let installed = install(tx, state, intent.user, key, params, Some(intent), held).await?;
    // The account write advanced the creation and membership fences on this transaction.
    let mut query = &mut *tx;
    let sync = lock_plugin_sync_state(&mut query, intent.user).await?;
    let mut doc = sync.json.clone();
    let item = remember_install(
        &mut doc,
        &installed,
        intent.instance,
        intent.operation,
        intent.order,
        intent.hash,
        "ensure_builtin",
    )?;
    operation.verify_owned().await?;
    write_sync_state(&mut query, intent.user, &sync, &doc).await?;
    Ok(item)
}

pub(super) enum Catalog {
    Market(i64),
    Resolved(Box<(PluginRow, Option<InstalledKindRow>)>),
    Bundled(Box<Bundled>),
}

fn conflict() -> MysqlError {
    coordination_error("plugin_write_conflict")
}

async fn check_order(
    query: &mut impl MysqlExecutor,
    intent: Option<&Intent<'_>>,
    installed: Option<&InstalledKindRow>,
) -> MysqlResult<()> {
    if let Some(intent) = intent {
        if let Some(row) = installed {
            guard_intent_order(query, intent.user, intent.instance, row.id, intent.order).await?;
        }
        if !crate::plugins_installed::local_sync::enabled() {
            return Err(coordination_error("LOCAL_SYNC_DISABLED"));
        }
    }
    Ok(())
}

// Include inactive aliases for reactivation and active stale references for
// catalog repair. Keep unrelated installation manifests out of this request.
async fn target_rows(
    query: &mut impl MysqlExecutor,
    user: i64,
    target: &PluginRow,
    canonical: &str,
) -> MysqlResult<Vec<InstalledKindRow>> {
    query.fetch_all(format!("SELECT {KIND_COLUMNS} FROM kinds \
        WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default' AND (name=? OR \
        {INSTALLED_PLUGIN_ID}=? OR (is_active=TRUE AND JSON_EXTRACT(json,'$.spec.source.type')='marketplace' AND \
        LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.source.pluginKey')))) COLLATE utf8mb4_bin \
        IN (CONVERT(? USING utf8mb4),CONVERT(? USING utf8mb4)))) ORDER BY id"),
        (user,canonical,target.id.to_string(),target.name.to_lowercase(),target.slug.to_lowercase())).await
}

#[derive(serde::Deserialize)]
struct Reference {
    spec: ReferenceSpec,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReferenceSpec {
    #[serde(default)]
    plugin_id: Value,
    source: Option<Source>,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    #[serde(default)]
    catalog_item_id: Value,
}

impl Reference {
    fn ids(&self) -> (Option<i64>, Option<i64>) {
        let explicit = self.spec.plugin_id.as_i64();
        let resolved = explicit.or_else(|| {
            self.spec
                .source
                .as_ref()?
                .catalog_item_id
                .as_str()?
                .parse()
                .ok()
        });
        (explicit, resolved)
    }
}

/// The legacy ID space may overlap a modern ID. A name-only match is a
/// valid installation slot, but cannot establish a local intent watermark.
#[derive(Default)]
struct Selection {
    index: Option<usize>,
    by_id: bool,
    explicit: bool,
}
fn selected(rows: &[InstalledKindRow], id: i64, canonical: &str) -> Selection {
    rows.iter()
        .enumerate()
        .filter_map(|(index, row)| {
            let (explicit, resolved) = row
                .json
                .0
                .project::<Reference>()
                .map(|reference| reference.ids())
                .unwrap_or_default();
            let by_id = resolved == Some(id);
            (by_id || canonical == row.name).then_some((
                !by_id,
                !row.is_active,
                row.id,
                index,
                explicit == Some(id),
            ))
        })
        .min()
        .map(|(name_only, _, _, index, explicit)| Selection {
            index: Some(index),
            by_id: !name_only,
            explicit,
        })
        .unwrap_or_default()
}

async fn install<'a>(
    tx: &mut MysqlTransactionService,
    state: &'a PluginState,
    user: i64,
    key: &str,
    params: &InstallParams,
    intent: Option<&Intent<'_>>,
    held: &mut Option<Lease<'a>>,
) -> MysqlResult<KindRow> {
    let mut query = &mut *tx;
    let plugin: Option<PluginRow> = query.fetch_optional(
        format!("SELECT {PLUGIN_COLUMNS} FROM plugins WHERE catalog_namespace IN ('enterprise','wework-official') AND slug=? LIMIT 1 LOCK IN SHARE MODE"), (key,)
    ).await?;
    let (catalog, name) = if let Some(plugin) = plugin {
        let id = plugin.id;
        let canonical = kind_name(&plugin.catalog_namespace, &plugin.slug);
        let mut rows = target_rows(&mut query, user, &plugin, &canonical).await?;
        let selection = selected(&rows, id, &canonical);
        if intent.is_some() {
            if selection.by_id && !selection.explicit {
                return Err(conflict());
            }
            let existing = selection
                .index
                .filter(|_| selection.by_id)
                .map(|i| &rows[i]);
            check_order(&mut query, intent, existing).await?;
        }
        let changes = reconcile_target(
            &mut query,
            state.redis.as_ref(),
            &state.entity_resolvers,
            user,
            &plugin,
            &rows,
        )
        .await?;
        if changes {
            rows = target_rows(&mut query, user, &plugin, &canonical).await?;
        }
        let existing = if changes {
            selected(&rows, id, &canonical)
        } else {
            selection
        }
        .index
        .map(|i| rows.swap_remove(i));
        let name = existing.as_ref().map_or(canonical, |row| row.name.clone());
        (Catalog::Resolved(Box::new((plugin, existing))), name)
    } else {
        let (item, name) = bundled(&mut query, user, key, intent).await?;
        (Catalog::Bundled(Box::new(item)), name)
    };
    let lease =
        PluginWriteLease::acquire_names(state.redis.as_ref(), user, vec![name.clone()]).await?;
    legacy::mutate(tx, state, held.insert(lease), user, catalog, params, &name).await
}

pub(super) struct Bundled {
    catalog_id: i64,
    spec: Value,
    existing: Option<InstalledKindRow>,
}

async fn bundled(
    query: &mut impl MysqlExecutor,
    user: i64,
    key: &str,
    intent: Option<&Intent<'_>>,
) -> MysqlResult<(Bundled, String)> {
    let unavailable = || coordination_error(&format!("Built-in plugin is unavailable: {key}"));
    let canonical = legacy_kind_name(key);
    // Decide the lock mode before acquiring a shared lock. Concurrent public
    // installs must never both attempt a shared-to-exclusive upgrade.
    #[derive(FromMysqlRow)]
    struct Visibility {
        publish: i64,
    }
    let filter = "user_id=0 AND kind='PluginMarketplaceItem' AND namespace='default' AND name=?";
    let initial: Option<Visibility> = query.fetch_optional(
        format!("SELECT IF(JSON_EXTRACT(json,'$.spec.visibility')='public',1,0) AS publish FROM kinds WHERE {filter} LIMIT 1"),
        (canonical.as_str(),)
    ).await?;
    let Some(initial) = initial else {
        check_order(query, intent, None).await?;
        return Err(unavailable());
    };
    let lock = if initial.publish == 1 {
        "FOR UPDATE"
    } else {
        "LOCK IN SHARE MODE"
    };
    let item: Option<InstalledKindRow> = query
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} FROM kinds WHERE {filter} LIMIT 1 {lock}"),
            (canonical.as_str(),),
        )
        .await?;
    let Some(item) = item else {
        check_order(query, intent, None).await?;
        return Err(unavailable());
    };
    let spec = item.json.0.to_value()["spec"].take();
    if spec["name"] != key {
        return Err(unavailable());
    }
    let existing: Option<InstalledKindRow> = query.fetch_optional(
        format!("SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default' AND JSON_EXTRACT(json,'$.spec.source.type')='marketplace' AND JSON_EXTRACT(json,'$.spec.source.pluginKey')=? AND JSON_EXTRACT(json,'$.spec.source.catalogItemId')=? LIMIT 1"),
        (user,key,item.id.to_string())
    ).await?;
    if intent.is_some()
        && let Some(row) = &existing
        && row.json.0.to_value()["spec"]["source"]["providerKey"] != "wegent-marketplace"
    {
        return Err(conflict());
    }
    check_order(query, intent, existing.as_ref()).await?;
    if !item.is_active || !matches!(spec["visibility"].as_str(), Some("workspace" | "public")) {
        return Err(unavailable());
    }
    if spec["visibility"] == "public" {
        if initial.publish != 1 {
            return Err(conflict());
        }
        query.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.visibility','workspace'),updated_at=NOW() WHERE id=? AND user_id=0 AND kind='PluginMarketplaceItem' AND namespace='default' AND name=?",(item.id,canonical.as_str())).await?;
    }
    let name = existing.as_ref().map_or(canonical, |row| row.name.clone());
    Ok((
        Bundled {
            catalog_id: item.id,
            spec,
            existing,
        },
        name,
    ))
}

#[derive(FromMysqlRow)]
struct Package {
    filename: String,
    size_bytes: i64,
    digest: String,
}

impl Bundled {
    // Legacy publication stores the normalized ZIP and its parsed fields together.
    // Check that identity before copying the binary directly within MySQL.
    async fn package(&self, tx: &mut MysqlTransactionService) -> MysqlResult<Package> {
        let package:Option<Package> = tx.fetch_optional(
            "SELECT file_name AS filename,OCTET_LENGTH(binary_data) AS size_bytes,SHA2(binary_data,256) AS digest FROM skill_binaries WHERE kind_id=? AND OCTET_LENGTH(binary_data)>0 LOCK IN SHARE MODE",
            (self.catalog_id,)
        ).await?;
        let mut package = package.ok_or_else(|| coordination_error("BUILTIN_PACKAGE_MISSING"))?;
        if self.spec["packageRef"]["checksum"] != format!("sha256:{}", package.digest) {
            return Err(coordination_error("INVALID_BUILTIN_ZIP"));
        }
        if package.filename.is_empty() {
            package.filename = format!("{}.zip", self.spec["name"].as_str().ok_or_else(conflict)?);
        }
        Ok(package)
    }

    fn document(&self, id: i64, package: &Package) -> MysqlResult<Value> {
        let spec = &self.spec;
        let key = spec["name"].as_str().ok_or_else(conflict)?;
        Ok(json!({
            "apiVersion":"agent.wecode.io/v1","kind":"InstalledPlugin",
            "metadata":{"namespace":"default","name":legacy_kind_name(key)},
            "spec":{
                "revision":1,"enabled":true,"installState":"installed",
                "source":{"type":"marketplace","providerKey":"wegent-marketplace","pluginKey":key,
                    "catalogItemId":self.catalog_id.to_string(),"marketplace":"wegent"},
                "displayName":spec["displayName"],"description":spec["description"],
                "version":spec["version"],"author":spec["author"],"manifest":spec["manifest"],
                "components":spec["components"],"interface":spec["interface"],
                "componentStates":crate::plugins_installed::auto_update::component_states(&spec["components"]),
                "sourcePayload":{"filename":package.filename},
                "packageRef":{"storageKey":format!("skill-binaries/{id}"),"sizeBytes":package.size_bytes,
                    "checksum":format!("sha256:{}",package.digest)}
            },
            "status":{"state":"Available"}
        }))
    }

    pub(super) async fn write(
        &self,
        tx: &mut MysqlTransactionService,
        user: i64,
        name: &str,
        creating: bool,
    ) -> MysqlResult<KindRow> {
        if creating != self.existing.is_none() {
            return Err(conflict());
        }
        let package = self.package(tx).await?;
        let id = match &self.existing {
            Some(row) => row.id,
            None => {
                tx.execute(INSERT_INSTALLED_QUERY, (user, name, "{}"))
                    .await?
                    .last_insert_id as i64
            }
        };
        let mut document = self.document(id, &package)?;
        if let Some(row) = &self.existing {
            document = replace_kind(&mut &mut *tx, row, document, None, Some(true)).await?;
        } else {
            tx.execute("UPDATE kinds SET json=? WHERE id=? AND user_id=? AND kind='InstalledPlugin' AND namespace='default' AND name=?",(document.to_string(),id,user,name)).await?;
        }
        tx.execute("INSERT INTO skill_binaries (kind_id,binary_data,file_size,file_hash,type,file_name,created_at) \
            SELECT ?,src.binary_data,?,?,'plugin',?,NOW() FROM skill_binaries AS src WHERE src.kind_id=? \
            ON DUPLICATE KEY UPDATE binary_data=src.binary_data,file_size=?,file_hash=?,type='plugin',file_name=?",
            (id,package.size_bytes,package.digest.as_str(),package.filename.as_str(),self.catalog_id,
             package.size_bytes,package.digest.as_str(),package.filename.as_str())).await?;
        Ok(KindRow { id, json: document })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_identity_beats_a_recycled_name_and_legacy_ids_are_distinct() {
        use crate::plugins_installed::auto_update::tests::auto_installation;
        let mut alias = auto_installation(7);
        alias.is_active = false;
        let mut rows = vec![auto_installation(1), alias];
        let first = selected(&rows, 7, "plugin-1");
        assert_eq!(first.index, Some(1));
        assert!(first.explicit);
        rows[0].json = brz_mysql::Json(brz_json::OpaqueJson::from_serializable(
            json!({"spec":{"source":{"catalogItemId":"7"}}}),
        ));
        let second = selected(&rows, 7, "plugin-1");
        assert_eq!(second.index, Some(0));
        assert!(second.by_id && !second.explicit);
        let name_only = selected(&rows, 9, "plugin-1");
        assert_eq!(name_only.index, Some(0));
        assert!(!name_only.by_id);
    }

    #[test]
    fn builtin_requires_a_model_but_the_device_is_optional() {
        for raw in [
            "",
            "null",
            "[]",
            r#"{"device_id":""}"#,
            r#"{"device_id":42}"#,
        ] {
            assert_eq!(
                device(raw.as_bytes()).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
        assert_eq!(device(b"{}").unwrap(), None);
        assert_eq!(device(br#"{"device_id":null}"#).unwrap(), None);
        assert_eq!(
            device(br#"{"device_id":"pc"}"#).unwrap().as_deref(),
            Some("pc")
        );
    }

    #[test]
    fn builtin_intent_preserves_the_slug_and_null_payload_for_replay() {
        let expected = format!(
            "{:x}",
            Sha256::digest(
                br#"{"action":"ensure_builtin","intentOrder":7,"payload":null,"target":"42"}"#
            )
        );
        let hash = local_mutation::operation_hash("ensure_builtin", "42", 7, None);
        assert_eq!(hash, expected);
        let package = Package {
            filename: "42.zip".into(),
            size_bytes: 256,
            digest: "a".repeat(64),
        };
        let entry = Bundled {
            catalog_id: 99,
            spec: json!({"name":"42","components":{"skills":[{"name":"search"}]}}),
            existing: None,
        };
        let installed = KindRow {
            id: 55,
            json: entry.document(55, &package).unwrap(),
        };
        let mut state = json!({"spec":{}});
        let plugin = remember_install(
            &mut state,
            &installed,
            "desktop",
            "op",
            7,
            &hash,
            "ensure_builtin",
        )
        .unwrap();
        assert_eq!(plugin["spec"]["source"]["catalogItemId"], "99");
        assert_eq!(
            plugin["spec"]["packageRef"]["storageKey"],
            "skill-binaries/55"
        );
        assert_eq!(plugin["spec"]["componentStates"]["skill:search"], true);
        let slot = lookup_operation(&state, "desktop", "op").unwrap().unwrap();
        assert_eq!(slot.action, "ensure_builtin");
        assert_eq!(slot.request_hash, expected);
        assert_eq!(slot.installed_id, 55);
    }
}
