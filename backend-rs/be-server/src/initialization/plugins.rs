//! Publish packaged system plugins into the Kind-backed marketplace.

use anyhow::{Context, Result, ensure};
use brz_mysql::{FromMysqlRow, Json, MysqlService, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Cursor, Read as _};
use std::path::{Path, PathBuf};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_plugin_package as package;
use wegent_resource_store::kind_rows::KIND_COLUMNS;

const BUILTINS: &[&str] = &["wegent-sites", "weibo-miniapp-h5-develop-agent"];

fn convert(manifest: &Value, claude: bool) -> Value {
    let common = [
        "name",
        "version",
        "description",
        "author",
        "homepage",
        "repository",
        "license",
        "keywords",
        "skills",
        "mcpServers",
        "connectors",
    ];
    let extra = [
        "commands",
        "agents",
        "hooks",
        "outputStyles",
        "lspServers",
        "experimental",
        "dependencies",
        "userConfig",
        "channels",
        "themes",
        "monitors",
    ];
    let mut result = json!({});
    for (key, value) in manifest.as_object().expect("validated plugin manifest") {
        if common.contains(&key.as_str()) || (claude && extra.contains(&key.as_str())) {
            result[key] = value.clone();
        }
    }
    if claude && !crate::json_compat::python_truthy(&result["description"]) {
        if let Some(description) = manifest["interface"]
            .get("shortDescription")
            .or_else(|| manifest["interface"].get("longDescription"))
        {
            result["description"] = description.clone();
        }
    } else if !claude {
        let mut interface = json!({});
        if crate::json_compat::python_truthy(&manifest["displayName"]) {
            interface["displayName"] = manifest["displayName"].clone();
        }
        if crate::json_compat::python_truthy(&manifest["description"]) {
            interface["shortDescription"] = manifest["description"].clone();
        }
        if interface.as_object().is_some_and(|v| !v.is_empty()) {
            result["interface"] = interface;
        }
    }
    result
}

struct Plugin {
    bytes: Vec<u8>,
    files: BTreeMap<String, package::File>,
    manifest: Value,
    components: Value,
    interface: Value,
}

impl Plugin {
    fn has_same_archive_contents(&self, stored: &[u8]) -> bool {
        if self.bytes == stored {
            return true;
        }
        let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(stored)) else {
            return false;
        };
        // Retain the previous package if only its ZIP encoding differs.
        // Compare every file, including its permission bits.
        archive.len() == self.files.len()
            && self.files.iter().all(|(name, expected)| {
                let Ok(mut file) = archive.by_name(name) else {
                    return false;
                };
                if !file.is_file()
                    || file.size() != expected.bytes.len() as u64
                    || file.unix_mode().map(|mode| mode & 0o7777) != Some(expected.mode)
                {
                    return false;
                }
                let mut bytes = Vec::with_capacity(expected.bytes.len());
                file.by_ref()
                    .take(expected.bytes.len() as u64 + 1)
                    .read_to_end(&mut bytes)
                    .is_ok()
                    && bytes == expected.bytes
            })
    }
}

#[derive(FromMysqlRow)]
struct StoredPackage {
    #[mysql(rename = "skill_binaries_binary_data")]
    bytes: Vec<u8>,
    #[mysql(rename = "skill_binaries_file_size")]
    size: i64,
    #[mysql(rename = "skill_binaries_file_hash")]
    hash: String,
    #[mysql(rename = "skill_binaries_type")]
    kind: String,
    #[mysql(rename = "skill_binaries_file_name")]
    filename: String,
}

#[derive(FromMysqlRow)]
struct CatalogRow {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_json")]
    json: Json<Value>,
    #[mysql(rename = "kinds_is_active")]
    is_active: Option<i8>,
}

impl CatalogRow {
    fn is_active(&self) -> bool {
        self.is_active.unwrap_or_default() != 0
    }
}

fn package_query(id: i64) -> String {
    format!(
        "SELECT skill_binaries.id AS skill_binaries_id, skill_binaries.kind_id AS skill_binaries_kind_id, \
    skill_binaries.binary_data AS skill_binaries_binary_data, \
    skill_binaries.file_size AS skill_binaries_file_size, \
    skill_binaries.file_hash AS skill_binaries_file_hash, \
    skill_binaries.type AS skill_binaries_type, \
    skill_binaries.file_name AS skill_binaries_file_name, \
    skill_binaries.created_at AS skill_binaries_created_at \
    FROM skill_binaries WHERE skill_binaries.kind_id = {id} LIMIT 1"
    )
}

fn load(directory: &Path, name: &str) -> Result<Plugin> {
    const CODEX: &str = ".codex-plugin/plugin.json";
    const CLAUDE: &str = ".claude-plugin/plugin.json";
    let mut entries = super::skills::directory_entries(directory, "")?;
    entries.retain(|(name, _, _)| name.split('/').next_back() != Some(".DS_Store"));
    let read = |path: &str| -> Result<Option<Value>> {
        entries
            .iter()
            .find(|(name, _, _)| name == path)
            .map(|(_, bytes, _)| serde_json::from_slice(bytes).map_err(Into::into))
            .transpose()
    };
    let codex = read(CODEX)?;
    let claude = read(CLAUDE)?;
    let source = codex
        .as_ref()
        .or(claude.as_ref())
        .context("built-in plugin manifest is missing")?
        .clone();
    ensure!(source.is_object(), "plugin manifest must be an object");
    for manifest in codex.iter().chain(claude.iter()) {
        ensure!(
            manifest["name"].as_str().map(str::trim) == Some(name),
            "built-in plugin name mismatch"
        );
    }
    let codex = codex.unwrap_or_else(|| convert(&source, false));
    let claude = convert(claude.as_ref().unwrap_or(&codex), true);
    entries.retain(|(name, _, _)| name != CODEX && name != CLAUDE);
    entries.push((CODEX.into(), serde_json::to_vec(&codex)?, 0o644));
    entries.push((CLAUDE.into(), serde_json::to_vec(&claude)?, 0o644));
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let bytes = super::skills::package(&entries)?;
    ensure!(
        bytes.len() <= package::MAXIMUM,
        "Plugin package is too large"
    );
    // Built-in publication uses the ordinary package parser, not the stricter
    // upstream security scanner. Entries were read from the selected directory.
    let mut files = BTreeMap::new();
    for (path, content, mode) in &entries {
        package::normalize(path)?;
        files.insert(
            path.clone(),
            package::File {
                bytes: content.clone(),
                mode: *mode,
                directory: false,
                modified: None,
            },
        );
    }
    let components = package::components(&files, "", &codex)?;
    let interface = if codex["interface"].is_object() {
        package::interface(&files, "", &codex["interface"])?
    } else {
        Value::Null
    };
    Ok(Plugin {
        bytes,
        files,
        manifest: codex,
        components,
        interface,
    })
}

fn author(value: &Value) -> Value {
    if value.is_string() {
        return value.clone();
    }
    if value.is_object() {
        let name = value["name"].as_str().unwrap_or("").trim();
        let email = value["email"].as_str().unwrap_or("").trim();
        if !name.is_empty() && !email.is_empty() {
            return json!(format!("{name} <{email}>"));
        }
        if !name.is_empty() || !email.is_empty() {
            return json!(format!("{name}{email}"));
        }
    }
    Value::Null
}

async fn publish(mysql: &MysqlService, directory: PathBuf, name: &'static str) -> Result<()> {
    let parsed = prepare(directory, name).await?;
    let id = mysql
        .with_transaction(async |tx| publish_transaction(tx, &parsed, name).await)
        .await?;
    log_publication(mysql, id, name).await
}

async fn prepare(directory: PathBuf, name: &'static str) -> Result<Plugin> {
    tokio::task::spawn_blocking(move || load(&directory, name)).await?
}

fn safe_kind_name(name: &str) -> String {
    let cleaned = regex::Regex::new(r"[^a-zA-Z0-9_.-]+")
        .unwrap()
        .replace_all(name.trim(), "-")
        .trim_matches('-')
        .to_owned();
    let name_hash = format!("{:x}", Sha256::digest(name.as_bytes()));
    format!(
        "{}-{}",
        cleaned
            .chars()
            .take(89)
            .collect::<String>()
            .trim_end_matches('-'),
        &name_hash[..10]
    )
}

async fn publish_transaction(
    tx: &mut impl MysqlTransaction,
    parsed: &Plugin,
    name: &str,
) -> brz_mysql::MysqlResult<i64> {
    let safe_name = safe_kind_name(name);
    let rows: Vec<CatalogRow> = tx
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 \
                 AND kinds.kind = 'PluginMarketplaceItem' AND kinds.namespace = 'default'"
            ),
            (),
        )
        .await?;
    let (id, was_active) = match rows.iter().find(|row| row.json.0["spec"]["name"] == name) {
        Some(row) => (row.id, row.is_active()),
        None => (
            super::insert_kind(
                tx,
                "PluginMarketplaceItem",
                &safe_name,
                "default",
                &json!({}),
            )
            .await?,
            true,
        ),
    };
    let stored: Option<StoredPackage> = tx.fetch_optional(package_query(id), ()).await?;
    let retained = stored
        .as_ref()
        .filter(|stored| parsed.has_same_archive_contents(&stored.bytes));
    let bytes = retained.map_or(parsed.bytes.as_slice(), |stored| stored.bytes.as_slice());
    let filename = format!("{name}.zip");
    let digest = format!("{:x}", Sha256::digest(bytes));
    let size = bytes.len() as i64;
    let payload = marketplace_payload(parsed, name, &safe_name, id, &digest, size, &filename);
    let payload = crate::json_compat::python_json_value(&payload);
    if was_active {
        tx.execute(
            "UPDATE kinds SET json = ?, updated_at = NOW() WHERE kinds.id = ?",
            (payload, id),
        )
        .await?;
    } else {
        tx.execute(
            "UPDATE kinds SET json = ?, is_active = true, updated_at = NOW() WHERE kinds.id = ?",
            (payload, id),
        )
        .await?;
    }
    if !retained.is_some_and(|stored| {
        stored.size == size
            && stored.hash == digest
            && stored.kind == "plugin"
            && stored.filename == filename
    }) {
        super::skills::binary(tx, id, bytes, size, &digest, &filename, "plugin").await?;
    }
    Ok(id)
}

fn marketplace_payload(
    parsed: &Plugin,
    name: &str,
    safe_name: &str,
    id: i64,
    digest: &str,
    size: i64,
    filename: &str,
) -> Value {
    let manifest = &parsed.manifest;
    let display = manifest["displayName"]
        .as_str()
        .or_else(|| manifest["interface"]["displayName"].as_str())
        .unwrap_or(name);
    let description = manifest["description"]
        .as_str()
        .or_else(|| manifest["interface"]["shortDescription"].as_str())
        .or_else(|| manifest["interface"]["longDescription"].as_str())
        .unwrap_or("");
    json!({
        "apiVersion": "agent.wecode.io/v1",
        "kind": "PluginMarketplaceItem",
        "metadata": {"name": safe_name, "namespace": "default"},
        "spec": {
            "id": id, "remotePluginId": format!("wegent~Plugin_{id}"), "name": name,
            "displayName": display, "description": description,
            "version": manifest["version"], "author": author(&manifest["author"]),
            "visibility": "workspace", "featured": true, "manifest": manifest,
            "components": parsed.components, "interface": parsed.interface,
            "packageRef": {"storageKey": format!("skill-binaries/{id}"), "checksum": format!("sha256:{digest}"), "sizeBytes": size},
            "sourcePayload": {"filename": filename}, "ownerUserId": 0
        },
        "status": {"state": "Available"}
    })
}

async fn log_publication(mysql: &MysqlService, id: i64, name: &str) -> Result<()> {
    let (version, installed) = transaction_outcome::run(
        mysql,
        async |tx| {
            let summary = publication_summary(tx, id, name).await?;
            Ok(Completion::Rollback(summary))
        },
        || anyhow::anyhow!("built-in plugin publication refresh transaction failed"),
    )
    .await?;
    tracing::info!(
        plugin = name,
        version,
        marketplace_id = id,
        installed,
        "built-in plugin published"
    );
    Ok(())
}

async fn publication_summary(
    tx: &mut impl MysqlTransaction,
    id: i64,
    name: &str,
) -> brz_mysql::MysqlResult<(String, bool)> {
    #[derive(FromMysqlRow)]
    struct Published {
        json: Json<Value>,
    }
    let row: Published = tx
        .fetch_one(
            format!(
                "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
                 kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at \
                 FROM kinds WHERE kinds.id = {id}"
            ),
            (),
        )
        .await?;
    #[derive(FromMysqlRow)]
    struct Installed {
        #[mysql(rename = "kinds_json")]
        json: Json<Value>,
        #[mysql(rename = "kinds_is_active")]
        is_active: Option<i8>,
    }
    let installed: Vec<Installed> = tx
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 \
                 AND kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default'"
            ),
            (),
        )
        .await?;
    let catalog_id = id.to_string();
    let installed = installed.iter().find(|row| {
        let source = &row.json.0["spec"]["source"];
        source["type"] == "marketplace"
            && source["pluginKey"] == name
            && source["catalogItemId"] == catalog_id
    });
    let version = row.json.0["spec"]["version"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    Ok((
        version,
        installed.is_some_and(|r| r.is_active.unwrap_or_default() != 0),
    ))
}

async fn deactivate_legacy(tx: &mut impl MysqlTransaction) -> brz_mysql::MysqlResult<bool> {
    #[derive(FromMysqlRow)]
    struct Legacy {
        #[mysql(rename = "kinds_id")]
        id: i64,
        #[mysql(rename = "kinds_json")]
        json: Json<Value>,
    }
    let rows: Vec<Legacy> = tx
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'PluginMarketplaceItem' \
                 AND kinds.namespace = 'default' AND kinds.user_id != 0 AND kinds.is_active = true"
            ),
            (),
        )
        .await?;
    let mut changed = false;
    for row in rows.into_iter().filter(|row| {
        row.json.0["spec"]["name"]
            .as_str()
            .is_some_and(|name| BUILTINS.contains(&name))
    }) {
        tx.execute(
            "UPDATE kinds SET is_active = false, updated_at = NOW() WHERE kinds.id = ?",
            (row.id,),
        )
        .await?;
        changed = true;
    }
    Ok(changed)
}

pub(super) async fn apply(mysql: &MysqlService) -> Result<()> {
    let configured = PathBuf::from(
        crate::config::env_or_dotenv("BUILTIN_PLUGINS_DIR")
            .unwrap_or("/app/init_data/plugins".into()),
    );
    let directory = if configured.is_dir() || !configured.is_absolute() {
        configured
    } else {
        PathBuf::from("init_data/plugins")
    };
    sync_directory(mysql, directory).await
}

pub(super) async fn sync_directory(mysql: &MysqlService, directory: PathBuf) -> Result<()> {
    let mut staged = BUILTINS
        .iter()
        .map(|&name| (directory.join(name), name))
        .filter(|(path, _)| path.is_dir());
    // A read-only legacy scan shares the first publication transaction. A
    // deactivation commits first, even if preparing the package later fails.
    let first = transaction_outcome::run(
        mysql,
        async |tx| {
            if deactivate_legacy(tx).await? {
                return Ok(Completion::Commit(None));
            }
            let Some((path, name)) = staged.next() else {
                return Ok(Completion::Rollback(None));
            };
            let parsed = prepare(path, name).await?;
            let id = publish_transaction(tx, &parsed, name).await?;
            Ok(Completion::Commit(Some((id, name))))
        },
        || anyhow::anyhow!("built-in plugin inventory transaction failed"),
    )
    .await?;
    if let Some((id, name)) = first {
        log_publication(mysql, id, name).await?;
    }
    for (path, name) in staged {
        publish(mysql, path, name).await?;
    }
    Ok(())
}

/// Cloud defaults use modern PluginRelease rows, separately from legacy application connectors.
#[tracing::instrument(skip(mysql))]
pub(super) async fn publish_cloud_builtins(mysql: &MysqlService) -> Result<()> {
    let root = crate::config::env_or_dotenv("BUILTIN_CLOUD_PLUGINS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::initialization::resource_directory().join("bundled-plugins"));
    publish_cloud_builtins_at(mysql, &root).await.map(|_| ())
}

async fn publish_cloud_builtins_at(mysql: &MysqlService, root: &Path) -> Result<(usize, usize)> {
    if !root.is_dir() {
        tracing::info!(path = %root.display(), "cloud built-in plugin resources are not staged");
        return Ok((0, 0));
    }
    let build: Value = serde_json::from_slice(&std::fs::read(root.join("build.json"))?)?;
    let revision = build["sourceRevision"].as_str().unwrap_or_default();
    let sources: std::collections::BTreeMap<_, _> = build["plugins"]
        .as_array()
        .context("cloud built-in build index is missing")?
        .iter()
        .filter_map(|entry| Some((entry["name"].as_str()?, entry["sourceHash"].as_str()?)))
        .collect();
    #[derive(FromMysqlRow)]
    struct Published {
        slug: String,
        source_hash: Option<String>,
    }
    let names = wegent_plugin_runtime::builtin_plugin_names();
    let placeholders = vec!["?"; names.len()].join(",");
    let rows: Vec<Published> = mysql.fetch_all(format!(
        "SELECT p.slug, CAST(JSON_UNQUOTE(JSON_EXTRACT(r.scan_report_json, '$.provenance.sourceHash')) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci AS source_hash FROM plugins p JOIN plugin_releases r ON r.id=p.latest_release_id WHERE p.catalog_namespace='wework-official' AND p.owner_user_id=0 AND p.slug IN ({placeholders}) AND r.status='ready' AND r.scan_status='passed'"
    ), names.iter().cloned().collect::<Vec<_>>()).await?;
    let published: std::collections::BTreeMap<_, _> = rows
        .into_iter()
        .map(|row| (row.slug, row.source_hash))
        .collect();
    let mut prepared_count = 0;
    let mut skipped_count = 0;
    for name in wegent_plugin_runtime::builtin_plugin_names() {
        let Some(source_hash) = sources
            .get(name.as_str())
            .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        else {
            tracing::error!(plugin = %name, "cloud built-in source hash is missing or invalid");
            continue;
        };
        if published.get(name).and_then(Option::as_deref) == Some(*source_hash) {
            skipped_count += 1;
            continue;
        }
        prepared_count += 1;
        let directory = root.join("wework-personal/plugins").join(name);
        let package_name = name.clone();
        let result = async {
            let prepared = tokio::task::spawn_blocking(move || {
                let parsed = load(&directory, &package_name)?;
                wegent_plugin_catalog::prepare_bundled_official(parsed.bytes)
                    .map_err(|error| anyhow::anyhow!("{error:?}"))
            })
            .await??;
            wegent_plugin_catalog::publish_bundled_official(
                mysql,
                name,
                prepared,
                revision,
                source_hash,
            )
            .await
            .map_err(|error| anyhow::anyhow!("{error:?}"))
        }
        .await;
        if let Err(error) = result {
            tracing::error!(plugin = %name, %error, "cloud built-in publication failed; retaining the published release");
        }
    }
    tracing::info!(
        prepared_count,
        skipped_count,
        "cloud built-in publication pass completed"
    );
    Ok((prepared_count, skipped_count))
}

#[cfg(test)]
mod cloud_tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

    #[tokio::test]
    async fn warm_cloud_publication_skips_package_io_and_uses_one_catalog_read() {
        let names = wegent_plugin_runtime::builtin_plugin_names();
        let hash = "a".repeat(64);
        let fixture = MysqlRows::start_results(move |sql| {
            assert!(sql.contains("p.slug IN ("));
            let rows = names
                .iter()
                .map(|name| {
                    vec![
                        ("slug", Cell::Text(name.clone())),
                        ("source_hash", Cell::Text("a".repeat(64))),
                    ]
                })
                .collect();
            (
                vec![
                    ("slug", Cell::Text(String::new())),
                    ("source_hash", Cell::Text(String::new())),
                ],
                rows,
            )
        })
        .await;
        let root = std::env::temp_dir().join(format!(
            "wegent-cloud-publication-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let mut index = json!({"sourceRevision":"fixture", "plugins":names.iter().map(|name| json!({"name":name,"sourceHash":hash})).collect::<Vec<_>>()});
        std::fs::write(root.join("build.json"), serde_json::to_vec(&index).unwrap()).unwrap();
        // No plugin directory exists: a warm pass must not attempt package preparation.
        assert_eq!(
            publish_cloud_builtins_at(&fixture.mysql, &root)
                .await
                .unwrap(),
            (0, names.len())
        );
        assert_eq!(fixture.queries().len(), 1);
        index["plugins"][0]["sourceHash"] = json!("b".repeat(64));
        std::fs::write(root.join("build.json"), serde_json::to_vec(&index).unwrap()).unwrap();
        // A damaged changed package is isolated while unchanged packages still skip preparation.
        assert_eq!(
            publish_cloud_builtins_at(&fixture.mysql, &root)
                .await
                .unwrap(),
            (1, names.len() - 1)
        );
        assert_eq!(fixture.queries().len(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    #[tokio::test]
    async fn warm_builtin_sync_reads_full_entities_and_refreshes_after_publication() -> Result<()> {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let root = std::env::temp_dir().join(wegent_database_migrations::test_support::uuid());
        let directory = root.join(BUILTINS[0]);
        std::fs::create_dir_all(directory.join(".codex-plugin"))?;
        let manifest = json!({"name": BUILTINS[0], "version": "1.0"});
        std::fs::write(
            directory.join(".codex-plugin/plugin.json"),
            manifest.to_string(),
        )?;
        let bytes = load(&directory, BUILTINS[0])?.bytes;
        let catalog = json!({"spec": manifest}).to_string();
        let database = MysqlRows::start_results(move |sql| {
            let row = if sql.starts_with("SELECT skill_binaries.") {
                assert!(sql.starts_with("SELECT skill_binaries.id AS skill_binaries_id, skill_binaries.kind_id AS skill_binaries_kind_id, "));
                assert!(sql.ends_with("skill_binaries.created_at AS skill_binaries_created_at FROM skill_binaries WHERE skill_binaries.kind_id = 7 LIMIT 1"));
                vec![
                    ("skill_binaries_binary_data", Cell::Bytes(bytes.clone())),
                    ("skill_binaries_file_size", Cell::I64(bytes.len() as i64)),
                    ("skill_binaries_file_hash", Cell::Text(format!("{:x}", Sha256::digest(&bytes)))),
                    ("skill_binaries_type", Cell::Text("plugin".into())),
                    ("skill_binaries_file_name", Cell::Text(format!("{}.zip", BUILTINS[0]))),
                ]
            } else if sql.starts_with("SELECT kinds.id,") {
                assert!(sql.ends_with("kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = 7"));
                vec![("json", Cell::Text(catalog.clone()))]
            } else if sql.starts_with("UPDATE kinds SET json") {
                return (vec![], vec![]);
            } else {
                assert!(sql.starts_with(&format!("SELECT {KIND_COLUMNS} FROM kinds WHERE ")));
                let row = vec![
                    ("kinds_id", Cell::I64(7)),
                    ("kinds_json", Cell::Text(catalog.clone())),
                    ("kinds_is_active", Cell::I8(1)),
                ];
                if sql.contains("kinds.user_id != 0") || sql.contains("'InstalledPlugin'") {
                    return (row, vec![]);
                }
                row
            };
            (row.clone(), vec![row])
        })
        .await;
        let result = sync_directory(&database.mysql, root.clone()).await;
        std::fs::remove_dir_all(root)?;
        result?;
        let queries = database.queries();
        assert_eq!(queries.len(), 6);
        assert!(queries[0].ends_with("kinds.user_id != 0 AND kinds.is_active = true"));
        assert!(queries[3].starts_with("UPDATE kinds SET json"));
        assert!(queries[4].starts_with("SELECT kinds.id,"));
        assert!(queries[5].contains("'InstalledPlugin'"));
        Ok(())
    }

    #[test]
    fn unchanged_archive_contents_preserve_the_stored_package() {
        let encoded = |content: &[u8], mode| {
            let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored)
                .unix_permissions(mode);
            zip.start_file("tool.sh", options).unwrap();
            zip.write_all(content).unwrap();
            zip.finish().unwrap().into_inner()
        };
        let bytes = b"echo ok".to_vec();
        let plugin = Plugin {
            bytes: super::super::skills::package(&[("tool.sh".into(), bytes.clone(), 0o755)])
                .unwrap(),
            files: BTreeMap::from([(
                "tool.sh".to_owned(),
                package::File {
                    bytes,
                    mode: 0o755,
                    directory: false,
                    modified: None,
                },
            )]),
            manifest: Value::Null,
            components: Value::Null,
            interface: Value::Null,
        };
        let stored = encoded(b"echo ok", 0o755);
        assert_ne!(plugin.bytes, stored);
        assert!(plugin.has_same_archive_contents(&stored));
        assert!(!plugin.has_same_archive_contents(&encoded(b"echo no", 0o755)));
        assert!(!plugin.has_same_archive_contents(&encoded(b"echo ok", 0o644)));
    }
}
