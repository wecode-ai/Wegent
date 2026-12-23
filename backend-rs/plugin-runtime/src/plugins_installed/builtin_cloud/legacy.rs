//! Exact legacy catalog identities retained across default publication.

use super::*;

/// Match InstalledPluginService._safe_kind_name for earlier package installs.
pub(super) fn kind_name(value: &str) -> String {
    let mut cleaned = String::new();
    let mut invalid = false;
    for character in value.trim().chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '_' | '.' | '-') {
            cleaned.push(character);
            invalid = false;
        } else if !invalid {
            cleaned.push('-');
            invalid = true;
        }
    }
    let base: String = cleaned.trim_matches('-').chars().take(89).collect();
    let base = base.trim_end_matches('-');
    let base = if base.is_empty() { "plugin" } else { base };
    let digest = format!("{:x}", Sha256::digest(value.as_bytes()));
    format!("{base}-{}", &digest[..10])
}

pub(super) fn installation_names() -> BTreeSet<String> {
    builtin_plugin_names()
        .iter()
        .flat_map(|name| {
            [
                super::super::auto_update::kind_name(OFFICIAL_CATALOG, name),
                kind_name(name),
            ]
        })
        .collect()
}

/// Inactive system catalog rows still prove a retained account opt-out.
pub(super) fn catalog_identities(rows: &[InstalledKindRow]) -> BTreeMap<i64, String> {
    rows.iter()
        .filter_map(|row| {
            if row.user_id != 0 || row.kind != "PluginMarketplaceItem" || row.namespace != "default"
            {
                return None;
            }
            let document = row.json.0.to_value();
            let name = document["spec"]["name"].as_str()?;
            (builtin_plugin_names().contains(name) && row.name == kind_name(name))
                .then(|| (row.id, name.to_owned()))
        })
        .collect()
}

fn candidate_key(document: &Value) -> Option<&str> {
    let spec = &document["spec"];
    let source = &spec["source"];
    let key = source["pluginKey"].as_str()?;
    (spec["pluginId"].is_null()
        && spec["releaseId"].is_null()
        && source["type"] == "marketplace"
        && source["providerKey"] == "wegent-marketplace"
        && builtin_plugin_names().contains(key))
    .then_some(key)
}

pub(super) fn installation_key<'a>(
    document: &'a Value,
    catalogs: &BTreeMap<i64, String>,
) -> Option<&'a str> {
    let key = candidate_key(document)?;
    let catalog_id = document["spec"]["source"]["catalogItemId"]
        .as_str()?
        .parse::<i64>()
        .ok()?;
    (catalogs.get(&catalog_id).map(String::as_str) == Some(key)).then_some(key)
}

fn modern_key<'a>(document: &'a Value, plugins: &[PluginRow]) -> Option<&'a str> {
    let source = &document["spec"]["source"];
    if source["type"] != "marketplace" || source["providerKey"] != "wegent-market" {
        return None;
    }
    let key = source["pluginKey"].as_str()?;
    let plugin = plugins.iter().find(|plugin| plugin.slug == key)?;
    (source["marketplace"].as_str()
        == Some(super::super::auto_update::marketplace_name_for_visibility(
            &plugin.visibility,
        )))
    .then_some(key)
}

/// A surviving different catalog identity must stay independent of official defaults.
pub(super) async fn existing_modern_catalogs<Q: MysqlExecutor>(
    query: &mut Q,
    plugins: &[PluginRow],
    rows: &[InstalledKindRow],
) -> MysqlResult<BTreeSet<i64>> {
    let official: BTreeSet<_> = plugins.iter().map(|plugin| plugin.id).collect();
    let canonical: BTreeSet<_> = plugins
        .iter()
        .map(|plugin| super::super::auto_update::kind_name(OFFICIAL_CATALOG, &plugin.slug))
        .collect();
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Reference {
        spec: ReferenceSpec,
    }
    #[derive(Deserialize, Default)]
    #[serde(default, rename_all = "camelCase")]
    struct ReferenceSpec {
        plugin_id: Option<i64>,
        source: ReferenceSource,
    }
    #[derive(Deserialize, Default)]
    #[serde(default, rename_all = "camelCase")]
    struct ReferenceSource {
        #[serde(rename = "type")]
        kind: String,
        provider_key: String,
        plugin_key: String,
        marketplace: String,
    }
    let ids: BTreeSet<_> = rows
        .iter()
        .filter(|row| row.kind == "InstalledPlugin" && !canonical.contains(&row.name))
        .filter_map(|row| {
            let spec = row.json.0.project::<Reference>()?.spec;
            let id = spec
                .plugin_id
                .filter(|id| *id > 0 && !official.contains(id))?;
            let plugin = plugins
                .iter()
                .find(|plugin| plugin.slug == spec.source.plugin_key)?;
            (spec.source.kind == "marketplace"
                && spec.source.provider_key == "wegent-market"
                && spec.source.marketplace
                    == super::super::auto_update::marketplace_name_for_visibility(
                        &plugin.visibility,
                    ))
            .then_some(id)
        })
        .collect();
    if ids.is_empty() {
        return Ok(BTreeSet::new());
    }
    #[derive(FromMysqlRow)]
    struct CatalogId {
        id: i64,
    }
    let marks = vec!["?"; ids.len()].join(",");
    let found: Vec<CatalogId> = query
        .fetch_all(
            format!("SELECT id FROM plugins FORCE INDEX(PRIMARY) WHERE id IN ({marks})"),
            ids.into_iter().map(Int).collect::<Vec<_>>(),
        )
        .await?;
    Ok(found.into_iter().map(|row| row.id).collect())
}

pub(super) fn installations(
    plugins: &[PluginRow],
    rows: Vec<InstalledKindRow>,
    existing_catalog_ids: &BTreeSet<i64>,
) -> BTreeMap<String, InstalledKindRow> {
    let catalogs = catalog_identities(&rows);
    let canonical: BTreeSet<_> = plugins
        .iter()
        .map(|plugin| super::super::auto_update::kind_name(OFFICIAL_CATALOG, &plugin.slug))
        .collect();
    let by_id: BTreeMap<_, _> = plugins.iter().map(|plugin| (plugin.id, plugin)).collect();
    let by_key: BTreeMap<_, _> = plugins
        .iter()
        .map(|plugin| (plugin.slug.as_str(), plugin))
        .collect();
    let mut installations = BTreeMap::new();
    for row in rows.into_iter().filter(|row| row.kind == "InstalledPlugin") {
        if canonical.contains(&row.name) {
            installations.insert(row.name.clone(), row);
            continue;
        }
        let document = row.json.0.to_value();
        // Legacy repair may rename an arbitrary historical alias. Stable,
        // authoritative source identity survives both sides of that rename.
        let plugin = document["spec"]["pluginId"]
            .as_i64()
            .and_then(|id| by_id.get(&id))
            .or_else(|| installation_key(&document, &catalogs).and_then(|key| by_key.get(key)))
            .or_else(|| {
                let id = document["spec"]["pluginId"].as_i64()?;
                if existing_catalog_ids.contains(&id) {
                    return None;
                }
                // A missing modern catalog can be repaired by the ordinary key/marketplace
                // flow. Retain its intent before that rename; never take over its package.
                modern_key(&document, plugins).and_then(|key| by_key.get(key))
            });
        if let Some(plugin) = plugin {
            installations
                .entry(super::super::auto_update::kind_name(
                    OFFICIAL_CATALOG,
                    &plugin.slug,
                ))
                .or_insert(row);
        }
    }
    installations
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct LegacyDocument {
    spec: LegacySpec,
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LegacySpec {
    plugin_id: Option<serde::de::IgnoredAny>,
    release_id: Option<serde::de::IgnoredAny>,
    update_policy: Option<String>,
    source: LegacySource,
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LegacySource {
    #[serde(rename = "type")]
    kind: String,
    provider_key: String,
    plugin_key: String,
    catalog_item_id: String,
}

struct ManualCandidate {
    installed_id: i64,
    key: String,
    catalog_id: i64,
}

fn manual_candidate(row: &InstalledKindRow) -> Option<ManualCandidate> {
    let spec = row.json.0.project::<LegacyDocument>()?.spec;
    if spec.plugin_id.is_some()
        || spec.release_id.is_some()
        || spec.update_policy.as_deref() == Some("auto")
        || spec.source.kind != "marketplace"
        || spec.source.provider_key != "wegent-marketplace"
        || !builtin_plugin_names().contains(&spec.source.plugin_key)
    {
        return None;
    }
    Some(ManualCandidate {
        installed_id: row.id,
        catalog_id: spec.source.catalog_item_id.parse().ok()?,
        key: spec.source.plugin_key,
    })
}

/// A name-only catalog repair must not replace an explicitly retained old package.
pub(in crate::plugins_installed) async fn manual_installations_on<Q: MysqlExecutor>(
    query: &mut Q,
    rows: &[InstalledKindRow],
) -> MysqlResult<BTreeSet<i64>> {
    let candidates: Vec<_> = rows.iter().filter_map(manual_candidate).collect();
    if candidates.is_empty() {
        return Ok(BTreeSet::new());
    }
    let catalogs = referenced_catalog_ids(
        query,
        candidates
            .iter()
            .map(|candidate| candidate.catalog_id)
            .collect(),
    )
    .await?;
    let catalogs = catalog_identities(&catalogs);
    Ok(candidates
        .into_iter()
        .filter_map(|candidate| {
            (catalogs.get(&candidate.catalog_id) == Some(&candidate.key))
                .then_some(candidate.installed_id)
        })
        .collect())
}

/// Resolve only the system catalog IDs actually cited by candidate installation rows.
pub(super) async fn referenced_catalogs<Q: MysqlExecutor>(
    query: &mut Q,
    rows: &[InstalledKindRow],
) -> MysqlResult<Vec<InstalledKindRow>> {
    let ids = rows
        .iter()
        .filter_map(|row| {
            let spec = row.json.0.project::<LegacyDocument>()?.spec;
            if spec.plugin_id.is_some()
                || spec.release_id.is_some()
                || spec.source.kind != "marketplace"
                || spec.source.provider_key != "wegent-marketplace"
                || !builtin_plugin_names().contains(&spec.source.plugin_key)
            {
                return None;
            }
            spec.source
                .catalog_item_id
                .parse::<i64>()
                .ok()
                .filter(|id| *id > 0)
        })
        .collect();
    referenced_catalog_ids(query, ids).await
}

async fn referenced_catalog_ids<Q: MysqlExecutor>(
    query: &mut Q,
    ids: BTreeSet<i64>,
) -> MysqlResult<Vec<InstalledKindRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let marks = vec!["?"; ids.len()].join(",");
    query.fetch_all(format!("SELECT {KIND_COLUMNS} FROM kinds FORCE INDEX(PRIMARY) WHERE id IN ({marks}) AND user_id=0 AND kind='PluginMarketplaceItem' AND namespace='default' ORDER BY id"),ids.into_iter().map(Int).collect::<Vec<_>>()).await
}
