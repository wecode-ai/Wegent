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
const REFRESH: &str = "SELECT IF(JSON_LENGTH(`json`,'$.plugins')>0 AND JSON_EXTRACT(`json`,'$.revision')=?,JSON_EXTRACT('null','$'),`json`) AS grants_json FROM kinds WHERE user_id=? AND kind='ManagedPluginGrants' AND namespace='default' AND name='desktop' AND is_active=1 LIMIT 1";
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
    version: String,
    release: Release,
}
#[derive(Default, Deserialize, Serialize)]
struct Grants {
    revision: u32,
    plugins: BTreeMap<String, String>,
}
#[derive(FromMysqlRow)]
struct Row {
    json: Json<Grants>,
}
#[derive(FromMysqlRow)]
struct Refresh {
    grants_json: Json<Option<Grants>>,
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
    versions: BTreeMap<String, String>,
}
#[derive(Serialize)]
struct Selection {
    catalog: BTreeMap<String, Vec<String>>,
    versions: BTreeMap<String, String>,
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
    entries: Arc<Catalog>,
}

async fn catalog() -> Result<Arc<Catalog>, FastApiError> {
    static CACHE: Mutex<Option<Snapshot>> = Mutex::new(None);
    let Some(dir) = DIRECTORY.as_ref() else {
        return Ok(Arc::default());
    };
    tokio::task::spawn_blocking(move || {
        let mut cache = CACHE.lock().map_err(unavailable)?;
        let file = std::fs::File::open(dir.join("catalog.json")).map_err(unavailable)?;
        let metadata = file.metadata().map_err(unavailable)?;
        let modified = metadata.modified().map_err(unavailable)?;
        let size = metadata.len();
        if let Some(snapshot) = cache.as_ref()
            && snapshot.modified == modified
            && snapshot.size == size
        {
            return Ok(snapshot.entries.clone());
        }
        let entries =
            Arc::new(serde_json::from_reader(std::io::BufReader::new(file)).map_err(unavailable)?);
        *cache = Some(Snapshot {
            modified,
            size,
            entries: Arc::clone(&entries),
        });
        Ok(entries)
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
        for (id, version) in &self.plugins {
            let release = catalog
                .get(id)
                .and_then(|e| e.releases.get(version))
                .ok_or_else(|| FastApiError::not_found("Unknown plugin release"))?;
            size = size.saturating_add(release.bytes).saturating_add(1);
            if size > 990001 {
                return Err(FastApiError::detail(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Combined plugins exceed desktop response budget",
                ));
            }
            plugins.insert(
                id.clone(),
                BundleSelection {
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
            .iter()
            .map(|(id, entry)| (id.clone(), entry.releases.keys().cloned().collect()))
            .collect(),
        versions: current.plugins,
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
    let available = if change.versions.is_empty() {
        Arc::default()
    } else {
        catalog().await?
    };
    let next = Grants {
        revision: change
            .revision
            .checked_add(1)
            .ok_or_else(FastApiError::internal)?,
        plugins: change.versions,
    };
    next.resolve(&available)?;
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
        plugin.digest = digest;
        plugins.push(Arc::new(plugin));
    }
    Ok(plugins)
}

pub(crate) async fn deliver(
    state: &AppState,
    user_id: i32,
    known: Option<&str>,
) -> Result<crate::users_me::ManagedPlugins, FastApiError> {
    let dir = DIRECTORY.as_ref().ok_or_else(FastApiError::internal)?;
    let prefix = format!("grants-{user_id}-");
    let known_revision = known
        .and_then(|s| s.strip_prefix(&prefix))
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let row: Option<Refresh> = state
        .mysql
        .fetch_optional(REFRESH, (known_revision, user_id))
        .await
        .map_err(unavailable)?;
    let current = match row {
        None => Grants::default(),
        Some(Refresh {
            grants_json: Json(Some(current)),
        }) => current,
        Some(Refresh {
            grants_json: Json(None),
        }) => {
            return Ok(crate::users_me::ManagedPlugins {
                user_id,
                revision: None,
                plugins: None,
            });
        }
    };
    let revision = (!current.plugins.is_empty()).then(|| format!("{prefix}{}", current.revision));
    let plugins = if current.plugins.is_empty() {
        Some(vec![])
    } else {
        let selected = current.resolve(catalog().await?.as_ref())?;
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
            plugins: BTreeMap::from([("one".into(), "1.0.0".into())]),
        };
        let current = change.resolve(&catalog).unwrap();
        assert_eq!(current["one"].release.digest, "first");
        change.plugins.insert("two".into(), "1.0.0".into());
        assert!(change.resolve(&catalog).is_err());
        change.plugins.insert("two".into(), "2.0.0".into());
        assert!(change.resolve(&catalog).is_err());
        change.plugins.clear();
        assert!(change.resolve(&catalog).unwrap().is_empty());
    }
}
