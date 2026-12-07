//! Publish packaged system plugins into the Kind-backed marketplace.

use anyhow::{Context, Result, ensure};
use brz_mysql::{FromMysqlRow, Json, MysqlService, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use wegent_plugin_package as package;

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
    manifest: Value,
    components: Value,
    interface: Value,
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
    let mut files = std::collections::BTreeMap::new();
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

pub(super) async fn publish(
    mysql: &MysqlService,
    directory: PathBuf,
    name: &'static str,
) -> Result<()> {
    let parsed = tokio::task::spawn_blocking(move || load(&directory, name)).await??;
    let digest = format!("{:x}", Sha256::digest(&parsed.bytes));
    let cleaned = regex::Regex::new(r"[^a-zA-Z0-9_.-]+")
        .unwrap()
        .replace_all(name.trim(), "-")
        .trim_matches('-')
        .to_owned();
    let name_hash = format!("{:x}", Sha256::digest(name.as_bytes()));
    let safe = format!(
        "{}-{}",
        cleaned
            .chars()
            .take(89)
            .collect::<String>()
            .trim_end_matches('-'),
        &name_hash[..10]
    );
    mysql.with_transaction(async|tx|{
        #[derive(FromMysqlRow)]struct Existing{id:i64,payload:Json<Value>}
        let rows:Vec<Existing>=tx.fetch_all("SELECT id,json AS payload FROM kinds WHERE user_id=0 AND kind='PluginMarketplaceItem' AND namespace='default'",()).await?;
        let id=if let Some(row)=rows.iter().find(|r|r.payload.0["spec"]["name"]==name) {row.id}else{super::insert_kind(tx,"PluginMarketplaceItem",&safe,"default",&json!({})).await?};
        let manifest=&parsed.manifest;
        let display=manifest["displayName"].as_str().or_else(||manifest["interface"]["displayName"].as_str()).unwrap_or(name);
        let description=manifest["description"].as_str().or_else(||manifest["interface"]["shortDescription"].as_str()).or_else(||manifest["interface"]["longDescription"].as_str()).unwrap_or("");
        let payload=json!({"apiVersion":"agent.wecode.io/v1","kind":"PluginMarketplaceItem","metadata":{"name":safe,"namespace":"default"},"spec":{"id":id,"remotePluginId":format!("wegent~Plugin_{id}"),"name":name,"displayName":display,"description":description,"version":manifest["version"],"author":author(&manifest["author"]),"visibility":"workspace","featured":true,"manifest":manifest,"components":parsed.components,"interface":parsed.interface,"packageRef":{"storageKey":format!("skill-binaries/{id}"),"checksum":format!("sha256:{digest}"),"sizeBytes":parsed.bytes.len()},"sourcePayload":{"filename":format!("{name}.zip")},"ownerUserId":0},"status":{"state":"Available"}});
        tx.execute("UPDATE kinds SET json=?,is_active=1,updated_at=NOW() WHERE id=?",(Json(payload),id)).await?;
        super::skills::binary(tx,id,&parsed.bytes,parsed.bytes.len() as i64,&digest,&format!("{name}.zip"),"plugin").await
    }).await?;
    Ok(())
}

pub(super) async fn apply(mysql: &MysqlService) -> Result<()> {
    // Both currently registered built-ins are optional; no absent package is fabricated.
    #[derive(FromMysqlRow)]
    struct Existing {
        id: i64,
        payload: Json<Value>,
    }
    let legacy:Vec<Existing>=mysql.fetch_all("SELECT id,json AS payload FROM kinds WHERE kind='PluginMarketplaceItem' AND namespace='default' AND user_id<>0 AND is_active=1",()).await?;
    for row in legacy {
        if row.payload.0["spec"]["name"]
            .as_str()
            .is_some_and(|name| BUILTINS.contains(&name))
        {
            mysql
                .execute(
                    "UPDATE kinds SET is_active=0,updated_at=NOW() WHERE id=?",
                    (row.id,),
                )
                .await?;
        }
    }
    let configured = PathBuf::from(
        crate::config::env_or_dotenv("BUILTIN_PLUGINS_DIR")
            .unwrap_or("/app/init_data/plugins".into()),
    );
    let directory = if configured.is_dir() || !configured.is_absolute() {
        configured
    } else {
        PathBuf::from("init_data/plugins")
    };
    for &name in BUILTINS {
        if directory.join(name).is_dir() {
            publish(mysql, directory.join(name), name).await?;
        }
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
