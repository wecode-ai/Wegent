// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{path::PathBuf, time::Duration};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wegent_acp_harness::{AcpError, AcpSession, Launch, SessionModel, SessionModelFamily};

use wegent_runtime_config::executables::{AcpPreset, ACP_PRESETS, ANTIGRAVITY};

use super::*;

#[path = "../antigravity/app_key.rs"]
pub(in crate::runtime_work::handler) mod app_key;
#[path = "acp_providers/catalog.rs"]
mod catalog;
pub(super) use catalog::{add_managed_installation, picker_inventory, read_catalog};
use catalog::{unconfigured_provider, Installations};
#[path = "acp_providers/inventory.rs"]
mod inventory;
#[path = "acp_providers/model_index.rs"]
pub(super) mod model_index;
#[path = "acp_providers/stale_models.rs"]
mod stale_models;
#[path = "../antigravity/verification.rs"]
mod verification;

pub(super) use super::providers::antigravity::{antigravity_profile_root, ANTIGRAVITY_ID};

#[cfg(test)]
const OPENCODE_ID: &str = "acp-opencode";
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
pub(super) const DB_BUSY_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct AcpProvider {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub executable: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) profile_directory: Option<String>,
    #[serde(skip)]
    billing_version: i64,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(super) struct Discovery {
    #[serde(skip)]
    app_key_read: Option<app_key::ReadVersion>,
    pub(super) error: Option<String>,
    capabilities: Value,
    models: Vec<ProviderModel>,
    // Compact summaries refer to the model list in provider_models.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    indexed_models: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    provider_model_aliases: Vec<String>,
}

impl Discovery {
    pub(in crate::runtime_work::handler) fn authentication_required() -> Self {
        Self {
            error: Some("authentication_required".into()),
            ..Self::default()
        }
    }

    fn sign_in_required(&self) -> bool {
        self.error.as_deref() == Some("authentication_required")
    }

    #[cfg(test)]
    pub(in crate::runtime_work::handler) fn available_for_test() -> Self {
        Self {
            models: vec![ProviderModel {
                id: "test-model".into(),
                label: "Test model".into(),
                is_default: true,
                family: None,
            }],
            ..Self::default()
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct ProviderModel {
    id: String,
    label: String,
    is_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    family: Option<SessionModelFamily>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveProvider {
    id: Option<String>,
    kind: String,
    label: Option<String>,
    executable: Option<String>,
    args: Option<Vec<String>>,
    workspace_path: Option<PathBuf>,
    use_for_new_chats: Option<bool>,
    expected_app_key: Option<bool>,
    expected_generation: Option<String>,
}

impl AcpProvider {
    fn for_catalog(id: &str, config: &[u8]) -> Option<Self> {
        serde_json::from_slice::<Self>(config)
            .ok()
            .filter(|provider| provider.matches_identity(id))
    }

    fn matches_identity(&self, id: &str) -> bool {
        if self.id != id || (id == app_key::ID) != (self.kind == app_key::ID) {
            return false;
        }
        match AcpPreset::by_id(id) {
            Some(preset) => {
                self.kind == preset.kind
                    && self.executable == preset.command
                    && self.args == preset.args
                    && self.profile_directory.is_none()
            }
            None => AcpPreset::by_kind(&self.kind).is_none(),
        }
    }

    pub(crate) fn launch(&self, cwd: PathBuf) -> Result<Launch, AppIpcError> {
        self.prepare_launch(cwd, &mut Installations::default())
            .ok_or_else(|| {
                AppIpcError::new("executable_not_found", "Execution tool is not installed")
            })
    }

    fn prepare_launch(&self, cwd: PathBuf, paths: &mut Installations) -> Option<Launch> {
        if self.id == app_key::ID && self.kind == app_key::ID {
            return Some(super::providers::antigravity::launch(
                &self.executable,
                Some(app_key::ID),
                cwd,
            ));
        }
        if self.kind == ANTIGRAVITY_ID {
            return Some(super::providers::antigravity::launch(
                &self.executable,
                self.profile_directory.as_deref(),
                cwd,
            ));
        }
        if let Some(preset) = AcpPreset::by_id(&self.id) {
            let program = paths.find(preset.harness(), preset.command)?;
            let mut launch = Launch::stdio(
                program.to_string_lossy().into_owned(),
                preset.args.clone(),
                cwd,
            );
            launch.env.clone_from(&preset.env);
            launch.model_list_method = preset.model_list_method;
            launch.client_meta.clone_from(&preset.client_meta);
            return Some(launch);
        }
        Some(Launch::stdio(
            self.executable.clone(),
            self.args.clone(),
            cwd,
        ))
    }

    pub(crate) fn revision(&self) -> String {
        let mut hasher = Sha256::new();
        for part in [&self.kind, &self.executable]
            .into_iter()
            .chain(self.args.iter())
        {
            hasher.update((part.len() as u64).to_le_bytes());
            hasher.update(part.as_bytes());
        }
        if let Some(profile) = self.profile_directory.as_deref() {
            hasher.update(profile.as_bytes());
        }
        format!("{:x}", hasher.finalize())
    }

    pub(super) fn antigravity() -> Self {
        Self {
            id: ANTIGRAVITY_ID.into(),
            kind: ANTIGRAVITY_ID.into(),
            label: "Antigravity".into(),
            executable: ANTIGRAVITY.command.into(),
            args: vec!["acp".into()],
            profile_directory: None,
            billing_version: 0,
        }
    }

    fn from_preset(preset: &AcpPreset) -> Self {
        Self {
            id: preset.id.into(),
            kind: preset.kind.into(),
            label: preset.label.into(),
            executable: preset.command.into(),
            args: preset.args.clone(),
            profile_directory: None,
            billing_version: 0,
        }
    }

    #[cfg(test)]
    fn opencode() -> Self {
        Self::from_preset(AcpPreset::by_id(OPENCODE_ID).unwrap())
    }

    fn descriptor(
        &self,
        discovery: &Discovery,
        include_config: bool,
        installations: &mut Installations,
    ) -> Value {
        let mut descriptor = json!({
            "id": self.id, "kind": self.kind, "runtime": "acp", "label": self.label,
            "available": discovery.error.is_none(), "error": discovery.error,
            "capabilities": discovery.capabilities,
        });
        // Resolve built-ins only. Never probe arbitrary user commands while listing settings.
        let harness = match self.id.as_str() {
            ANTIGRAVITY_ID => Some(ANTIGRAVITY),
            app_key::ID if include_config => Some(ANTIGRAVITY),
            id if include_config => AcpPreset::by_id(id).map(AcpPreset::harness),
            _ => None,
        };
        let installed = harness.and_then(|tool| installations.find(tool, &self.executable));
        if self.id == ANTIGRAVITY_ID {
            descriptor["managed_model_available"] = json!(installed.is_some());
            descriptor["quota_available"] = json!(
                discovery.error.is_none()
                    && super::providers::antigravity::usage::supports_account_quota(
                        self.profile_directory.as_deref(),
                    )
            );
        }
        if include_config {
            if harness.is_some() {
                descriptor["installed"] = json!(installed.is_some());
                descriptor["resolved_executable"] = json!(installed);
            }
            // Editing or signing in must not turn a discovered path into an override.
            descriptor["executable"] = json!(self.executable);
            descriptor["args"] = json!(self.args);
        }
        descriptor
    }

    fn public_models<'a>(&'a self, discovery: &'a Discovery) -> impl Iterator<Item = Value> + 'a {
        self.public_models_with_overlay(discovery, None)
    }

    fn public_models_with_overlay<'a>(
        &'a self,
        discovery: &'a Discovery,
        overlay: Option<&'a stale_models::StaleAntigravityOverlay>,
    ) -> impl Iterator<Item = Value> + 'a {
        let supported_command_approvals =
            supported_command_approvals(&self.kind, &discovery.capabilities);
        let aliases: &[String] = match overlay {
            Some(overlay) => overlay.cleaned_aliases(),
            None => &discovery.provider_model_aliases,
        };
        discovery
            .models
            .iter()
            .filter(move |model| overlay.is_none_or(|overlay| !overlay.is_stale(&model.id)))
            .enumerate()
            .map(move |(index, model)| {
                let is_default = model.is_default
                    || (index == 0
                        && overlay.is_some_and(|overlay| overlay.promotes_first_to_default()));
                let mut entry = json!({
                    "runtime": "acp", "provider": self.id, "provider_instance_id": self.id,
                    "model_id": model.id, "local_model_id": model.id, "label": model.label,
                    "account_label": self.label, "is_default": is_default,
                    "supported_permission_modes": ["full-access"],
                    "supported_command_approvals": supported_command_approvals,
                });
                if index == 0 && !aliases.is_empty() {
                    entry["provider_model_aliases"] = json!(aliases);
                }
                if let Some(family) = &model.family {
                    entry["model_family"] = json!(family);
                }
                entry
            })
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn resolve_new_task_provider(
        &self,
        runtime: &str,
        payload: &Value,
        request: &ExecutionRequest,
    ) -> Result<Option<(String, String)>, AppIpcError> {
        if runtime == "acp" {
            let id = string_field(payload, "providerInstanceId")
                .or_else(|| string_field(&payload["modelOptions"], "providerInstanceId"))
                .or_else(|| {
                    string_field(&payload["modelSelection"]["options"], "providerInstanceId")
                })
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "An ACP provider instance is required")
                })?;
            let managed = id == ANTIGRAVITY_ID
                && super::providers::antigravity::catalog::managed_model_name(payload).is_some();
            let revision = if managed {
                super::providers::antigravity::catalog::MANAGED_REVISION.to_owned()
            } else if cfg!(target_os = "macos")
                && matches!(id.as_str(), ANTIGRAVITY_ID | app_key::ID)
                // A fork inherits its validated parent's identity, even after a billing change.
                && super::acp_side_source_address(payload).is_none()
                && super::turns::personal_runtime_scope(request, payload)
            {
                app_key::new_chat_revision(&id)?
            } else {
                self.configured_provider_revision(&id)?
            };
            Ok(Some((id, revision)))
        } else {
            Ok(None)
        }
    }

    pub(super) fn validate_provider_continuation(
        &self,
        runtime: &str,
        existing_link: Option<&RuntimeTaskLink>,
        payload: &mut Value,
        request: &ExecutionRequest,
    ) -> Result<(), AppIpcError> {
        if runtime == "acp" {
            let link = existing_link
                .ok_or_else(|| AppIpcError::new("task_not_found", "ACP task is unavailable"))?;
            if let Some(instance_id) = string_field(payload, "providerInstanceId") {
                if link.runtime_handle["providerInstanceId"] != instance_id {
                    return Err(AppIpcError::new(
                        "provider_binding_changed",
                        "Start a new conversation to use another execution tool",
                    ));
                }
            }
            if let (Some(instance_id), Some(model_id)) = (
                link.runtime_handle["providerInstanceId"].as_str(),
                request.model_config["model_id"].as_str(),
            ) {
                super::providers::snapshot_provider_model_labels(payload, instance_id, model_id);
            }
        }
        Ok(())
    }

    pub(super) async fn write_acp_provider(&self, payload: Value) -> Result<Value, AppIpcError> {
        let mut input = serde_json::from_value::<SaveProvider>(payload)
            .map_err(|_| invalid_provider("Invalid ACP provider configuration"))?;
        if let Some(enabled) = input.use_for_new_chats {
            return app_key::select_billing(input, enabled).await;
        }
        let workspace_path = input.workspace_path.take();
        let handler = self.clone();
        let prepared = tokio::task::spawn_blocking(move || -> Result<_, AppIpcError> {
            let mut provider = provider_to_save(&input)?;
            let generation = app_key::prepare_save(&mut provider, &input)?;
            let saved_antigravity = if provider.kind == ANTIGRAVITY_ID {
                let saved = handler.resolve_acp_provider(ANTIGRAVITY_ID).ok();
                provider.profile_directory = saved
                    .as_ref()
                    .and_then(|saved| saved.profile_directory.clone());
                saved
            } else {
                None
            };
            if input.id.is_some() && provider.kind == "acp" && generation.is_none() {
                return Err(AppIpcError::new(
                    "provider_unavailable",
                    "ACP provider is not configured",
                ));
            }
            let cwd = match workspace_path {
                Some(path) if path.is_absolute() && path.is_dir() => path,
                Some(_) => return Err(invalid_provider("ACP workspace path is unavailable")),
                None => crate::config::paths::executor_home().join("runtime-work/acp-discovery"),
            };
            std::fs::create_dir_all(&cwd).map_err(store_error)?;
            let mut paths = Installations::default();
            let Some(launch) = provider.prepare_launch(cwd, &mut paths) else {
                return Ok(Err(unconfigured_provider(
                    &provider,
                    "executable_not_found",
                    true,
                    &mut paths,
                )));
            };
            Ok(Ok((provider, generation, saved_antigravity, launch, paths)))
        })
        .await
        .map_err(store_error)??;
        let (provider, generation, saved_antigravity, mut launch, mut paths) = match prepared {
            Ok(prepared) => prepared,
            Err(missing) => return Ok(missing),
        };
        let discovery = if provider.id == app_key::ID {
            app_key::discover_models(&mut launch, generation.as_deref()).await?
        } else {
            probe_models(&launch, provider.kind != "acp").await
        };
        let handler = self.clone();
        tokio::task::spawn_blocking(move || -> Result<Value, AppIpcError> {
            let mut descriptor = provider.descriptor(&discovery, true, &mut paths);
            if provider.id == app_key::ID {
                descriptor["use_for_new_chats"] = json!(discovery.error.is_none());
            }
            if discovery.error.is_none() {
                handler.persist_acp_provider(&provider, &discovery, generation.as_deref())?;
            } else if let Some(saved) = saved_antigravity.filter(|saved| {
                discovery.sign_in_required() && saved.revision() == provider.revision()
            }) {
                handler.persist_acp_provider(&saved, &discovery, generation.as_deref())?;
            }
            Ok(descriptor)
        })
        .await
        .map_err(store_error)?
    }

    pub(super) fn remove_acp_provider(&self, payload: Value) -> Result<Value, AppIpcError> {
        let id = payload["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or_else(|| invalid_provider("ACP provider id is required"))?;
        let mut db = provider_db()?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(store_error)?;
        let before = inventory::revision(&tx)?;
        // The reserved App Key row can be explicitly removed even if its config
        // is unreadable. Never derive an identity or a launch from damaged JSON.
        let previous = if id == app_key::ID {
            let expected = payload["expectedGeneration"]
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| invalid_provider("Missing App Key connection generation"))?;
            if let Some(current) = app_key_connection_generation(&tx)? {
                if current != expected {
                    return Err(AppIpcError::new(
                        "acp_provider_update_conflict",
                        "App Key connection changed. Reopen settings to retry.",
                    ));
                }
            }
            None
        } else {
            stored_provider(&tx, id)?
        };
        let removed = tx
            .execute("DELETE FROM providers WHERE id = ?1", [id])
            .map_err(store_error)?
            != 0;
        inventory::commit_change(tx, before, id, None, None)?;
        if id == ANTIGRAVITY_ID {
            stale_models::invalidate_cleaned(&provider_db_path());
        }
        if removed && id == app_key::ID {
            self.live_acp_sessions.invalidate_instance(id);
        } else if let Some(provider) = previous {
            self.live_acp_sessions.invalidate(id, &provider.revision());
        }
        Ok(json!({"removed": removed}))
    }

    pub(super) fn persist_acp_provider(
        &self,
        provider: &AcpProvider,
        discovery: &Discovery,
        previous_generation: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let current_revision = provider.revision();
        if let Some(previous) = persist_provider(provider, discovery, previous_generation)? {
            let previous_revision = previous.revision();
            if previous_revision != current_revision {
                self.live_acp_sessions
                    .invalidate(&provider.id, &previous_revision);
            }
        }
        if discovery.sign_in_required() {
            self.live_acp_sessions
                .clear_idle(&provider.id, &current_revision);
        }
        Ok(())
    }

    pub(super) fn managed_antigravity_provider(&self) -> Result<AcpProvider, AppIpcError> {
        match self.resolve_acp_provider(ANTIGRAVITY_ID) {
            Err(error) if error.code == "provider_unavailable" => Ok(AcpProvider::antigravity()),
            result => result,
        }
    }

    pub(in crate::runtime_work::handler) fn mark_antigravity_sign_in_required(
        &self,
        expected_revision: &str,
        expected_generation: &str,
    ) {
        if !provider_db_path().try_exists().unwrap_or(false) {
            return;
        }
        let Ok(mut db) = provider_db() else {
            return;
        };
        let needs_update = |conn: &Connection| -> Option<AcpProvider> {
            let (config, snapshot, generation): (String, String, String) = conn
                .query_row(
                    "SELECT config, snapshot, generation FROM providers WHERE id = ?1",
                    [ANTIGRAVITY_ID],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .ok()??;
            if generation != expected_generation {
                return None;
            }
            let provider: AcpProvider = serde_json::from_str(&config).ok()?;
            if provider.revision() != expected_revision {
                return None;
            }
            let existing: Discovery = serde_json::from_str(&snapshot).ok()?;
            if existing.sign_in_required() && existing.models.is_empty() {
                self.live_acp_sessions
                    .clear_idle(ANTIGRAVITY_ID, expected_revision);
                return None;
            }
            Some(provider)
        };
        if needs_update(&db).is_none() {
            return;
        }
        let Ok(tx) = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate) else {
            return;
        };
        let Some(provider) = needs_update(&tx) else {
            return;
        };
        let Ok(before) = inventory::revision(&tx) else {
            return;
        };
        let discovery = Discovery::authentication_required();
        let Ok(snapshot) = serde_json::to_string(&discovery) else {
            return;
        };
        // Keep `generation` unchanged because only the discovery snapshot changed, not
        // `config`. An in-progress Antigravity sign-in that captured `expected_generation`
        // can still persist its newly authorized profile without hitting a conflict, while
        // any completed sign-in or config save rotates `generation` and rejects stale turns.
        if matches!(
            tx.execute(
                "UPDATE providers SET snapshot = ?2, config=json_remove(config,'$.inventory')
                 WHERE id = ?1 AND generation = ?3",
                params![ANTIGRAVITY_ID, snapshot, expected_generation],
            ),
            Ok(1)
        ) && model_index::replace(&tx, &provider, &discovery).is_ok()
            && inventory::commit_change(tx, before, ANTIGRAVITY_ID, None, Some(&discovery)).is_ok()
        {
            stale_models::record_cleaned(&provider_db_path(), expected_generation.to_owned());
            self.live_acp_sessions
                .clear_idle(ANTIGRAVITY_ID, expected_revision);
        }
    }

    pub(super) fn configured_provider_revision(&self, id: &str) -> Result<String, AppIpcError> {
        self.resolve_acp_provider(id)
            .map(|provider| provider.revision())
    }

    pub(super) fn resolve_acp_provider(&self, id: &str) -> Result<AcpProvider, AppIpcError> {
        self.resolve_acp_provider_with_generation(id, None)
            .map(|(provider, _)| provider)
    }
}

fn provider_with_generation(
    db: &Connection,
    id: &str,
) -> Result<(AcpProvider, String), AppIpcError> {
    let _snapshot = if db.is_autocommit() {
        Some(db.unchecked_transaction().map_err(store_error)?)
    } else {
        None
    };
    let missing = || AppIpcError::new("provider_unavailable", "ACP provider is not configured");
    let provider = stored_provider(db, id)?.ok_or_else(missing)?;
    if !provider.matches_identity(id) {
        return Err(invalid_provider("Invalid ACP provider identity"));
    }
    let generation = generation_in(db, id)?.ok_or_else(missing)?;
    Ok((provider, generation))
}

fn stored_config(db: &Connection, id: &str) -> Result<Option<String>, AppIpcError> {
    db.query_row("SELECT config FROM providers WHERE id = ?1", [id], |row| {
        row.get::<_, String>(0)
    })
    .optional()
    .map_err(store_error)
}

fn stored_provider(db: &Connection, id: &str) -> Result<Option<AcpProvider>, AppIpcError> {
    stored_config(db, id)?
        .map(|data| serde_json::from_str(&data).map_err(store_error))
        .transpose()
}

pub(super) fn has_configured_provider() -> Result<bool, AppIpcError> {
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        return Ok(false);
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(store_error)?;
    db.busy_timeout(DB_BUSY_TIMEOUT).map_err(store_error)?;
    // Removing a configured provider deletes its row.
    db.query_row("SELECT EXISTS(SELECT 1 FROM providers)", [], |row| {
        row.get(0)
    })
    .map_err(store_error)
}

// Removal identifies the saved connection, even when its JSON is unreadable.
// Model invalidation may rotate the inventory generation without reconnecting.
fn app_key_connection_generation(db: &Connection) -> Result<Option<String>, AppIpcError> {
    db.query_row(
        "SELECT generation FROM providers WHERE id=?1",
        [app_key::ID],
        |row| row.get(0),
    )
    .optional()
    .map_err(store_error)
}

fn provider_to_save(input: &SaveProvider) -> Result<AcpProvider, AppIpcError> {
    if let Some(preset) = AcpPreset::by_kind(&input.kind) {
        if input.id.as_deref().is_some_and(|id| id != preset.id) {
            return Err(invalid_provider("Invalid ACP provider id"));
        }
        return Ok(AcpProvider::from_preset(preset));
    }
    let mut provider = match input.kind.as_str() {
        ANTIGRAVITY_ID => AcpProvider::antigravity(),
        app_key::ID if cfg!(target_os = "macos") => AcpProvider::antigravity_app(),
        "acp" => AcpProvider {
            id: input
                .id
                .clone()
                .unwrap_or_else(|| format!("acp-{}", uuid::Uuid::new_v4())),
            kind: "acp".into(),
            label: "ACP".into(),
            executable: String::new(),
            args: Vec::new(),
            profile_directory: None,
            billing_version: 0,
        },
        _ => return Err(invalid_provider("Unsupported ACP provider kind")),
    };
    if !valid_id(&provider.id)
        || (provider.kind == "acp"
            && (!provider.id.starts_with("acp-") || AcpPreset::by_id(&provider.id).is_some()))
        || input.id.as_ref().is_some_and(|id| id != &provider.id)
    {
        return Err(invalid_provider("Invalid ACP provider id"));
    }
    if let Some(label) = input
        .label
        .as_ref()
        .filter(|_| provider.kind != app_key::ID)
    {
        provider.label = label.trim().to_owned();
    }
    if let Some(executable) = &input.executable {
        provider.executable = executable.trim().to_owned();
    }
    if provider.kind == "acp" {
        provider.args = input.args.clone().unwrap_or_default();
    }
    if provider.executable.is_empty()
        || provider.executable.contains('\0')
        || provider.label.is_empty()
    {
        return Err(invalid_provider("An executable and label are required"));
    }
    Ok(provider)
}

fn valid_id(id: &str) -> bool {
    if id == app_key::ID {
        return cfg!(target_os = "macos");
    }
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub(super) fn provider_db_path() -> PathBuf {
    crate::runtime_work::store::runtime_work_dir().join("acp-providers.sqlite")
}

fn provider_db() -> Result<Connection, AppIpcError> {
    let root = crate::runtime_work::store::runtime_work_dir();
    std::fs::create_dir_all(&root).map_err(store_error)?;
    let mut db = Connection::open(provider_db_path()).map_err(store_error)?;
    db.busy_timeout(DB_BUSY_TIMEOUT).map_err(store_error)?;
    if !model_index::table_exists(&db, "providers").map_err(store_error)? {
        db.execute(
            "CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL, generation TEXT NOT NULL)",
            [],
        )
        .map_err(store_error)?;
    }
    model_index::initialize(&mut db)?;
    Ok(db)
}

fn generation_in(db: &Connection, id: &str) -> Result<Option<String>, AppIpcError> {
    inventory::generation(db, id)
}

pub(super) fn provider_generation(id: &str) -> Result<Option<String>, AppIpcError> {
    generation_in(&provider_db()?, id)
}

#[cfg(test)]
pub(super) fn provider_model_revision() -> Result<String, AppIpcError> {
    inventory::revision(&provider_db()?)
}

fn persist_provider(
    provider: &AcpProvider,
    discovery: &Discovery,
    previous_generation: Option<&str>,
) -> Result<Option<AcpProvider>, AppIpcError> {
    let mut db = provider_db()?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    let before = inventory::revision(&tx)?;
    // The previous command is only needed to invalidate sessions when it changes.
    // Presets have a fixed command, so reconnect can replace even unreadable JSON.
    let previous = if previous_generation.is_some() && AcpPreset::by_id(&provider.id).is_none() {
        stored_provider(&tx, &provider.id)?
    } else {
        None
    };
    let generation = uuid::Uuid::new_v4().to_string();
    let (config, snapshot) = if provider.id == app_key::ID {
        (
            app_key::saved_config(&tx, provider)?,
            serde_json::to_string(&inventory::compact(discovery)).map_err(store_error)?,
        )
    } else {
        let snapshot = serde_json::to_string(discovery).map_err(store_error)?;
        (
            inventory::config(provider, discovery, &generation, snapshot.len())?,
            snapshot,
        )
    };
    let written = match previous_generation {
        Some(previous) if provider.id == app_key::ID && generation_in(&tx, &provider.id)?.as_deref() != Some(previous) => Ok(0),
        Some(previous) => tx.execute(
            "UPDATE providers SET config = ?2, snapshot = ?3, generation = ?4
             WHERE id = ?1 AND (id = ?6 OR generation = ?5)",
            params![provider.id, config, snapshot, generation, previous, app_key::ID],
        ),
        None => tx.execute(
            "INSERT OR IGNORE INTO providers (id, config, snapshot, generation) VALUES (?1, ?2, ?3, ?4)",
            params![provider.id, config, snapshot, generation],
        ),
    }.map_err(store_error)?;
    if written == 0 {
        return Err(AppIpcError::new(
            "acp_provider_update_conflict",
            "ACP provider changed during discovery; reload settings to retry",
        ));
    }
    model_index::replace(&tx, provider, discovery)?;
    let verified = if provider.id == app_key::ID {
        Some(
            discovery
                .app_key_read
                .ok_or_else(|| invalid_provider("Missing App Key authorization"))?,
        )
    } else {
        None
    };
    inventory::commit_change(tx, before, &provider.id, verified, Some(discovery))?;
    if provider.id == ANTIGRAVITY_ID && !stale_models::has_stale_models(discovery) {
        stale_models::record_cleaned(&provider_db_path(), generation);
    }
    Ok(previous)
}

fn invalid_provider(message: &'static str) -> AppIpcError {
    AppIpcError::new("bad_request", message)
}

fn store_error(_: impl std::fmt::Display) -> AppIpcError {
    AppIpcError::new(
        "acp_provider_store_unavailable",
        "ACP provider storage is unavailable",
    )
}

pub(super) fn supported_command_approvals(
    provider_kind: &str,
    capabilities: &Value,
) -> Vec<&'static str> {
    let auto_review = capabilities.get("autoReview").and_then(Value::as_bool);
    supported_command_approvals_for(provider_kind, auto_review)
}

pub(super) fn supported_command_approvals_for(
    provider_kind: &str,
    auto_review: Option<bool>,
) -> Vec<&'static str> {
    if matches!(provider_kind, ANTIGRAVITY_ID | app_key::ID) {
        if auto_review == Some(false) {
            vec!["manual", "automatic"]
        } else {
            vec!["manual", "ai", "automatic"]
        }
    } else if auto_review == Some(true) {
        vec!["manual", "ai"]
    } else {
        Vec::new()
    }
}

pub(super) async fn discover(launch: &Launch) -> Discovery {
    probe_models(launch, launch.is_antigravity()).await
}

// Only known providers own an account flow. An arbitrary ACP command cannot
// signal that a managed account has expired.
async fn probe_models(launch: &Launch, report_authentication: bool) -> Discovery {
    match tokio::time::timeout(PROBE_TIMEOUT, AcpSession::discover(launch)).await {
        Ok(Ok(session)) => Discovery {
            app_key_read: None,
            indexed_models: false,
            error: None,
            capabilities: json!({
                "loadSession": session.can_resume(),
                "autoReview": session.supports_auto_review(),
                "promptCapabilities": {
                    "image": session.agent_capabilities()["promptCapabilities"]["image"] == true,
                    "audio": session.agent_capabilities()["promptCapabilities"]["audio"] == true,
                    "embeddedContext": session.agent_capabilities()["promptCapabilities"]["embeddedContext"] == true,
                },
            }),
            models: discovered_models(session.models()),
            provider_model_aliases: session.compatible_model_ids().map(str::to_owned).collect(),
        },
        Ok(Err(wegent_acp_harness::AcpError::Launch(error)))
            if error.kind() == std::io::ErrorKind::NotFound =>
        {
            Discovery {
                error: Some("executable_not_found".into()),
                ..Discovery::default()
            }
        }
        Ok(Err(AcpError::AuthenticationRequired)) if report_authentication => {
            Discovery::authentication_required()
        }
        Ok(Err(_)) => Discovery {
            error: Some("connection_failed".into()),
            ..Discovery::default()
        },
        Err(_) => Discovery {
            error: Some("connection_timed_out".into()),
            ..Discovery::default()
        },
    }
}

fn discovered_models(models: &[SessionModel]) -> Vec<ProviderModel> {
    if models.is_empty() {
        return vec![ProviderModel {
            id: "acp-default".into(),
            label: "Default".into(),
            is_default: true,
            family: None,
        }];
    }
    models
        .iter()
        .map(|model| ProviderModel {
            id: model.id.clone(),
            label: model.name.clone(),
            is_default: model.is_default,
            family: model.family.clone(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_directory_preserves_native_model_ids_and_labels() {
        let discovery = Discovery {
            models: discovered_models(&[SessionModel {
                id: "configured/model".into(),
                name: "Configured model".into(),
                is_default: true,
                family: Some(SessionModelFamily {
                    id: "configured".into(),
                    label: "Configured family".into(),
                    effort: wegent_acp_harness::SessionModelEffort {
                        id: "low".into(),
                        label: "Lower".into(),
                        order: 0,
                    },
                }),
            }]),
            provider_model_aliases: vec!["configured".into()],
            ..Discovery::default()
        };
        let provider = AcpProvider::antigravity();

        assert_eq!(
            provider.public_models(&discovery).next().unwrap(),
            json!({
                "runtime": "acp", "provider": "antigravity",
                "provider_instance_id": "antigravity", "model_id": "configured/model",
                "local_model_id": "configured/model", "label": "Configured model",
                "account_label": "Antigravity", "is_default": true,
                "supported_permission_modes": ["full-access"],
                "supported_command_approvals": ["manual", "ai", "automatic"],
                "provider_model_aliases": ["configured"],
                "model_family": {
                    "id": "configured",
                    "label": "Configured family",
                    "effort": {"id": "low", "label": "Lower", "order": 0}
                },
            })
        );
    }

    #[test]
    fn supported_command_approvals_reflect_provider_auto_review_capability() {
        assert_eq!(
            supported_command_approvals(ANTIGRAVITY_ID, &json!({"autoReview": true})),
            vec!["manual", "ai", "automatic"]
        );
        assert_eq!(
            supported_command_approvals(ANTIGRAVITY_ID, &json!({"autoReview": false})),
            vec!["manual", "automatic"]
        );
        assert_eq!(
            supported_command_approvals(ANTIGRAVITY_ID, &Value::Null),
            vec!["manual", "ai", "automatic"]
        );
        assert_eq!(
            supported_command_approvals("acp", &json!({"autoReview": true})),
            vec!["manual", "ai"]
        );
        assert!(supported_command_approvals("opencode", &json!({"autoReview": false})).is_empty());
    }

    #[test]
    fn public_directory_omits_executable_and_arguments() {
        let mut provider = AcpProvider::antigravity();
        provider.executable = "/opt/test/agy".into();
        let discovery = Discovery::default();

        let local = provider.descriptor(&discovery, true, &mut Installations::default());
        assert_eq!(local["executable"], "/opt/test/agy");
        assert_eq!(local["args"], json!(["acp"]));
        let public = provider.descriptor(&discovery, false, &mut Installations::default());
        assert!(public.get("executable").is_none());
        assert!(public.get("resolved_executable").is_none());
        assert!(public.get("args").is_none());
    }
}
