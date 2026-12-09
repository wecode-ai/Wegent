// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Process-wide Codex model metadata extensions used by Wework custom models.
//!
//! Codex merges remote `/models` entries into its bundled catalog by slug.
//! Wework adds custom-model profiles and applies device-local user overrides
//! before Codex consumes the effective catalog.

use axum::{
    extract::Query,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Stdio,
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::{
    process::Command,
    sync::{Mutex, OnceCell},
};
use toml_edit::DocumentMut;

mod snapshot;
pub use snapshot::{prepare_process_catalog, ProcessCatalog};

use crate::logging::log_executor_event;

pub const ROUTE: &str = "/v1/codex-router/models";
// A one-byte reserved identity permits byte-stable rollout metadata conversion.
// Paginated/fork history retains byte offsets into those immutable JSONL files.
pub const PROVIDER_ID: &str = "~";
pub const LEGACY_PROVIDER_ID: &str = "wework-router";
#[cfg(test)]
pub const KIMI_K3_MODEL: &str = "wework-kimi-k3";
#[cfg(test)]
pub const KIMI_K27_MODEL: &str = "wework-kimi-k2-7";
#[cfg(test)]
pub const DEEPSEEK_V4_FLASH_MODEL: &str = "wework-deepseek-v4-flash";
#[cfg(test)]
pub const DEEPSEEK_V4_PRO_MODEL: &str = "wework-deepseek-v4-pro";
pub const VISION_SIDECAR_CATALOG_SUFFIX: &str = "-vision-sidecar";
const UPSTREAM_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
// Only exact retired defaults are inherited; user-authored instructions remain explicit.
const LEGACY_BASE_INSTRUCTIONS_SHA256: &[&str] = &[
    "81d7c736138e000597c4d01a3fa2a309671650d52679c1db1fb0d33331eb5321",
    "2c623ccaea48cba3b5c43d3b0bc917a168f86d1615b74b541926baf481a4277b",
];
const KIMI_CODEX_MODELS: &str = include_str!("../../../../shared/assets/codex-models/kimi.json");
const DEEPSEEK_CODEX_MODELS: &str =
    include_str!("../../../../shared/assets/codex-models/deepseek.json");
const OPENAI_CODEX_MODELS: &str =
    include_str!("../../../../shared/assets/codex-models/openai.json");
const WEWORK_CODEX_MODELS: &str =
    include_str!("../../../../shared/assets/codex-models/wework.json");
const BUILTIN_CATALOG_RESOURCES: [(&str, &str); 4] = [
    ("Kimi", KIMI_CODEX_MODELS),
    ("DeepSeek", DEEPSEEK_CODEX_MODELS),
    ("OpenAI", OPENAI_CODEX_MODELS),
    ("Wework", WEWORK_CODEX_MODELS),
];

/// Match cloud model identities using the same declarative metadata as the UI.
pub fn catalog_model_id_for_upstream(model_id: &str) -> Option<String> {
    let model_id = model_id.trim().to_ascii_lowercase();
    if model_id.is_empty() {
        return None;
    }
    BUILTIN_CATALOG_RESOURCES
        .into_iter()
        .find_map(|(group, source)| {
            let resource: Value = serde_json::from_str(source)
                .unwrap_or_else(|error| panic!("{group} catalog JSON: {error}"));
            resource["models"]
                .as_array()?
                .iter()
                .find(|model| upstream_model_matches(model, &model_id))?
                .get("slug")?
                .as_str()
                .map(str::to_owned)
        })
}

fn upstream_model_matches(model: &Value, model_id: &str) -> bool {
    let strings = |key: &str| {
        model[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
    };
    model["upstream_model_id"]
        .as_str()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case(model_id))
        || strings("upstream_model_ids")
            .iter()
            .any(|value| value == model_id)
        || strings("upstream_model_id_contains")
            .iter()
            .any(|value| model_id.contains(value))
}

#[derive(Clone)]
struct CatalogCacheEntry {
    upstream_id: String,
    catalog: Value,
    etag: Option<String>,
    refreshed_at: Instant,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct CatalogOverride {
    slug: String,
    fields: BTreeMap<String, Value>,
}

#[derive(Debug, Deserialize)]
pub struct ModelsQuery {
    #[serde(rename = "client_version")]
    client_version: Option<String>,
}

pub async fn handle(Query(query): Query<ModelsQuery>) -> Response {
    let mut catalog = match load_baseline_catalog(query.client_version.as_deref()).await {
        Ok(catalog) => catalog,
        Err(error) => {
            log_executor_event(
                "codex router model catalog failed",
                &[("error", error.clone())],
            );
            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": error }))).into_response();
        }
    };
    apply_catalog_overrides(&mut catalog, &read_catalog_overrides());
    append_catalog_vision_sidecars(&mut catalog);
    let model_count = catalog
        .get("models")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or_default();
    log_executor_event(
        "codex router model catalog served",
        &[("model_count", model_count.to_string())],
    );
    Json(catalog).into_response()
}

fn base_models() -> Vec<Value> {
    let mut models = builtin_model_entries();
    models.extend(read_custom_models());
    models
}

/// Resolve a Wework capability window without requiring an official account.
pub fn model_context_window(slug: &str) -> Option<i64> {
    if !slug.starts_with("wework-") {
        return None;
    }
    let mut model = base_models()
        .into_iter()
        .find(|model| model.get("slug").and_then(Value::as_str) == Some(slug))?;
    if let Some(catalog_override) = read_catalog_overrides()
        .into_iter()
        .find(|entry| entry.slug == slug)
    {
        apply_override_fields(&mut model, &catalog_override.fields);
    }
    model
        .get("context_window")
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
}

pub fn vision_sidecar_catalog_model_id(base_model_id: &str) -> String {
    if base_model_id.ends_with(VISION_SIDECAR_CATALOG_SUFFIX) {
        return base_model_id.to_owned();
    }
    format!("{base_model_id}{VISION_SIDECAR_CATALOG_SUFFIX}")
}

pub fn write_custom_models(entries: &[Value]) -> Result<Vec<Value>, String> {
    let entries = entries
        .iter()
        .cloned()
        .map(normalize_compatibility_fields)
        .collect::<Vec<_>>();
    for entry in &entries {
        validate_custom_model(entry)?;
    }
    write_custom_models_to(&custom_models_path(), &entries)?;
    Ok(entries)
}

pub fn catalog_inputs_revision(models: &[Value]) -> Result<[u8; 32], String> {
    let overrides = read_catalog_overrides_from(&catalog_overrides_path())?;
    catalog_inputs_revision_with_overrides(models, &overrides)
}

fn catalog_inputs_revision_with_overrides(
    models: &[Value],
    overrides: &[CatalogOverride],
) -> Result<[u8; 32], String> {
    let bytes = serde_json::to_vec(&(models, overrides)).map_err(|error| error.to_string())?;
    Ok(Sha256::digest(bytes).into())
}

pub fn custom_model_slugs() -> Vec<String> {
    read_custom_models()
        .into_iter()
        .filter_map(|entry| entry.get("slug").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

pub async fn read_model_overrides(slugs: &[String]) -> Result<Value, String> {
    let baseline_catalog = load_baseline_catalog(None).await?;
    let baseline_models = baseline_catalog
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| "model catalog must contain a models array".to_owned())?;
    let overrides = read_catalog_overrides_from(&catalog_overrides_path())?;
    let requested = slugs
        .iter()
        .map(String::as_str)
        .collect::<std::collections::HashSet<_>>();
    let models = baseline_models
        .iter()
        .filter_map(|baseline| {
            let slug = baseline.get("slug")?.as_str()?;
            if !requested.is_empty() && !requested.contains(slug) {
                return None;
            }
            let catalog_override = overrides.iter().find(|entry| entry.slug == slug);
            let mut effective = baseline.clone();
            if let Some(catalog_override) = catalog_override {
                apply_override_fields(&mut effective, &catalog_override.fields);
            }
            Some(json!({
                "slug": slug,
                "baseline": baseline,
                "effective": effective,
                "overridden": catalog_override.is_some(),
            }))
        })
        .collect::<Vec<_>>();
    Ok(json!({ "models": models }))
}

pub async fn write_model_override(slug: &str, entry: &Value) -> Result<bool, String> {
    let slug = slug.trim();
    if slug.is_empty() {
        return Err("model catalog override requires a slug".to_owned());
    }
    let baseline_catalog = load_baseline_catalog(None).await?;
    let baseline = baseline_catalog
        .get("models")
        .and_then(Value::as_array)
        .and_then(|models| {
            models
                .iter()
                .find(|model| model.get("slug").and_then(Value::as_str) == Some(slug))
        })
        .cloned()
        .ok_or_else(|| format!("model catalog entry `{slug}` is not available"))?;
    let fields = catalog_override_fields(&baseline, entry, slug)?;
    let mut effective = baseline;
    apply_override_fields(&mut effective, &fields);
    validate_catalog_model(&effective)?;

    let path = catalog_overrides_path();
    let mut overrides = read_catalog_overrides_from(&path)?;
    overrides.retain(|catalog_override| catalog_override.slug != slug);
    if !fields.is_empty() {
        overrides.push(CatalogOverride {
            slug: slug.to_owned(),
            fields,
        });
    }
    overrides.sort_by(|left, right| left.slug.cmp(&right.slug));
    let overridden = overrides
        .iter()
        .any(|catalog_override| catalog_override.slug == slug);
    write_catalog_overrides_to(&path, &overrides)?;
    Ok(overridden)
}

pub fn delete_model_override(slug: &str) -> Result<bool, String> {
    let slug = slug.trim();
    if slug.is_empty() {
        return Err("model catalog override requires a slug".to_owned());
    }
    let path = catalog_overrides_path();
    let mut overrides = read_catalog_overrides_from(&path)?;
    let previous_len = overrides.len();
    overrides.retain(|catalog_override| catalog_override.slug != slug);
    if overrides.len() == previous_len {
        return Ok(false);
    }
    write_catalog_overrides_to(&path, &overrides)?;
    Ok(true)
}

pub fn invalidate_models_cache() -> Result<(), String> {
    invalidate_models_cache_at(&codex_models_cache_path())
}

fn codex_models_cache_path() -> PathBuf {
    wegent_runtime_config::paths::wework_codex_home().join("models_cache.json")
}

fn invalidate_models_cache_at(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "failed to invalidate Codex models cache at {}: {error}",
            path.display()
        )),
    }
}

fn validate_custom_model(entry: &Value) -> Result<(), String> {
    let object = entry
        .as_object()
        .ok_or_else(|| "custom model catalog entry must be an object".to_owned())?;
    let slug = object
        .get("slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "custom model catalog entry requires a slug".to_owned())?;
    if !slug.starts_with("wework-custom-") {
        return Err("custom model catalog slug must start with wework-custom-".to_owned());
    }
    let model = validate_catalog_model(entry)?;
    if model.slug != slug {
        return Err("custom model catalog slug is inconsistent".to_owned());
    }
    Ok(())
}

fn validate_catalog_model(entry: &Value) -> Result<CodexCatalogModel, String> {
    serde_json::from_value::<CodexCatalogModel>(entry.clone())
        .map_err(|error| format!("invalid model catalog entry: {error}"))
}

fn catalog_override_fields(
    baseline: &Value,
    entry: &Value,
    slug: &str,
) -> Result<BTreeMap<String, Value>, String> {
    let object = entry
        .as_object()
        .ok_or_else(|| "model catalog override entry must be an object".to_owned())?;
    if object.get("slug").and_then(Value::as_str) != Some(slug) {
        return Err("model catalog override cannot change the slug".to_owned());
    }
    let baseline_object = baseline
        .as_object()
        .ok_or_else(|| "base model catalog entry must be an object".to_owned())?;
    Ok(object
        .iter()
        .filter(|(key, value)| {
            key.as_str() != "slug" && baseline_object.get(key.as_str()) != Some(*value)
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect())
}

fn custom_models_path() -> PathBuf {
    wegent_runtime_config::paths::default_manifest_path().with_file_name("model-catalog.json")
}

fn catalog_overrides_path() -> PathBuf {
    wegent_runtime_config::paths::default_manifest_path()
        .with_file_name("model-catalog-overrides.json")
}

fn read_custom_models() -> Vec<Value> {
    let Ok(bytes) = fs::read(custom_models_path()) else {
        return Vec::new();
    };
    let Ok(entries) = serde_json::from_slice::<Vec<Value>>(&bytes) else {
        return Vec::new();
    };
    entries
        .into_iter()
        .map(normalize_compatibility_fields)
        .filter(|entry| validate_custom_model(entry).is_ok())
        .collect()
}

fn normalize_compatibility_fields(mut entry: Value) -> Value {
    let supports_reasoning_summaries = entry
        .get("supports_reasoning_summary_parameter")
        .and_then(Value::as_bool)
        .or_else(|| {
            entry
                .get("supports_reasoning_summaries")
                .and_then(Value::as_bool)
        })
        .unwrap_or(true);
    entry["supports_reasoning_summaries"] = Value::Bool(supports_reasoning_summaries);
    entry["supports_reasoning_summary_parameter"] = Value::Bool(supports_reasoning_summaries);
    entry
}

fn write_custom_models_to(path: &Path, entries: &[Value]) -> Result<(), String> {
    snapshot::write_json(path, entries)
}

fn read_catalog_overrides() -> Vec<CatalogOverride> {
    match read_catalog_overrides_from(&catalog_overrides_path()) {
        Ok(overrides) => overrides,
        Err(error) => {
            log_executor_event("codex model catalog overrides ignored", &[("error", error)]);
            Vec::new()
        }
    }
}

fn read_catalog_overrides_from(path: &Path) -> Result<Vec<CatalogOverride>, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let overrides = serde_json::from_slice::<Vec<CatalogOverride>>(&bytes)
        .map_err(|error| error.to_string())?;
    for catalog_override in &overrides {
        if catalog_override.slug.trim().is_empty() || catalog_override.fields.contains_key("slug") {
            return Err("invalid model catalog override".to_owned());
        }
    }
    Ok(overrides)
}

fn write_catalog_overrides_to(path: &Path, overrides: &[CatalogOverride]) -> Result<(), String> {
    snapshot::write_json(path, overrides)
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct CodexCatalogModel {
    slug: String,
    display_name: String,
    #[serde(default)]
    supported_reasoning_levels: Vec<Value>,
    shell_type: String,
    visibility: String,
    supported_in_api: bool,
    priority: i64,
    #[serde(default)]
    base_instructions: Option<String>,
    support_verbosity: bool,
    truncation_policy: Value,
    #[serde(default)]
    experimental_supported_tools: Vec<String>,
}

fn builtin_model_entries() -> Vec<Value> {
    BUILTIN_CATALOG_RESOURCES
        .into_iter()
        .flat_map(|(group, source)| catalog_entries_from_resource(group, source))
        .collect()
}

fn catalog_entries_from_resource(group: &str, source: &str) -> Vec<Value> {
    let catalog: Value = serde_json::from_str(source)
        .unwrap_or_else(|error| panic!("{group} catalog JSON: {error}"));
    let models = catalog["models"]
        .as_array()
        .unwrap_or_else(|| panic!("{group} catalog contains a models array"));
    models
        .iter()
        .map(|model| catalog_entry_from_resource(group, model))
        .collect()
}

fn catalog_entry_from_resource(group: &str, model: &Value) -> Value {
    let source = model
        .as_object()
        .unwrap_or_else(|| panic!("{group} catalog model is an object"));
    let slug = source
        .get("slug")
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("{group} catalog model has a slug"));
    let display_name = source
        .get("display_name")
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("{group} catalog model has a display name"));
    let mut entry = model_entry(
        slug,
        display_name,
        source.get("apply_patch_tool_type").and_then(Value::as_str),
    );
    for (key, value) in source {
        if !matches!(
            key.as_str(),
            "upstream_model_id"
                | "upstream_model_ids"
                | "upstream_model_id_contains"
                | "upstream_api_formats"
        ) {
            entry[key] = value.clone();
        }
    }
    entry
}

async fn upstream_catalog(client_version: Option<&str>) -> Result<Option<Value>, String> {
    let Some((base_url, api_key)) = configured_catalog_upstream() else {
        return Ok(None);
    };
    let upstream_id = base_url.trim_end_matches('/').to_owned();
    let mut cache = catalog_cache().lock().await;
    if let Some(entry) = cache.as_ref().filter(|entry| {
        entry.upstream_id == upstream_id && entry.refreshed_at.elapsed() < UPSTREAM_CACHE_TTL
    }) {
        return Ok(Some(entry.catalog.clone()));
    }
    let mut request = reqwest::Client::new()
        .get(format!("{upstream_id}/models"))
        .timeout(Duration::from_secs(5))
        .bearer_auth(api_key);
    if let Some(client_version) = client_version {
        request = request.query(&[("client_version", client_version)]);
    }
    if let Some(etag) = cache
        .as_ref()
        .filter(|entry| entry.upstream_id == upstream_id)
        .and_then(|entry| entry.etag.as_deref())
    {
        request = request.header(reqwest::header::IF_NONE_MATCH, etag);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            return stale_catalog_or_error(
                cache.as_ref(),
                &upstream_id,
                format!("upstream /models request failed: {error}"),
            );
        }
    };
    let status = response.status();
    if status == reqwest::StatusCode::NOT_MODIFIED {
        if let Some(entry) = cache
            .as_mut()
            .filter(|entry| entry.upstream_id == upstream_id)
        {
            entry.refreshed_at = Instant::now();
            return Ok(Some(entry.catalog.clone()));
        }
    }
    if !status.is_success() {
        return stale_catalog_or_error(
            cache.as_ref(),
            &upstream_id,
            format!("upstream /models returned HTTP {}", status.as_u16()),
        );
    }
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            return stale_catalog_or_error(
                cache.as_ref(),
                &upstream_id,
                format!("upstream /models body failed: {error}"),
            );
        }
    };
    let catalog: Value = match serde_json::from_slice(&bytes) {
        Ok(catalog) => catalog,
        Err(error) => {
            return stale_catalog_or_error(
                cache.as_ref(),
                &upstream_id,
                format!("upstream /models returned invalid JSON: {error}"),
            );
        }
    };
    if let Err(error) = validate_catalog(&catalog) {
        return stale_catalog_or_error(
            cache.as_ref(),
            &upstream_id,
            format!("upstream /models: {error}"),
        );
    }
    *cache = Some(CatalogCacheEntry {
        upstream_id,
        catalog: catalog.clone(),
        etag,
        refreshed_at: Instant::now(),
    });
    Ok(Some(catalog))
}

fn stale_catalog_or_error(
    cache: Option<&CatalogCacheEntry>,
    upstream_id: &str,
    error: String,
) -> Result<Option<Value>, String> {
    if let Some(entry) = cache.filter(|entry| entry.upstream_id == upstream_id) {
        log_executor_event(
            "codex router using stale model catalog",
            &[("error", error)],
        );
        return Ok(Some(entry.catalog.clone()));
    }
    Err(error)
}

fn catalog_cache() -> &'static Mutex<Option<CatalogCacheEntry>> {
    static CACHE: OnceLock<Mutex<Option<CatalogCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn configured_catalog_upstream() -> Option<(String, String)> {
    let document =
        fs::read_to_string(wegent_runtime_config::paths::wework_codex_home().join("config.toml"))
            .ok()?
            .parse::<DocumentMut>()
            .ok()?;
    let provider = document.get("model_provider")?.as_str()?;
    if provider == PROVIDER_ID || provider == LEGACY_PROVIDER_ID || provider == "wework-catalog" {
        return None;
    }
    let config = document
        .get("model_providers")?
        .get(provider)?
        .as_table_like()?;
    let base_url = config.get("base_url")?.as_str()?.trim().to_owned();
    let api_key = config
        .get("experimental_bearer_token")
        .and_then(|value| value.as_str())
        .map(str::to_owned)
        .or_else(|| {
            config
                .get("env_key")
                .and_then(|value| value.as_str())
                .and_then(|key| env::var(key).ok())
        })?;
    Some((base_url, api_key))
}

async fn load_baseline_catalog(client_version: Option<&str>) -> Result<Value, String> {
    load_baseline_catalog_with_native(client_version, None, base_models()).await
}

async fn load_baseline_catalog_with_native(
    client_version: Option<&str>,
    native: Option<&Value>,
    models: Vec<Value>,
) -> Result<Value, String> {
    let mut catalog = match upstream_catalog(client_version).await {
        Ok(Some(catalog)) => catalog,
        Ok(None) => match native {
            Some(native) => native.clone(),
            None => bundled_catalog().await?.clone(),
        },
        Err(error) => {
            log_executor_event(
                "codex router upstream model catalog unavailable",
                &[("error", error)],
            );
            match native {
                Some(native) => native.clone(),
                None => bundled_catalog().await?.clone(),
            }
        }
    };
    merge_base_models(&mut catalog, native, models).await?;
    Ok(catalog)
}

async fn bundled_catalog() -> Result<&'static Value, String> {
    static CATALOG: OnceCell<Value> = OnceCell::const_new();
    CATALOG
        .get_or_try_init(|| async {
            let binary = wegent_runtime_config::executables::resolve_codex_binary_path(
                &wegent_runtime_config::executables::resolve_codex_binary(),
            );
            export_bundled_catalog(&binary, &wegent_runtime_config::paths::wework_codex_home())
                .await
        })
        .await
}

async fn export_bundled_catalog(binary: &str, home: &Path) -> Result<Value, String> {
    export_bundled_catalog_command(Command::new(binary), home).await
}

async fn export_bundled_catalog_command(
    mut command: Command,
    home: &Path,
) -> Result<Value, String> {
    let binary = command
        .as_std()
        .get_program()
        .to_string_lossy()
        .into_owned();
    let started = Instant::now();
    log_executor_event(
        "codex bundled catalog export started",
        &[("binary", binary.clone())],
    );
    let output = command
        .args(["debug", "models", "--bundled"])
        .env("CODEX_HOME", home)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(Duration::from_secs(10), output)
        .await
        .map_err(|_| {
            log_executor_event(
                "codex bundled catalog export timed out",
                &[
                    ("binary", binary.clone()),
                    ("elapsed_ms", started.elapsed().as_millis().to_string()),
                ],
            );
            format!("Codex bundled catalog export timed out: {binary}")
        })?
        .map_err(|error| format!("Codex bundled catalog export failed: {error}"))?;
    log_executor_event(
        "codex bundled catalog export finished",
        &[
            ("binary", binary),
            ("elapsed_ms", started.elapsed().as_millis().to_string()),
            ("status", output.status.to_string()),
            ("stdout_bytes", output.stdout.len().to_string()),
        ],
    );
    if !output.status.success() {
        return Err(format!(
            "Codex bundled catalog export failed: {}",
            output.status
        ));
    }
    let catalog: Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("Invalid Codex bundled catalog: {error}"))?;
    validate_catalog(&catalog)?;
    Ok(catalog)
}

fn validate_catalog(catalog: &Value) -> Result<(), String> {
    let models = catalog
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| "Codex model catalog must contain a models array".to_owned())?;
    if models.iter().any(|model| {
        !model
            .get("slug")
            .and_then(Value::as_str)
            .is_some_and(|slug| !slug.trim().is_empty())
    }) {
        return Err("Codex model catalog entries must contain a nonempty string slug".to_owned());
    }
    Ok(())
}

fn is_legacy_base_instructions(instructions: &str) -> bool {
    LEGACY_BASE_INSTRUCTIONS_SHA256
        .contains(&format!("{:x}", Sha256::digest(instructions.as_bytes())).as_str())
}

fn native_default_model(catalog: &Value) -> Result<&Value, String> {
    // Codex sorts by priority and marks the first picker-visible model as default.
    catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .min_by_key(|model| {
            (
                model["visibility"] != "list",
                model["priority"].as_i64().unwrap_or(i64::MAX),
            )
        })
        .ok_or_else(|| "Codex bundled catalog has no default model".to_owned())
}

fn inherit_native_instructions(model: &mut Value, native: &Value) -> Result<(), String> {
    for key in [
        "include_skills_usage_instructions",
        "include_plugin_usage_instructions",
        "include_apps_usage_instructions",
    ] {
        if model.get(key).and_then(Value::as_bool).is_none() {
            if let Some(value) = native.get(key) {
                model[key] = value.clone();
            }
        }
    }
    let template = model["model_messages"]["instructions_template"].as_str();
    let base = model["base_instructions"].as_str();
    if template.is_some_and(is_legacy_base_instructions)
        && base.is_some_and(|text| !is_legacy_base_instructions(text))
    {
        model["model_messages"]["instructions_template"] = json!(base);
        return Ok(());
    }
    if template
        .or(base)
        .is_some_and(|text| !is_legacy_base_instructions(text))
    {
        return Ok(());
    }
    let instructions = native["model_messages"]["instructions_template"]
        .as_str()
        .or_else(|| native["base_instructions"].as_str())
        .ok_or_else(|| "Codex default model has no native instructions".to_owned())?;
    model["base_instructions"] = native
        .get("base_instructions")
        .cloned()
        .unwrap_or_else(|| json!(instructions));
    let mut messages = native["model_messages"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(existing) = model["model_messages"].as_object() {
        messages.extend(existing.clone());
    }
    messages.insert("instructions_template".into(), json!(instructions));
    model["model_messages"] = Value::Object(messages);
    Ok(())
}

async fn merge_base_models(
    catalog: &mut Value,
    bundled: Option<&Value>,
    models: Vec<Value>,
) -> Result<(), String> {
    validate_catalog(catalog)?;
    let upstream_models = catalog
        .get_mut("models")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "Codex model catalog must contain a models array".to_owned())?;
    let missing: Vec<_> = models
        .into_iter()
        .filter(|capability| {
            !upstream_models
                .iter()
                .any(|model| model["slug"] == capability["slug"])
        })
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    let bundled = match bundled {
        Some(catalog) => catalog,
        None => bundled_catalog().await?,
    };
    let native = native_default_model(bundled)?;
    for mut capability_model in missing {
        inherit_native_instructions(&mut capability_model, native)?;
        upstream_models.push(capability_model);
    }
    Ok(())
}

fn apply_catalog_overrides(catalog: &mut Value, overrides: &[CatalogOverride]) {
    let Some(models) = catalog.get_mut("models").and_then(Value::as_array_mut) else {
        return;
    };
    for model in models {
        let Some(slug) = model.get("slug").and_then(Value::as_str) else {
            continue;
        };
        if let Some(catalog_override) = overrides.iter().find(|entry| entry.slug == slug) {
            apply_override_fields(model, &catalog_override.fields);
        }
    }
}

fn apply_override_fields(model: &mut Value, fields: &BTreeMap<String, Value>) {
    let Some(object) = model.as_object_mut() else {
        return;
    };
    for (key, value) in fields {
        object.insert(key.clone(), value.clone());
    }
    if !fields.contains_key("model_messages") {
        if let Some(instructions) = fields.get("base_instructions") {
            if let Some(messages) = object
                .get_mut("model_messages")
                .and_then(Value::as_object_mut)
            {
                messages.insert("instructions_template".into(), instructions.clone());
            }
        }
    }
}

fn append_catalog_vision_sidecars(catalog: &mut Value) {
    if let Some(models) = catalog.get_mut("models").and_then(Value::as_array_mut) {
        append_vision_sidecar_models(models);
    }
}

fn append_vision_sidecar_models(models: &mut Vec<Value>) {
    let existing_slugs = models
        .iter()
        .filter_map(|model| model.get("slug").and_then(Value::as_str))
        .map(str::to_owned)
        .collect::<std::collections::HashSet<_>>();
    let variants = models
        .iter()
        .filter_map(vision_sidecar_catalog_model)
        .filter(|model| {
            model
                .get("slug")
                .and_then(Value::as_str)
                .is_some_and(|slug| !existing_slugs.contains(slug))
        })
        .collect::<Vec<_>>();
    models.extend(variants);
}

fn vision_sidecar_catalog_model(base: &Value) -> Option<Value> {
    let slug = base.get("slug")?.as_str()?.trim();
    if slug.is_empty() || slug.ends_with(VISION_SIDECAR_CATALOG_SUFFIX) {
        return None;
    }
    let mut model = base.clone();
    let display_name = base
        .get("display_name")
        .and_then(Value::as_str)
        .unwrap_or(slug);
    let mut input_modalities = base
        .get("input_modalities")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| vec![Value::String("text".to_owned())]);
    if !input_modalities.iter().any(|modality| modality == "text") {
        input_modalities.insert(0, Value::String("text".to_owned()));
    }
    if !input_modalities.iter().any(|modality| modality == "image") {
        input_modalities.push(Value::String("image".to_owned()));
    }
    model["slug"] = Value::String(vision_sidecar_catalog_model_id(slug));
    model["display_name"] = Value::String(format!("{display_name} with vision delegation"));
    model["description"] = Value::String(format!(
        "{display_name} routed through an explicitly configured vision sidecar"
    ));
    model["visibility"] = Value::String("none".to_owned());
    model["input_modalities"] = Value::Array(input_modalities);
    Some(model)
}

fn model_entry(slug: &str, display_name: &str, apply_patch_tool_type: Option<&str>) -> Value {
    // Codex uses this capability to keep deferred App schemas out of the initial
    // request. Wire-level compatibility is handled separately by the local proxy.
    let mut entry = json!({
        "slug": slug,
        "display_name": display_name,
        "description": "Wework custom model capability profile",
        "default_reasoning_level": null,
        "supported_reasoning_levels": [],
        "shell_type": "shell_command",
        "visibility": "none",
        "supported_in_api": true,
        "priority": 10_000,
        "additional_speed_tiers": [],
        "service_tiers": [],
        "default_service_tier": null,
        "availability_nux": null,
        "upgrade": null,
        "model_messages": null,
        "supports_reasoning_summaries": true,
        "supports_reasoning_summary_parameter": true,
        "default_reasoning_summary": "auto",
        "support_verbosity": false,
        "default_verbosity": null,
        "web_search_tool_type": "text",
        "truncation_policy": {"mode": "tokens", "limit": 10_000},
        "supports_parallel_tool_calls": false,
        "supports_image_detail_original": false,
        "context_window": 272_000,
        "max_context_window": 272_000,
        "auto_compact_token_limit": null,
        "comp_hash": null,
        "effective_context_window_percent": 95,
        "experimental_supported_tools": [],
        "input_modalities": ["text", "image"],
        "supports_search_tool": true,
        "use_responses_lite": false,
        "auto_review_model_override": null,
        "tool_mode": "code_mode_only",
        "multi_agent_version": null
    });
    if let Some(tool_type) = apply_patch_tool_type {
        entry["apply_patch_tool_type"] = Value::String(tool_type.to_owned());
    }
    entry
}

#[cfg(test)]
#[path = "codex_model_catalog_tests.rs"]
mod tests;
