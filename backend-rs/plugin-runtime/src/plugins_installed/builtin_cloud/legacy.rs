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

pub(super) fn catalog_names() -> BTreeSet<String> {
    builtin_plugin_names()
        .iter()
        .map(|name| kind_name(name))
        .collect()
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

pub(super) fn installations(
    plugins: &[PluginRow],
    rows: Vec<InstalledKindRow>,
) -> BTreeMap<String, InstalledKindRow> {
    let catalogs = catalog_identities(&rows);
    let canonical: BTreeSet<_> = plugins
        .iter()
        .map(|plugin| super::super::auto_update::kind_name(OFFICIAL_CATALOG, &plugin.slug))
        .collect();
    let legacy: BTreeMap<_, _> = plugins
        .iter()
        .map(|plugin| (kind_name(&plugin.slug), plugin))
        .collect();
    let mut installations = BTreeMap::new();
    for row in rows.into_iter().filter(|row| row.kind == "InstalledPlugin") {
        if canonical.contains(&row.name) {
            installations.insert(row.name.clone(), row);
            continue;
        }
        let Some(plugin) = legacy.get(&row.name) else {
            continue;
        };
        let document = row.json.0.to_value();
        if document["spec"]["pluginId"].as_i64() == Some(plugin.id)
            || installation_key(&document, &catalogs) == Some(plugin.slug.as_str())
        {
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

fn manual_candidate(row: &InstalledKindRow, names: &BTreeSet<String>) -> Option<ManualCandidate> {
    if !names.contains(&row.name) {
        return None;
    }
    let spec = row.json.0.project::<LegacyDocument>()?.spec;
    if spec.plugin_id.is_some()
        || spec.release_id.is_some()
        || spec.update_policy.as_deref() == Some("auto")
        || spec.source.kind != "marketplace"
        || spec.source.provider_key != "wegent-marketplace"
        || !builtin_plugin_names().contains(&spec.source.plugin_key)
        || row.name != kind_name(&spec.source.plugin_key)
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
pub(in crate::plugins_installed) async fn manual_installations_on<Q: MysqlQuery>(
    query: &mut Q,
    rows: &[InstalledKindRow],
) -> MysqlResult<BTreeSet<i64>> {
    let legacy_names = catalog_names();
    let candidates: Vec<_> = rows
        .iter()
        .filter_map(|row| manual_candidate(row, &legacy_names))
        .collect();
    if candidates.is_empty() {
        return Ok(BTreeSet::new());
    }
    let names: BTreeSet<_> = candidates
        .iter()
        .map(|candidate| kind_name(&candidate.key))
        .collect();
    let marks = vec!["?"; names.len()].join(",");
    let catalogs: Vec<InstalledKindRow> = query.fetch_all(format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=0 AND kind='PluginMarketplaceItem' AND namespace='default' AND name IN ({marks})"
    ), names.into_iter().map(Str).collect::<Vec<_>>()).await?;
    let catalogs = catalog_identities(&catalogs);
    Ok(candidates
        .into_iter()
        .filter_map(|candidate| {
            (catalogs.get(&candidate.catalog_id) == Some(&candidate.key))
                .then_some(candidate.installed_id)
        })
        .collect())
}
