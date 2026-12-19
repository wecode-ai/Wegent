//! Account-owned grants are separate from editable preferences and public resource kinds.
use crate::{
    auth::SessionUser, http_compat::FastApiError, state::AppState, user_profile::ManagedPlugin,
};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
    time::SystemTime,
};

static DIRECTORY: LazyLock<Option<PathBuf>> = LazyLock::new(|| {
    std::env::var_os("WEGENT_MANAGED_PLUGIN_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
});
const READ: &str = "SELECT `json` FROM kinds WHERE user_id=? AND kind='ManagedPluginGrants' AND namespace='default' AND name='desktop' AND is_active=1 LIMIT 1";
const ELIGIBLE: &str = "SELECT user_id AS id FROM kinds WHERE user_id=? AND kind='ManagedPluginGrants' AND namespace='default' AND name='desktop' AND is_active=1 AND JSON_LENGTH(`json`, '$.plugins')>0 LIMIT 1";
const UPDATE: &str = "UPDATE kinds SET `json`=?,updated_at=NOW() WHERE user_id=? AND kind='ManagedPluginGrants' AND namespace='default' AND name='desktop' AND is_active=1";
const INSERT: &str = "INSERT INTO kinds (user_id,kind,namespace,name,`json`,is_active,created_at,updated_at) VALUES (?,'ManagedPluginGrants','default','desktop',?,1,NOW(),NOW())";

#[derive(Deserialize, Serialize, Clone)]
struct Release {
    digest: String,
    bytes: usize,
}
#[derive(Deserialize)]
struct Entry {
    releases: BTreeMap<String, Release>,
}
type Catalog = BTreeMap<String, Entry>;
struct BundleSelection {
    enabled_by_default: bool,
    version: String,
    release: Release,
}
#[derive(Default, Deserialize, Serialize)]
struct Grants {
    revision: u32,
    #[serde(deserialize_with = "read_defaults")]
    plugins: BTreeMap<String, bool>,
}

fn read_defaults<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<BTreeMap<String, bool>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Stored {
        Defaults(BTreeMap<String, bool>),
        Pinned(BTreeMap<String, String>),
    }
    Ok(match Stored::deserialize(d)? {
        Stored::Defaults(defaults) => defaults,
        Stored::Pinned(old) => old.into_keys().map(|id| (id, false)).collect(),
    })
}
#[derive(FromMysqlRow)]
struct Row {
    json: Json<Grants>,
}
#[derive(FromMysqlRow)]
struct Account {
    id: i32,
}
#[derive(Deserialize)]
struct Target {
    user_id: i32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    user_id: i32,
    revision: u32,
    defaults: BTreeMap<String, bool>,
}
#[derive(Serialize)]
struct Selection {
    catalog: BTreeMap<String, String>,
    defaults: BTreeMap<String, bool>,
    revision: u32,
}

fn unavailable(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(
        "Managed plugin operation failed: {}",
        std::any::type_name_of_val(&error)
    );
    FastApiError::internal()
}

struct Snapshot {
    modified: SystemTime,
    size: u64,
    entries: Catalog,
}

async fn catalog() -> Result<Arc<Snapshot>, FastApiError> {
    static CACHE: Mutex<Option<Arc<Snapshot>>> = Mutex::new(None);
    let Some(dir) = DIRECTORY.as_ref() else {
        return Ok(Arc::new(Snapshot {
            modified: SystemTime::UNIX_EPOCH,
            size: 0,
            entries: Catalog::new(),
        }));
    };
    tokio::task::spawn_blocking(move || {
        let mut file = std::fs::File::open(dir.join("catalog.json")).map_err(unavailable)?;
        let metadata = file.metadata().map_err(unavailable)?;
        let modified = metadata.modified().map_err(unavailable)?;
        let size = metadata.len();
        let mut cache = CACHE.lock().map_err(unavailable)?;
        if let Some(snapshot) = cache.as_ref()
            && snapshot.modified == modified
            && snapshot.size == size
        {
            return Ok(snapshot.clone());
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut file, &mut bytes).map_err(unavailable)?;
        let entries: Catalog = serde_json::from_slice(&bytes).map_err(unavailable)?;
        if entries.values().any(|entry| entry.releases.len() != 1) {
            return Err(FastApiError::internal());
        }
        let snapshot = Arc::new(Snapshot {
            modified,
            size,
            entries,
        });
        *cache = Some(snapshot.clone());
        Ok(snapshot)
    })
    .await
    .map_err(unavailable)?
}

pub(crate) fn enabled() -> bool {
    DIRECTORY.is_some()
}

async fn grants(mysql: &impl Mysql, user_id: i32) -> Result<Grants, FastApiError> {
    let row: Option<Row> = mysql
        .fetch_optional(READ, (user_id,))
        .await
        .map_err(unavailable)?;
    Ok(row.map(|r| r.json.0).unwrap_or_default())
}

pub(crate) async fn eligible(state: &AppState, user_id: i32) -> bool {
    if !enabled() {
        return false;
    }
    match tokio::time::timeout(
        std::time::Duration::from_millis(500),
        state
            .mysql
            .fetch_optional::<_, _, Account>(ELIGIBLE, (user_id,)),
    )
    .await
    {
        Ok(Ok(row)) => row.is_some(),
        _ => {
            tracing::warn!("Unable to load account plugin eligibility");
            false
        }
    }
}

impl Grants {
    fn resolve(
        &self,
        catalog: &Catalog,
    ) -> Result<BTreeMap<String, BundleSelection>, FastApiError> {
        let mut size = 0usize;
        let mut plugins = BTreeMap::new();
        for (id, enabled) in &self.plugins {
            let Some(entry) = catalog.get(id) else {
                continue;
            };
            let (version, release) = entry
                .releases
                .first_key_value()
                .ok_or_else(FastApiError::internal)?;
            size = size.saturating_add(release.bytes).saturating_add(28);
            if size > 990028 {
                return Err(FastApiError::detail(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Combined plugins exceed desktop response budget",
                ));
            }
            plugins.insert(
                id.clone(),
                BundleSelection {
                    enabled_by_default: *enabled,
                    version: version.clone(),
                    release: release.clone(),
                },
            );
        }
        Ok(plugins)
    }
}

#[brz_http_server::get("/api/admin/managed-plugins")]
async fn list(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    query: Query<Target>,
) -> Result<Selection, FastApiError> {
    crate::admin_users::require_admin(&user.role)?;
    let current = grants(&state.mysql, query.user_id).await?;
    Ok(Selection {
        catalog: catalog()
            .await?
            .entries
            .iter()
            .filter_map(|(id, entry)| Some((id.clone(), entry.releases.keys().next()?.clone())))
            .collect(),
        defaults: current.plugins,
        revision: current.revision,
    })
}

#[brz_http_server::put("/api/admin/managed-plugins")]
async fn save(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    crate::admin_users::require_admin(&user.role)?;
    let change: Change = serde_json::from_value(body).map_err(|_| {
        FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid plugin grants")
    })?;
    let available = if change.defaults.is_empty() {
        None
    } else {
        Some(catalog().await?)
    };
    let next = Grants {
        revision: change
            .revision
            .checked_add(1)
            .ok_or_else(FastApiError::internal)?,
        plugins: change.defaults,
    };
    if let Some(snapshot) = &available {
        next.resolve(&snapshot.entries)?;
    }
    let id = change.user_id;
    let revision = change.revision;
    // Serialize the first grant too: there may not be a resource row to lock yet.
    let written = state
        .mysql
        .with_transaction(async |tx| {
            let account: Option<Account> = tx
                .fetch_optional("SELECT id FROM users WHERE id=? FOR UPDATE", (id,))
                .await?;
            if account.map(|a| a.id) != Some(id) {
                return Ok(None);
            }
            let row: Option<Row> = tx.fetch_optional(READ, (id,)).await?;
            if row.as_ref().map_or(0, |r| r.json.0.revision) != revision {
                return Ok(Some(false));
            }
            if let Some(snapshot) = &available
                && next.plugins.keys().any(|id| {
                    !snapshot.entries.contains_key(id)
                        && !row
                            .as_ref()
                            .is_some_and(|r| r.json.0.plugins.contains_key(id))
                })
            {
                return Ok(Some(false));
            }
            if row.is_some() {
                tx.execute(UPDATE, (Json(next), id)).await?;
            } else {
                tx.execute(INSERT, (id, Json(next))).await?;
            }
            Ok(Some(true))
        })
        .await
        .map_err(unavailable)?;
    match written {
        None => Err(FastApiError::not_found("User not found")),
        Some(false) => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Reload plugin grants before saving",
        )),
        Some(true) => Ok(serde_json::json!({"revision":revision+1})),
    }
}

fn load(
    dir: &std::path::Path,
    selected: BTreeMap<String, BundleSelection>,
) -> Result<Vec<Arc<ManagedPlugin>>, FastApiError> {
    let mut plugins = Vec::new();
    for (id, grant) in selected {
        let digest = grant.release.digest;
        if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(FastApiError::internal());
        }
        let data = std::fs::read(dir.join(format!("{digest}.json"))).map_err(unavailable)?;
        if data.len() != grant.release.bytes {
            return Err(FastApiError::internal());
        }
        let mut plugin: ManagedPlugin = serde_json::from_slice(&data).map_err(unavailable)?;
        if plugin.id != id || plugin.version != grant.version {
            return Err(FastApiError::internal());
        }
        plugin.enabled_by_default = grant.enabled_by_default;
        plugin.digest = digest;
        plugins.push(Arc::new(plugin));
    }
    Ok(plugins)
}

fn release_revision(
    user_id: i32,
    revision: u32,
    selected: &BTreeMap<String, BundleSelection>,
) -> Option<String> {
    if selected.is_empty() {
        return None;
    }
    let mut hashes = String::with_capacity(selected.len() * 64);
    for selection in selected.values() {
        hashes.push_str(&selection.release.digest);
    }
    let fingerprint = wegent_identity::flexible_auth::hex_sha256(hashes.as_bytes());
    Some(format!("grants-{user_id}-{revision}-{fingerprint}"))
}

pub(crate) async fn deliver(
    state: &AppState,
    user_id: i32,
    known: Option<&str>,
) -> Result<crate::users_me::ManagedPlugins, FastApiError> {
    let dir = DIRECTORY.as_ref().ok_or_else(FastApiError::internal)?;
    let current = grants(&state.mysql, user_id).await?;
    let selected = if current.plugins.is_empty() {
        BTreeMap::new()
    } else {
        current.resolve(&catalog().await?.entries)?
    };
    let revision = release_revision(user_id, current.revision, &selected);
    let plugins = if selected.is_empty() {
        Some(vec![])
    } else if known == revision.as_deref() {
        None
    } else {
        Some(
            tokio::task::spawn_blocking(move || load(dir, selected))
                .await
                .map_err(unavailable)??,
        )
    };
    Ok(crate::users_me::ManagedPlugins {
        user_id,
        revision,
        plugins,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    #[tokio::test]
    async fn reads_are_scoped_to_the_authenticated_account() {
        let mysql = KindQueryCapture::default();
        for id in [42, 73] {
            let current = grants(&mysql, id).await.unwrap();
            assert!(current.plugins.is_empty());
        }
        let ids: Vec<_> = mysql.queries().iter().map(|q| q.first_integer).collect();
        assert_eq!(ids, [Some(42), Some(73)]);
    }

    #[test]
    fn only_catalog_releases_within_the_manifest_budget_can_be_granted() {
        let catalog: Catalog = serde_json::from_value(serde_json::json!({
            "one":{"releases":{"1.0.0":{"digest":"first","bytes":600000}}},
            "two":{"releases":{"2.0.0":{"digest":"second","bytes":500000}}}
        }))
        .unwrap();
        let mut change = Grants {
            revision: 4,
            plugins: BTreeMap::from([("one".into(), true)]),
        };
        let current = change.resolve(&catalog).unwrap();
        assert_eq!(current["one"].release.digest, "first");
        let old: Grants = serde_json::from_value(
            serde_json::json!({"revision":1,"plugins":{"one":"0.9.0","retired":"1.0.0"}}),
        )
        .unwrap();
        let available = old.resolve(&catalog).unwrap();
        assert_eq!(available.len(), 1);
        assert_eq!(available["one"].version, "1.0.0");
        assert_eq!(
            serde_json::to_value(&old).unwrap()["plugins"],
            serde_json::json!({"one":false,"retired":false})
        );
        let before = release_revision(42, 4, &current);
        let mut upgraded = current;
        upgraded.get_mut("one").unwrap().release.digest = "upgrade".into();
        assert_ne!(before, release_revision(42, 4, &upgraded));
        assert!(upgraded["one"].enabled_by_default);
        assert!(!available["one"].enabled_by_default);
        change.plugins.insert("two".into(), false);
        assert!(change.resolve(&catalog).is_err());
        change.plugins.clear();
        assert!(change.resolve(&catalog).unwrap().is_empty());
    }
}
