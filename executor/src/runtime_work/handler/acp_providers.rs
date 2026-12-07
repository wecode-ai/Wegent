// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{path::PathBuf, time::Duration};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wegent_acp_harness::{AcpError, AcpSession, Launch, SessionModel, SessionModelFamily};

use super::*;

pub(super) mod model_index;
mod verification;

pub(super) const ANTIGRAVITY_ID: &str = "antigravity";
const OPENCODE_ID: &str = "acp-opencode";
const OPENCODE_KIND: &str = "opencode";
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct AcpProvider {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub executable: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) profile_directory: Option<String>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(super) struct Discovery {
    pub(super) error: Option<String>,
    capabilities: Value,
    models: Vec<ProviderModel>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    provider_model_aliases: Vec<String>,
}

impl Discovery {
    fn authentication_required() -> Self {
        Self {
            error: Some("authentication_required".into()),
            ..Self::default()
        }
    }

    fn sign_in_required(&self) -> bool {
        self.error.as_deref() == Some("authentication_required")
    }
}

#[derive(Deserialize)]
struct DiscoveryStatus {
    error: Option<String>,
    capabilities: Value,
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
}

impl AcpProvider {
    pub(crate) fn launch(&self, cwd: PathBuf) -> Launch {
        if self.kind != ANTIGRAVITY_ID {
            return Launch::stdio(self.executable.clone(), self.args.clone(), cwd);
        }
        let mut launch = Launch::antigravity(self.executable.clone(), cwd);
        let profile =
            antigravity_profile_root().join(self.profile_directory.as_deref().unwrap_or("default"));
        let gemini_home = profile.display().to_string();
        launch.args.extend([
            "--gemini-dir".into(),
            gemini_home.clone(),
            "--app-data-dir".into(),
            "antigravity-acp".into(),
        ]);
        // Antigravity 1.5 uses its shared keyring outside SSH, even with the file-storage flag.
        launch.env.extend([
            ("GEMINI_HOME".into(), gemini_home),
            ("AGY_ACP_FORCE_FILE_STORAGE".into(), "1".into()),
            ("SSH_CONNECTION".into(), "127.0.0.1 0 127.0.0.1 0".into()),
            ("PYTHONUNBUFFERED".into(), "1".into()),
            ("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()),
        ]);
        launch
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
            executable: antigravity_executable(),
            args: vec!["acp".into()],
            profile_directory: None,
        }
    }

    fn opencode() -> Self {
        Self {
            id: OPENCODE_ID.into(),
            kind: OPENCODE_KIND.into(),
            label: "OpenCode".into(),
            executable: "opencode".into(),
            args: vec!["acp".into()],
            profile_directory: None,
        }
    }

    fn descriptor(&self, discovery: &Discovery, include_config: bool) -> Value {
        let mut descriptor = json!({
            "id": self.id, "kind": self.kind, "runtime": "acp", "label": self.label,
            "available": discovery.error.is_none(), "error": discovery.error,
            "capabilities": discovery.capabilities,
        });
        if include_config {
            descriptor["executable"] = json!(self.executable);
            descriptor["args"] = json!(self.args);
        }
        descriptor
    }

    fn public_models<'a>(&'a self, discovery: &'a Discovery) -> impl Iterator<Item = Value> + 'a {
        discovery
            .models
            .iter()
            .enumerate()
            .map(move |(index, model)| {
                let mut entry = json!({
                    "runtime": "acp", "provider": self.id, "provider_instance_id": self.id,
                    "model_id": model.id, "local_model_id": model.id, "label": model.label,
                    "account_label": self.label, "is_default": model.is_default,
                    "supported_permission_modes": ["full-access"],
                });
                if index == 0 && !discovery.provider_model_aliases.is_empty() {
                    entry["provider_model_aliases"] = json!(discovery.provider_model_aliases);
                }
                if let Some(family) = &model.family {
                    entry["model_family"] = json!(family);
                }
                entry
            })
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn list_acp_providers(&self) -> Result<Value, AppIpcError> {
        let mut providers = self.local_runner_installation_descriptors();
        let (configured, _) = tokio::task::spawn_blocking(|| read_catalog(true, false))
            .await
            .map_err(store_error)??;
        providers.extend(configured);
        Ok(json!({"provider_instances": providers}))
    }

    pub(super) async fn write_acp_provider(&self, payload: Value) -> Result<Value, AppIpcError> {
        let input = serde_json::from_value::<SaveProvider>(payload)
            .map_err(|_| invalid_provider("Invalid ACP provider configuration"))?;
        let mut provider = provider_to_save(&input)?;
        let generation = provider_generation(&provider.id)?;
        if provider.kind == OPENCODE_KIND {
            let Some(executable) =
                crate::local::harnesses::resolve_installed_harness(OPENCODE_KIND)
            else {
                return Ok(unconfigured_provider(
                    &provider,
                    "executable_not_found",
                    true,
                ));
            };
            provider.executable = executable.to_string_lossy().into_owned();
        }
        let saved_antigravity = if provider.kind == ANTIGRAVITY_ID {
            let saved = self.resolve_acp_provider(ANTIGRAVITY_ID).ok();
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
        let cwd = match input.workspace_path {
            Some(path) if path.is_absolute() && path.is_dir() => path,
            Some(_) => return Err(invalid_provider("ACP workspace path is unavailable")),
            None => crate::config::paths::executor_home().join("runtime-work/acp-discovery"),
        };
        tokio::fs::create_dir_all(&cwd).await.map_err(store_error)?;
        let discovery = discover(&provider.launch(cwd)).await;
        if discovery.error.is_none() {
            self.persist_acp_provider(&provider, &discovery, generation.as_deref())?;
        } else if let Some(saved) = saved_antigravity
            .filter(|saved| discovery.sign_in_required() && saved.revision() == provider.revision())
        {
            self.persist_acp_provider(&saved, &discovery, generation.as_deref())?;
        }
        Ok(provider.descriptor(&discovery, true))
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
        let removed = stored_provider(&tx, id)?;
        tx.execute("DELETE FROM providers WHERE id = ?1", [id])
            .map_err(store_error)?;
        tx.commit().map_err(store_error)?;
        if let Some(provider) = removed.as_ref() {
            self.live_acp_sessions.invalidate(id, &provider.revision());
        }
        Ok(json!({"removed": removed.is_some()}))
    }

    pub(super) fn persist_acp_provider(
        &self,
        provider: &AcpProvider,
        discovery: &Discovery,
        previous_generation: Option<&str>,
    ) -> Result<(), AppIpcError> {
        if let Some(previous) = persist_provider(provider, discovery, previous_generation)? {
            let previous_revision = previous.revision();
            if previous_revision != provider.revision() {
                self.live_acp_sessions
                    .invalidate(&provider.id, &previous_revision);
            }
        }
        Ok(())
    }

    pub(super) fn resolve_acp_provider(&self, id: &str) -> Result<AcpProvider, AppIpcError> {
        if !valid_id(id) {
            return Err(invalid_provider("Invalid ACP provider id"));
        }
        stored_provider(&provider_db()?, id)?.ok_or_else(|| {
            AppIpcError::new("provider_unavailable", "ACP provider is not configured")
        })
    }
}

fn stored_provider(db: &Connection, id: &str) -> Result<Option<AcpProvider>, AppIpcError> {
    db.query_row("SELECT config FROM providers WHERE id = ?1", [id], |row| {
        row.get::<_, String>(0)
    })
    .optional()
    .map_err(store_error)?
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
    db.busy_timeout(Duration::from_secs(2))
        .map_err(store_error)?;
    // Removing a configured provider deletes its row.
    db.query_row("SELECT EXISTS(SELECT 1 FROM providers)", [], |row| {
        row.get(0)
    })
    .map_err(store_error)
}

pub(super) fn read_catalog(
    include_config: bool,
    include_models: bool,
) -> Result<(Vec<Value>, Vec<Value>), AppIpcError> {
    let mut descriptors = vec![unconfigured_provider(
        &AcpProvider::antigravity(),
        "not_configured",
        include_config,
    )];
    if include_config {
        descriptors.push(unconfigured_provider(
            &AcpProvider::opencode(),
            "not_configured",
            true,
        ));
    }
    if !provider_db_path().try_exists().map_err(store_error)? {
        return Ok((descriptors, Vec::new()));
    }
    let db = provider_db()?;
    let mut query = db
        .prepare("SELECT config, snapshot FROM providers ORDER BY id")
        .map_err(store_error)?;
    let rows = query
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(store_error)?;
    let mut models = Vec::new();
    for row in rows {
        let (config, snapshot) = row.map_err(store_error)?;
        let provider: AcpProvider = serde_json::from_str(&config).map_err(store_error)?;
        let discovery = if include_models {
            serde_json::from_str(&snapshot).map_err(store_error)?
        } else {
            let status: DiscoveryStatus = serde_json::from_str(&snapshot).map_err(store_error)?;
            Discovery {
                error: status.error,
                capabilities: status.capabilities,
                ..Discovery::default()
            }
        };
        let descriptor = provider.descriptor(&discovery, include_config);
        match provider.id.as_str() {
            ANTIGRAVITY_ID => descriptors[0] = descriptor,
            OPENCODE_ID if include_config => descriptors[1] = descriptor,
            _ => descriptors.push(descriptor),
        }
        if include_models {
            models.extend(provider.public_models(&discovery));
        }
    }
    Ok((descriptors, models))
}

fn unconfigured_provider(provider: &AcpProvider, error: &str, include_config: bool) -> Value {
    provider.descriptor(
        &Discovery {
            error: Some(error.into()),
            ..Discovery::default()
        },
        include_config,
    )
}

fn provider_to_save(input: &SaveProvider) -> Result<AcpProvider, AppIpcError> {
    if input.kind == OPENCODE_KIND {
        if input.id.as_deref().is_some_and(|id| id != OPENCODE_ID) {
            return Err(invalid_provider("Invalid ACP provider id"));
        }
        return Ok(AcpProvider::opencode());
    }
    let mut provider = match input.kind.as_str() {
        ANTIGRAVITY_ID => AcpProvider::antigravity(),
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
        },
        _ => return Err(invalid_provider("Unsupported ACP provider kind")),
    };
    if !valid_id(&provider.id)
        || (provider.kind == "acp"
            && (!provider.id.starts_with("acp-") || provider.id == OPENCODE_ID))
        || input.id.as_ref().is_some_and(|id| id != &provider.id)
    {
        return Err(invalid_provider("Invalid ACP provider id"));
    }
    if let Some(label) = &input.label {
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
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn antigravity_executable() -> String {
    dirs::home_dir()
        .map(|home| home.join(".local/bin/agy"))
        .filter(|path| path.is_file())
        .and_then(|path| path.into_os_string().into_string().ok())
        .unwrap_or_else(|| "agy".into())
}

pub(super) fn antigravity_profile_root() -> PathBuf {
    crate::runtime_work::store::runtime_work_dir().join("antigravity-profiles")
}

fn provider_db_path() -> PathBuf {
    crate::runtime_work::store::runtime_work_dir().join("acp-providers.sqlite")
}

fn provider_db() -> Result<Connection, AppIpcError> {
    let root = crate::runtime_work::store::runtime_work_dir();
    std::fs::create_dir_all(&root).map_err(store_error)?;
    let mut db = Connection::open(provider_db_path()).map_err(store_error)?;
    db.busy_timeout(Duration::from_secs(2))
        .map_err(store_error)?;
    db.execute(
        "CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL, generation TEXT NOT NULL)",
        [],
    )
    .map_err(store_error)?;
    model_index::initialize(&mut db)?;
    Ok(db)
}

pub(super) fn provider_generation(id: &str) -> Result<Option<String>, AppIpcError> {
    provider_db()?
        .query_row(
            "SELECT generation FROM providers WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(store_error)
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
    let previous = if previous_generation.is_some() {
        stored_provider(&tx, &provider.id)?
    } else {
        None
    };
    let config = serde_json::to_string(provider).map_err(store_error)?;
    let snapshot = serde_json::to_string(discovery).map_err(store_error)?;
    let generation = uuid::Uuid::new_v4().to_string();
    let written = match previous_generation {
        Some(previous) => tx.execute(
            "UPDATE providers SET config = ?2, snapshot = ?3, generation = ?4
             WHERE id = ?1 AND generation = ?5",
            params![provider.id, config, snapshot, generation, previous],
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
    tx.commit().map_err(store_error)?;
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

pub(super) async fn discover(launch: &Launch) -> Discovery {
    match tokio::time::timeout(PROBE_TIMEOUT, AcpSession::launch(launch, None)).await {
        Ok(Ok(session)) => Discovery {
            error: None,
            capabilities: json!({
                "loadSession": session.can_resume(),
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
        Ok(Err(AcpError::AuthenticationRequired)) if launch.is_antigravity() => {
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
    fn opencode_preset_has_a_reserved_id_and_fixed_command() {
        let requested = serde_json::from_value(json!({
            "id": OPENCODE_ID, "kind": "opencode", "label": "Override",
            "executable": "/opt/custom", "args": ["custom-command"],
        }))
        .unwrap();
        let provider = provider_to_save(&requested).unwrap();
        assert_eq!(provider.id, OPENCODE_ID);
        assert_eq!(provider.label, "OpenCode");
        assert_eq!(provider.executable, "opencode");
        assert_eq!(provider.args, ["acp"]);

        let custom = SaveProvider {
            kind: "acp".into(),
            ..requested
        };
        assert!(provider_to_save(&custom).is_err());
    }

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
    fn public_directory_omits_executable_and_arguments() {
        let mut provider = AcpProvider::antigravity();
        provider.executable = "/opt/test/agy".into();
        let discovery = Discovery::default();

        let local = provider.descriptor(&discovery, true);
        assert_eq!(local["executable"], "/opt/test/agy");
        assert_eq!(local["args"], json!(["acp"]));
        let public = provider.descriptor(&discovery, false);
        assert!(public.get("executable").is_none());
        assert!(public.get("args").is_none());
    }
}
