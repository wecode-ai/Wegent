// SPDX-License-Identifier: Apache-2.0

//! Short-lived in-process action token leases, verified `cliAction` execution,
//! and crash-atomic persistent write-ahead outbox for connection actions.

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::local::app_ipc::AppIpcError;

const LEASE_TTL: Duration = Duration::from_secs(90);
const MAX_ACTIVE_LEASES: usize = 4096;
const MAX_INPUT_FILE_BYTES: usize = 256 * 1024;
const MAX_ARG_BYTES: usize = 4096;
const MAX_ARGS_LEN: usize = 64;
const MAX_OUTBOX_FILE_BYTES: u64 = 64 * 1024;

pub(crate) type AdmitCallback = Arc<dyn Fn() -> Result<(), AppIpcError> + Send + Sync>;

struct ActionLeaseEntry {
    user: i64,
    provider_id: String,
    action_id: String,
    expires_at: Instant,
    consumed: bool,
    admit: AdmitCallback,
}

#[derive(Default)]
struct LeaseRegistry {
    entries: HashMap<String, ActionLeaseEntry>,
    expirations: BTreeSet<(Instant, String)>,
}

impl LeaseRegistry {
    fn purge_expired(&mut self, now: Instant) {
        while let Some((expires_at, _)) = self.expirations.first() {
            if *expires_at > now {
                break;
            }
            if let Some((_, token)) = self.expirations.pop_first() {
                self.entries.remove(&token);
            }
        }
    }

    fn insert(&mut self, token: String, entry: ActionLeaseEntry, now: Instant) {
        self.purge_expired(now);
        while self.entries.len() >= MAX_ACTIVE_LEASES {
            let Some((_, oldest)) = self.expirations.pop_first() else {
                break;
            };
            self.entries.remove(&oldest);
        }
        self.expirations.insert((entry.expires_at, token.clone()));
        self.entries.insert(token, entry);
    }

    fn remove(&mut self, token: &str) {
        if let Some(entry) = self.entries.remove(token) {
            self.expirations
                .remove(&(entry.expires_at, token.to_owned()));
        }
    }
}

fn lease_registry() -> &'static Mutex<LeaseRegistry> {
    static REGISTRY: OnceLock<Mutex<LeaseRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}

/// Dropping this guard immediately revokes the minted `actionToken`.
pub(crate) struct ActionLeaseGuard {
    token: String,
}

impl ActionLeaseGuard {
    pub(crate) fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for ActionLeaseGuard {
    fn drop(&mut self) {
        if let Ok(mut leases) = lease_registry().lock() {
            leases.remove(&self.token);
        }
    }
}

/// Mint an opaque, short-lived, in-process action lease bound to `(user, provider_id, action_id, admit)`.
pub(crate) fn mint(
    user: i64,
    provider_id: &str,
    action_id: &str,
    admit: AdmitCallback,
) -> ActionLeaseGuard {
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let now = Instant::now();
    let mut leases = lease_registry()
        .lock()
        .expect("action lease registry poisoned");
    leases.insert(
        token.clone(),
        ActionLeaseEntry {
            user,
            provider_id: provider_id.to_owned(),
            action_id: action_id.to_owned(),
            expires_at: now + LEASE_TTL,
            consumed: false,
            admit,
        },
        now,
    );
    ActionLeaseGuard { token }
}

fn action_denied(message: &str) -> AppIpcError {
    AppIpcError::new("connection_action_denied", message)
}

fn action_token_replayed(message: &str) -> AppIpcError {
    AppIpcError::new("connection_action_token_replayed", message)
}

/// Atomically verify and consume a one-time `actionToken` so each minted lease
/// authorizes at most one external CLI action invocation.
fn claim_lease(
    token: &str,
    provider_id: &str,
) -> Result<(i64, String, AdmitCallback), AppIpcError> {
    if token.is_empty() || provider_id.is_empty() {
        return Err(action_denied(
            "Valid actionToken and providerId are required",
        ));
    }
    let now = Instant::now();
    let mut leases = lease_registry()
        .lock()
        .map_err(|_| action_denied("Action lease registry is unavailable"))?;
    let Some(entry) = leases.entries.get_mut(token) else {
        return Err(action_denied("Action token is missing or expired"));
    };
    if entry.provider_id != provider_id {
        if entry.expires_at <= now {
            leases.remove(token);
            return Err(action_denied("Action token is missing or expired"));
        }
        return Err(action_denied(
            "Action token does not match the requested provider",
        ));
    }
    if entry.consumed {
        if entry.expires_at <= now {
            leases.remove(token);
        }
        return Err(action_token_replayed("Action token has already been used"));
    }
    if entry.expires_at <= now {
        leases.remove(token);
        return Err(action_denied("Action token is missing or expired"));
    }
    entry.consumed = true;
    Ok((
        entry.user,
        entry.action_id.clone(),
        Arc::clone(&entry.admit),
    ))
}

/// Check that a previously claimed lease is still present (not revoked/dropped)
/// and unexpired right before launching the external CLI tool.
fn verify_claimed_lease_alive(token: &str, provider_id: &str) -> Result<(), AppIpcError> {
    if token.is_empty() || provider_id.is_empty() {
        return Err(action_denied(
            "Valid actionToken and providerId are required",
        ));
    }
    let now = Instant::now();
    let mut leases = lease_registry()
        .lock()
        .map_err(|_| action_denied("Action lease registry is unavailable"))?;
    let Some(entry) = leases.entries.get(token) else {
        return Err(action_denied("Action token is missing or expired"));
    };
    if entry.expires_at <= now {
        leases.remove(token);
        return Err(action_denied("Action token is missing or expired"));
    }
    if entry.provider_id != provider_id || !entry.consumed {
        return Err(action_denied("Action token is no longer active"));
    }
    Ok(())
}

fn valid_flag(flag: &str) -> bool {
    flag.starts_with("--")
        && flag.len() > 2
        && flag[2..]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn build_action_arguments(
    declaration: &Value,
    payload: &Value,
) -> Result<(Vec<String>, Vec<tempfile::NamedTempFile>), AppIpcError> {
    let tool = payload["tool"]
        .as_str()
        .filter(|t| !t.is_empty())
        .ok_or_else(|| action_denied("Action tool name is required"))?;
    let spec = declaration["operations"]
        .get(tool)
        .filter(|v| v.is_object())
        .ok_or_else(|| action_denied("Action tool is not declared for this action"))?;

    let read_strings = |items: &Value| -> Result<Vec<String>, AppIpcError> {
        items
            .as_array()
            .ok_or_else(|| action_denied("Invalid declared command template"))?
            .iter()
            .map(|value| {
                value
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= MAX_ARG_BYTES && !s.contains('\0'))
                    .map(str::to_owned)
                    .ok_or_else(|| action_denied("Invalid declared command token"))
            })
            .collect()
    };

    let mut args = read_strings(&spec["command"])?;
    if args.is_empty() {
        return Err(action_denied("Declared action command cannot be empty"));
    }

    let allow_dash: BTreeSet<&str> = spec["allowDashValues"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();

    let parameters = spec["parameters"]
        .as_object()
        .ok_or_else(|| action_denied("Declared action parameters are invalid"))?;
    let provided_args = payload["arguments"]
        .as_object()
        .ok_or_else(|| action_denied("Action arguments must be an object"))?;

    let mut used_flags: BTreeSet<String> = args
        .iter()
        .filter(|a| a.starts_with("--"))
        .map(|a| a.split('=').next().unwrap_or(a).to_owned())
        .collect();

    for (name, value) in provided_args {
        let flag = parameters
            .get(name)
            .and_then(Value::as_str)
            .filter(|flag| valid_flag(flag))
            .ok_or_else(|| action_denied("Undeclared action argument"))?;
        let text = value
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= MAX_ARG_BYTES
                    && !s.contains('\0')
                    && !s.contains('\r')
                    && !s.contains('\n')
            })
            .ok_or_else(|| action_denied("Invalid action argument value"))?;
        if text.starts_with('-') {
            if !allow_dash.contains(name.as_str()) {
                return Err(action_denied(
                    "Leading dash argument value is not allowed for this parameter",
                ));
            }
            args.push(format!("{flag}={text}"));
        } else {
            args.extend([flag.to_owned(), text.to_owned()]);
        }
        used_flags.insert(flag.to_owned());
    }

    let mut temp_files = Vec::new();
    if let Some(input_files) = payload.get("inputFiles").filter(|v| !v.is_null()) {
        let provided_files = input_files
            .as_object()
            .ok_or_else(|| action_denied("Action inputFiles must be an object"))?;
        let declared_files = spec["inputFiles"]
            .as_object()
            .ok_or_else(|| action_denied("Action does not declare inputFiles"))?;
        for (file_key, content_value) in provided_files {
            let file_spec = declared_files
                .get(file_key)
                .ok_or_else(|| action_denied("Undeclared action inputFile"))?;
            let flag = file_spec["flag"]
                .as_str()
                .filter(|flag| valid_flag(flag) && !used_flags.contains(*flag))
                .ok_or_else(|| action_denied("Invalid or duplicate action inputFile flag"))?;
            let content = content_value
                .as_str()
                .ok_or_else(|| action_denied("Action inputFile value must be a UTF-8 string"))?;
            if content.len() > MAX_INPUT_FILE_BYTES {
                return Err(action_denied(
                    "Action inputFile exceeds the 256 KiB size limit",
                ));
            }
            let mut file = tempfile::Builder::new()
                .prefix("wework-action-input-")
                .tempfile()
                .map_err(|_| {
                    AppIpcError::new(
                        "connection_cli_unavailable",
                        "Cannot create private action input file",
                    )
                })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(file.path(), fs::Permissions::from_mode(0o600)).map_err(
                    |_| {
                        AppIpcError::new(
                            "connection_cli_unavailable",
                            "Cannot secure private action input file",
                        )
                    },
                )?;
            }
            file.write_all(content.as_bytes()).map_err(|_| {
                AppIpcError::new(
                    "connection_cli_unavailable",
                    "Cannot write private action input file",
                )
            })?;
            file.flush().map_err(|_| {
                AppIpcError::new(
                    "connection_cli_unavailable",
                    "Cannot flush private action input file",
                )
            })?;
            let path = file
                .path()
                .to_str()
                .ok_or_else(|| action_denied("Action input file path is not UTF-8"))?
                .to_owned();
            used_flags.insert(flag.to_owned());
            args.extend([flag.to_owned(), path]);
            temp_files.push(file);
        }
    }

    if let Some(output_args) = declaration.get("outputArgs") {
        args.extend(read_strings(output_args)?);
    }
    if args.len() > MAX_ARGS_LEN {
        return Err(action_denied("Action command exceeds argument limit"));
    }
    Ok((args, temp_files))
}

fn validate_optional_account_id(payload: &Value) -> Result<Option<String>, AppIpcError> {
    match payload.get("accountId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id))
            if !id.trim().is_empty()
                && id.len() <= 512
                && !id.contains('\0')
                && !id.contains('\r')
                && !id.contains('\n') =>
        {
            Ok(Some(id.clone()))
        }
        _ => Err(action_denied("Invalid accountId")),
    }
}

/// Handle `runtime.connections.cliAction`.
///
/// Fails closed with `connection_action_denied` unless accompanied by a valid
/// in-process `actionToken` minted by Executor AND a matching disk-verified
/// `cliActionTools` declaration.
pub(crate) async fn handle_cli_action<F>(
    payload: Value,
    account: Option<Value>,
    lookup_action_tool: F,
) -> Result<Value, AppIpcError>
where
    F: FnOnce(&str, &Value, &str, &str) -> Result<Value, AppIpcError>,
{
    let token = payload["actionToken"]
        .as_str()
        .ok_or_else(|| action_denied("Action token is required"))?;
    let provider_id = payload["providerId"]
        .as_str()
        .ok_or_else(|| action_denied("providerId is required"))?;
    let (lease_user, action_id, admit) = claim_lease(token, provider_id)?;

    let alias = payload["dependencyAlias"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| action_denied("dependencyAlias is required"))?;
    let declaration = lookup_action_tool(provider_id, &payload["source"], alias, &action_id)?;

    let account_id = validate_optional_account_id(&payload)?;
    let build_declaration = declaration.clone();
    let build_payload = payload.clone();
    let (args, _temp_files) = tokio::task::spawn_blocking(move || {
        build_action_arguments(&build_declaration, &build_payload)
    })
    .await
    .map_err(|_| {
        AppIpcError::new(
            "connection_cli_unavailable",
            "Action argument preparation task failed",
        )
    })??;

    let (root, key, installed_id) =
        super::connection_cli::resolve_cli_dependency(&payload, account).await?;
    if lease_user > 0
        && installed_id
            .as_ref()
            .is_some_and(|inst| inst.account["userId"].as_i64() != Some(lease_user))
    {
        return Err(action_denied(
            "Action dependency does not belong to the leased account",
        ));
    }

    let target = super::local_connector_auth::connection_auth_target(&root, &key, &declaration)?;
    let slug = target["connectorSlug"]
        .as_str()
        .ok_or_else(|| action_denied("Connector slug is unavailable"))?;

    let admission = || {
        verify_claimed_lease_alive(token, provider_id)?;
        admit()
    };

    super::local_connector_auth::run_connection_tool_checked(
        &root,
        &key,
        slug,
        account_id,
        &args,
        installed_id,
        None,
        &admission,
    )
    .await
}

// ---------------------------------------------------------------------------
// Persistent Write-Ahead Outbox
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutboxEntry {
    pub(crate) status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) in_reply_to: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum OutboxReservation {
    Reserved,
    DuplicateSent(OutboxEntry),
}

#[derive(Clone)]
pub(crate) struct ActionOutbox {
    root: PathBuf,
}

pub(crate) struct EmailOutboxKey<'a> {
    pub(crate) user: i64,
    pub(crate) provider: &'a str,
    pub(crate) profile: &'a Value,
    pub(crate) source_id: &'a Value,
    pub(crate) message_id: &'a Value,
    pub(crate) work_id: &'a str,
    pub(crate) to: &'a Value,
    pub(crate) subject: &'a Value,
    pub(crate) text: &'a Value,
    pub(crate) reply: bool,
}

impl ActionOutbox {
    pub(crate) fn default_store() -> Self {
        Self::new(crate::config::paths::executor_home().join("connections/action-outbox"))
    }

    pub(crate) fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub(crate) fn key_for_email(input: &EmailOutboxKey<'_>) -> String {
        format!(
            "{:x}",
            Sha256::digest(
                json!([
                    input.user,
                    input.provider,
                    input.profile,
                    input.source_id,
                    input.message_id,
                    input.work_id,
                    input.to,
                    input.subject,
                    input.text,
                    input.reply
                ])
                .to_string()
                .as_bytes()
            )
        )
    }

    fn entry_path(&self, key: &str) -> Result<PathBuf, AppIpcError> {
        if key.len() != 64 || !key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(AppIpcError::new(
                "invalid_outbox_key",
                "Invalid action outbox key",
            ));
        }
        Ok(self.root.join(format!("{key}.json")))
    }

    fn ensure_regular_root(&self) -> Result<(), AppIpcError> {
        match fs::symlink_metadata(&self.root) {
            Ok(meta) if meta.file_type().is_dir() => Ok(()),
            Ok(_) => Err(AppIpcError::new(
                "email_send_unknown",
                "Action outbox root is not a regular directory",
            )),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(AppIpcError::new(
                "email_send_unknown",
                "Cannot inspect action outbox directory",
            )),
        }
    }

    pub(crate) fn check_duplicate(&self, key: &str) -> Result<Option<OutboxEntry>, AppIpcError> {
        self.ensure_regular_root()?;
        let path = self.entry_path(key)?;
        #[cfg(not(unix))]
        {
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.file_type().is_file() => {}
                Ok(_) => {
                    return Err(AppIpcError::new(
                        "email_send_unknown",
                        "Action outbox record is invalid",
                    ))
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(_) => {
                    return Err(AppIpcError::new(
                        "email_send_unknown",
                        "Cannot read action outbox state",
                    ))
                }
            }
        }
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let file = match options.open(&path) {
            Ok(file) => file,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => {
                return Err(AppIpcError::new(
                    "email_send_unknown",
                    "Cannot read action outbox state",
                ))
            }
        };
        let meta = file.metadata().map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot stat action outbox record")
        })?;
        if !meta.file_type().is_file() || meta.len() > MAX_OUTBOX_FILE_BYTES {
            return Err(AppIpcError::new(
                "email_send_unknown",
                "Action outbox record is invalid",
            ));
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(MAX_OUTBOX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| {
                AppIpcError::new("email_send_unknown", "Cannot read action outbox record")
            })?;
        if bytes.len() as u64 > MAX_OUTBOX_FILE_BYTES {
            return Err(AppIpcError::new(
                "email_send_unknown",
                "Action outbox record is invalid",
            ));
        }
        let entry: OutboxEntry = serde_json::from_slice(&bytes)
            .map_err(|_| AppIpcError::new("email_send_unknown", "Corrupt action outbox record"))?;
        Ok(Some(entry))
    }

    pub(crate) fn reserve_sending(&self, key: &str) -> Result<OutboxReservation, AppIpcError> {
        if let Some(existing) = self.check_duplicate(key)? {
            return Self::handle_existing(existing);
        }
        self.ensure_regular_root()?;
        fs::create_dir_all(&self.root).map_err(|_| {
            AppIpcError::new(
                "email_send_unknown",
                "Cannot prepare action outbox directory",
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700));
        }
        let path = self.entry_path(key)?;
        let now = chrono::Utc::now().timestamp_millis();
        let entry = OutboxEntry {
            status: "sending".to_owned(),
            message_id: None,
            in_reply_to: None,
            created_at: now,
            updated_at: now,
        };
        let mut temp = tempfile::NamedTempFile::new_in(&self.root).map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot stage action outbox record")
        })?;
        serde_json::to_writer(&mut temp, &entry).map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot encode action outbox record")
        })?;
        temp.flush().map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot flush action outbox record")
        })?;
        temp.as_file().sync_all().map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot sync action outbox record")
        })?;
        match temp.persist_noclobber(&path) {
            Ok(_) => {
                #[cfg(unix)]
                if let Ok(dir) = fs::File::open(&self.root) {
                    let _ = dir.sync_all();
                }
                Ok(OutboxReservation::Reserved)
            }
            Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
                let existing = self.check_duplicate(key)?.ok_or_else(|| {
                    AppIpcError::new("email_send_unknown", "Concurrent action outbox contention")
                })?;
                Self::handle_existing(existing)
            }
            Err(_) => Err(AppIpcError::new(
                "email_send_unknown",
                "Cannot persist action outbox reservation",
            )),
        }
    }

    fn handle_existing(existing: OutboxEntry) -> Result<OutboxReservation, AppIpcError> {
        if existing.status == "sent" {
            return Ok(OutboxReservation::DuplicateSent(existing));
        }
        Err(AppIpcError::new(
            "email_send_unknown",
            "Previous send attempt did not confirm delivery; refusing to retry automatically",
        ))
    }

    pub(crate) fn commit_sent(
        &self,
        key: &str,
        message_id: &str,
        in_reply_to: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let path = self.entry_path(key)?;
        let created_at = self
            .check_duplicate(key)?
            .map(|e| e.created_at)
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        let entry = OutboxEntry {
            status: "sent".to_owned(),
            message_id: Some(message_id.to_owned()),
            in_reply_to: in_reply_to.map(str::to_owned),
            created_at,
            updated_at: chrono::Utc::now().timestamp_millis(),
        };
        let mut temp = tempfile::NamedTempFile::new_in(&self.root).map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot stage sent outbox record")
        })?;
        serde_json::to_writer(&mut temp, &entry).map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot encode sent outbox record")
        })?;
        temp.flush().map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot flush sent outbox record")
        })?;
        temp.as_file().sync_all().map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot sync sent outbox record")
        })?;
        temp.persist(&path).map_err(|_| {
            AppIpcError::new("email_send_unknown", "Cannot commit sent outbox record")
        })?;
        #[cfg(unix)]
        if let Ok(dir) = fs::File::open(&self.root) {
            let _ = dir.sync_all();
        }
        Ok(())
    }

    pub(crate) fn rollback_sending(&self, key: &str) -> Result<(), AppIpcError> {
        let path = self.entry_path(key)?;
        let Some(existing) = self.check_duplicate(key)? else {
            return Ok(());
        };
        // Never remove a confirmed sent receipt.
        if existing.status != "sending" {
            return Ok(());
        }
        match fs::remove_file(&path) {
            Ok(()) => {
                #[cfg(unix)]
                if let Ok(dir) = fs::File::open(&self.root) {
                    let _ = dir.sync_all();
                }
                Ok(())
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(AppIpcError::new(
                "email_send_unknown",
                "Cannot roll back action outbox reservation",
            )),
        }
    }

    pub(crate) async fn reserve_sending_async(
        &self,
        key: String,
    ) -> Result<OutboxReservation, AppIpcError> {
        self.reserve_sending_async_with_hooks(key, || {}, || {})
            .await
    }

    async fn reserve_sending_async_with_hooks<B, A>(
        &self,
        key: String,
        before_send: B,
        after_send: A,
    ) -> Result<OutboxReservation, AppIpcError>
    where
        B: FnOnce() + Send + 'static,
        A: FnOnce() + Send + 'static,
    {
        let (result_tx, result_rx) =
            tokio::sync::oneshot::channel::<Result<OutboxReservation, AppIpcError>>();
        let (ack_tx, ack_rx) = std::sync::mpsc::channel::<()>();
        let outbox = self.clone();
        tokio::task::spawn_blocking(move || {
            if matches!(
                ack_rx.try_recv(),
                Err(std::sync::mpsc::TryRecvError::Disconnected)
            ) {
                return;
            }
            let reserved = outbox.reserve_sending(&key);
            before_send();
            let created = matches!(reserved, Ok(OutboxReservation::Reserved));
            if result_tx.send(reserved).is_err() {
                if created {
                    let _ = outbox.rollback_sending(&key);
                }
                return;
            }
            if created {
                after_send();
                if ack_rx.recv().is_err() {
                    let _ = outbox.rollback_sending(&key);
                }
            }
        });
        let result = result_rx.await.map_err(|_| {
            AppIpcError::new(
                "email_send_unknown",
                "Action outbox reservation task failed; refusing to retry automatically",
            )
        })?;
        if matches!(result, Ok(OutboxReservation::Reserved)) {
            let _ = ack_tx.send(());
        }
        result
    }

    pub(crate) async fn commit_sent_async(
        &self,
        key: String,
        message_id: String,
        in_reply_to: Option<String>,
    ) -> Result<(), AppIpcError> {
        let outbox = self.clone();
        tokio::task::spawn_blocking(move || {
            outbox.commit_sent(&key, &message_id, in_reply_to.as_deref())
        })
        .await
        .map_err(|_| {
            AppIpcError::new(
                "email_send_unknown",
                "Action outbox commit task failed; refusing to retry automatically",
            )
        })?
    }

    pub(crate) async fn rollback_sending_async(&self, key: String) -> Result<(), AppIpcError> {
        let outbox = self.clone();
        tokio::task::spawn_blocking(move || outbox.rollback_sending(&key))
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "email_send_unknown",
                    "Action outbox rollback task failed; refusing to retry automatically",
                )
            })?
    }
}

/// Errors proven to occur strictly before external delivery are safe to roll back.
/// Timeouts, cancellations, transport disconnects, and post-launch CLI failures retain `sending`.
pub(crate) fn is_pre_delivery_rejection(error: &AppIpcError) -> bool {
    matches!(
        error.code.as_str(),
        "connector_auth_required"
            | "connection_action_denied"
            | "connection_dependency_denied"
            | "connection_tool_denied"
            | "connection_tool_unavailable"
            | "dependency_unavailable"
            | "local_auth_tool_missing"
            | "python_runtime_unavailable"
            | "stand_in_reply_authorization_revoked"
            | "invalid_connection"
            | "bad_request"
            | "forbidden"
            | "connection_host_unavailable"
            | "connection_cli_unavailable"
            | "connector_account_selection_required"
            | "email_confirmation_required"
            | "email_sender_changed"
            | "email_message_missing"
            | "email_reply_recipient_changed"
            | "email_account_missing"
            | "email_invalid_configuration"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_claims_once_passes_liveness_and_revokes_immediately_on_drop() {
        let guard = mint(7, "@pkg/mail/inbox", "send_email", Arc::new(|| Ok(())));
        let token = guard.token().to_owned();

        // Wrong provider or empty token are rejected without consuming the lease.
        assert_eq!(
            claim_lease(&token, "@other/mail/inbox").err().unwrap().code,
            "connection_action_denied"
        );
        assert_eq!(
            claim_lease("", "@pkg/mail/inbox").err().unwrap().code,
            "connection_action_denied"
        );

        // First claim succeeds and passes pre-launch liveness admission.
        let (user, action, admit) = claim_lease(&token, "@pkg/mail/inbox").unwrap();
        assert_eq!(user, 7);
        assert_eq!(action, "send_email");
        assert!(verify_claimed_lease_alive(&token, "@pkg/mail/inbox").is_ok());
        assert!(admit().is_ok());

        // Second claim with the same token returns a non-pre-delivery replay error
        // even while the outer guard is alive.
        let replay_err = claim_lease(&token, "@pkg/mail/inbox").err().unwrap();
        assert_eq!(replay_err.code, "connection_action_token_replayed");
        assert!(!is_pre_delivery_rejection(&replay_err));

        // Dropping the outer guard before launch fails pre-launch liveness admission.
        drop(guard);
        assert_eq!(
            verify_claimed_lease_alive(&token, "@pkg/mail/inbox")
                .err()
                .unwrap()
                .code,
            "connection_action_denied"
        );
    }

    #[tokio::test]
    async fn handle_cli_action_consumes_token_atomically_on_first_call() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let guard = mint(7, "@pkg/mail/inbox", "send_email", Arc::new(|| Ok(())));
        let token = guard.token().to_owned();
        let lookup_calls = Arc::new(AtomicUsize::new(0));

        let payload = json!({
            "actionToken": token,
            "providerId": "@pkg/mail/inbox",
            "dependencyAlias": "mail",
            "source": {"marketplaceId": "wework", "pluginId": "mail@wework"},
            "tool": "send",
            "arguments": {}
        });

        // First invocation claims the token and reaches lookup_action_tool.
        let calls_first = Arc::clone(&lookup_calls);
        let first_err = handle_cli_action(payload.clone(), None, move |_, _, _, _| {
            calls_first.fetch_add(1, Ordering::SeqCst);
            Err(AppIpcError::new(
                "connection_action_denied",
                "stop after claim",
            ))
        })
        .await
        .unwrap_err();
        assert_eq!(first_err.code, "connection_action_denied");
        assert_eq!(lookup_calls.load(Ordering::SeqCst), 1);

        // Second invocation with the same live token fails closed before lookup_action_tool
        // with a non-pre-delivery replay error so outer outbox reservations are retained.
        let calls_second = Arc::clone(&lookup_calls);
        let second_err = handle_cli_action(payload, None, move |_, _, _, _| {
            calls_second.fetch_add(1, Ordering::SeqCst);
            Ok(json!({}))
        })
        .await
        .unwrap_err();
        assert_eq!(second_err.code, "connection_action_token_replayed");
        assert!(!is_pre_delivery_rejection(&second_err));
        assert_eq!(lookup_calls.load(Ordering::SeqCst), 1);

        // Pre-launch liveness admission stays valid while guard is alive and fails once dropped.
        assert!(verify_claimed_lease_alive(guard.token(), "@pkg/mail/inbox").is_ok());
        let token_after_drop = guard.token().to_owned();
        drop(guard);
        assert_eq!(
            verify_claimed_lease_alive(&token_after_drop, "@pkg/mail/inbox")
                .unwrap_err()
                .code,
            "connection_action_denied"
        );
    }

    #[test]
    fn action_arguments_enforce_allow_dash_values_and_private_input_files() {
        let decl = json!({
            "outputArgs": ["--json"],
            "operations": {
                "send": {
                    "command": ["mail", "send"],
                    "parameters": {
                        "to": "--to",
                        "subject": "--subject"
                    },
                    "allowDashValues": ["subject"],
                    "inputFiles": {
                        "bodyFile": { "flag": "--body-file" }
                    }
                }
            }
        });
        let payload = json!({
            "tool": "send",
            "arguments": {
                "to": "alice@example.com",
                "subject": "--urgent follow-up"
            },
            "inputFiles": {
                "bodyFile": "Hello from body file\nLine 2"
            }
        });
        let (args, files) = build_action_arguments(&decl, &payload).unwrap();
        assert_eq!(files.len(), 1);
        let file_path = files[0].path().to_path_buf();
        assert_eq!(
            fs::read_to_string(&file_path).unwrap(),
            "Hello from body file\nLine 2"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert!(args.contains(&"--subject=--urgent follow-up".to_owned()));
        assert!(args.contains(&"--to".to_owned()));
        assert!(args.contains(&"alice@example.com".to_owned()));
        assert!(args.contains(&"--body-file".to_owned()));
        assert!(args.contains(&file_path.to_string_lossy().into_owned()));
        assert_eq!(args.last().unwrap(), "--json");
        drop(files);
        assert!(!file_path.exists());

        // Leading dash in non-allowlisted parameter is rejected
        let mut bad_dash = payload.clone();
        bad_dash["arguments"]["to"] = json!("--evil@example.com");
        assert_eq!(
            build_action_arguments(&decl, &bad_dash).unwrap_err().code,
            "connection_action_denied"
        );

        // Newline injection in allowDashValues is still rejected
        let mut bad_newline = payload.clone();
        bad_newline["arguments"]["subject"] = json!("-ok\ninjected");
        assert_eq!(
            build_action_arguments(&decl, &bad_newline)
                .unwrap_err()
                .code,
            "connection_action_denied"
        );

        // Oversized inputFile (> 256 KiB) is rejected
        let mut oversized = payload.clone();
        oversized["inputFiles"]["bodyFile"] = json!("x".repeat(MAX_INPUT_FILE_BYTES + 1));
        assert_eq!(
            build_action_arguments(&decl, &oversized).unwrap_err().code,
            "connection_action_denied"
        );

        // Undeclared inputFile is rejected
        let mut undeclared = payload;
        undeclared["inputFiles"]["otherFile"] = json!("nope");
        assert_eq!(
            build_action_arguments(&decl, &undeclared).unwrap_err().code,
            "connection_action_denied"
        );
    }

    #[test]
    fn persistent_outbox_handles_duplicate_sent_unknown_sending_and_pre_delivery_rollback() {
        let temp = tempfile::tempdir().unwrap();
        let outbox = ActionOutbox::new(temp.path().join("action-outbox"));
        let key = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("acct-1"),
            source_id: &json!("INBOX"),
            message_id: &json!("msg-1"),
            work_id: "work-1",
            to: &json!("bob@example.com"),
            subject: &json!("Re: hi"),
            text: &json!("body"),
            reply: true,
        });

        // Reserve -> pre-delivery rollback -> re-reserve succeeds
        assert_eq!(
            outbox.reserve_sending(&key).unwrap(),
            OutboxReservation::Reserved
        );
        assert_eq!(
            outbox.reserve_sending(&key).unwrap_err().code,
            "email_send_unknown"
        );
        outbox.rollback_sending(&key).unwrap();
        assert!(outbox.check_duplicate(&key).unwrap().is_none());

        // Reserve -> commit_sent -> duplicate returns DuplicateSent and rollback cannot delete sent
        assert_eq!(
            outbox.reserve_sending(&key).unwrap(),
            OutboxReservation::Reserved
        );
        outbox
            .commit_sent(&key, "<sent-1@example.com>", Some("<orig-1@example.com>"))
            .unwrap();
        outbox.rollback_sending(&key).unwrap();
        match outbox.reserve_sending(&key).unwrap() {
            OutboxReservation::DuplicateSent(entry) => {
                assert_eq!(entry.status, "sent");
                assert_eq!(entry.message_id.as_deref(), Some("<sent-1@example.com>"));
                assert_eq!(entry.in_reply_to.as_deref(), Some("<orig-1@example.com>"));
            }
            OutboxReservation::Reserved => panic!("expected duplicate sent"),
        }
    }

    #[test]
    fn pre_delivery_classification_allows_tool_prep_recovery_and_retains_ambiguous_cli_failures() {
        assert!(is_pre_delivery_rejection(&AppIpcError::new(
            "local_auth_tool_missing",
            "tool missing"
        )));
        assert!(is_pre_delivery_rejection(&AppIpcError::new(
            "python_runtime_unavailable",
            "python missing"
        )));
        assert!(!is_pre_delivery_rejection(&AppIpcError::new(
            "connection_cli_request_failed",
            "execution failed or cancelled"
        )));
        assert!(!is_pre_delivery_rejection(&AppIpcError::new(
            "connection_cli_timeout",
            "timed out"
        )));
        assert!(!is_pre_delivery_rejection(&AppIpcError::new(
            "connection_action_token_replayed",
            "Action token has already been used"
        )));
    }

    #[test]
    fn key_for_email_preserves_raw_fields_and_opaque_message_ids() {
        let temp = tempfile::tempdir().unwrap();
        let outbox = ActionOutbox::new(temp.path().join("action-outbox"));

        let message_a = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("alice@example.com"),
            source_id: &json!("INBOX"),
            message_id: &json!("message-1"),
            work_id: "work-1",
            to: &json!("bob@example.com"),
            subject: &json!("Re: hi"),
            text: &json!("body"),
            reply: true,
        });
        let message_b = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("alice@example.com"),
            source_id: &json!("INBOX"),
            message_id: &json!(" message-1 "),
            work_id: "work-1",
            to: &json!("bob@example.com"),
            subject: &json!("Re: hi"),
            text: &json!("body"),
            reply: true,
        });
        assert_ne!(
            message_a, message_b,
            "opaque provider message IDs with distinct whitespace must not collide"
        );

        let padded_input = EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!(" alice@example.com "),
            source_id: &json!("INBOX"),
            message_id: &json!("message-2"),
            work_id: "work-1",
            to: &json!(" bob@example.com "),
            subject: &json!("Re: hi"),
            text: &json!("body"),
            reply: true,
        };
        let legacy_raw_key = format!(
            "{:x}",
            Sha256::digest(
                json!([
                    7,
                    "@example/mail/inbox",
                    " alice@example.com ",
                    "INBOX",
                    "message-2",
                    "work-1",
                    " bob@example.com ",
                    "Re: hi",
                    "body",
                    true
                ])
                .to_string()
                .as_bytes()
            )
        );
        let computed_key = ActionOutbox::key_for_email(&padded_input);
        assert_eq!(computed_key, legacy_raw_key);

        assert_eq!(
            outbox.reserve_sending(&legacy_raw_key).unwrap(),
            OutboxReservation::Reserved
        );
        outbox
            .commit_sent(&legacy_raw_key, "<sent-raw@example.com>", None)
            .unwrap();
        match outbox.reserve_sending(&computed_key).unwrap() {
            OutboxReservation::DuplicateSent(entry) => {
                assert_eq!(entry.message_id.as_deref(), Some("<sent-raw@example.com>"));
            }
            OutboxReservation::Reserved => panic!("pre-upgrade raw key receipt must match"),
        }
    }

    #[tokio::test]
    async fn async_outbox_methods_offload_reserve_rollback_commit_and_duplicate() {
        let temp = tempfile::tempdir().unwrap();
        let outbox = ActionOutbox::new(temp.path().join("action-outbox"));
        let key = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("acct-1"),
            source_id: &json!("INBOX"),
            message_id: &json!("msg-async"),
            work_id: "work-async",
            to: &json!("bob@example.com"),
            subject: &json!("Re: async"),
            text: &json!("body"),
            reply: true,
        });

        assert_eq!(
            outbox.reserve_sending_async(key.clone()).await.unwrap(),
            OutboxReservation::Reserved
        );
        assert_eq!(
            outbox
                .reserve_sending_async(key.clone())
                .await
                .unwrap_err()
                .code,
            "email_send_unknown"
        );
        outbox.rollback_sending_async(key.clone()).await.unwrap();
        assert_eq!(
            outbox.reserve_sending_async(key.clone()).await.unwrap(),
            OutboxReservation::Reserved
        );
        outbox
            .commit_sent_async(
                key.clone(),
                "<sent-async@example.com>".to_owned(),
                Some("<orig-async@example.com>".to_owned()),
            )
            .await
            .unwrap();
        outbox.rollback_sending_async(key.clone()).await.unwrap();
        match outbox.reserve_sending_async(key).await.unwrap() {
            OutboxReservation::DuplicateSent(entry) => {
                assert_eq!(entry.status, "sent");
                assert_eq!(
                    entry.message_id.as_deref(),
                    Some("<sent-async@example.com>")
                );
                assert_eq!(
                    entry.in_reply_to.as_deref(),
                    Some("<orig-async@example.com>")
                );
            }
            OutboxReservation::Reserved => panic!("expected duplicate sent"),
        }
    }

    fn poll_once<F: std::future::Future>(fut: std::pin::Pin<&mut F>) -> std::task::Poll<F::Output> {
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        fut.poll(&mut cx)
    }

    #[tokio::test]
    async fn reserve_sending_async_rolls_back_on_cancel_without_touching_existing_entries() {
        let temp = tempfile::tempdir().unwrap();
        let outbox = ActionOutbox::new(temp.path().join("action-outbox"));

        // Case 1: cancelled while blocking reservation is in flight before result_tx.send.
        let key_before_cas = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("acct-1"),
            source_id: &json!("INBOX"),
            message_id: &json!("msg-cancel-before-cas"),
            work_id: "work-cancel",
            to: &json!("bob@example.com"),
            subject: &json!("Re: cancel"),
            text: &json!("body"),
            reply: true,
        });
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        {
            let mut fut = std::pin::pin!(outbox.reserve_sending_async_with_hooks(
                key_before_cas.clone(),
                move || {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                },
                || {},
            ));
            assert!(poll_once(fut.as_mut()).is_pending());
            entered_rx.recv().unwrap();
        }
        let _ = release_tx.send(());
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match outbox.reserve_sending_async(key_before_cas.clone()).await {
                Ok(OutboxReservation::Reserved) => break,
                Err(_) if Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                other => panic!("expected rolled-back reservation to become available: {other:?}"),
            }
        }
        outbox.rollback_sending_async(key_before_cas).await.unwrap();

        // Case 2: cancelled after result_tx.send(Ok(Reserved)) but before the future is polled again.
        let key_after_cas = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("acct-1"),
            source_id: &json!("INBOX"),
            message_id: &json!("msg-cancel-after-cas"),
            work_id: "work-cancel",
            to: &json!("bob@example.com"),
            subject: &json!("Re: cancel"),
            text: &json!("body"),
            reply: true,
        });
        let (allow_send_tx, allow_send_rx) = std::sync::mpsc::channel();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        {
            let mut fut = std::pin::pin!(outbox.reserve_sending_async_with_hooks(
                key_after_cas.clone(),
                move || {
                    let _ = allow_send_rx.recv();
                },
                move || {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                },
            ));
            // First poll schedules `spawn_blocking` and parks on `result_rx` while `before_send`
            // guarantees `result_tx.send` cannot complete during the initial poll.
            assert!(poll_once(fut.as_mut()).is_pending());
            allow_send_tx.send(()).unwrap();
            // Wait until `reserve_sending` persisted `sending` and sent `Ok(Reserved)`.
            // Leaving this block drops `fut` (and `ack_tx`) without polling again.
            entered_rx.recv().unwrap();
        }
        let _ = release_tx.send(());
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match outbox.reserve_sending_async(key_after_cas.clone()).await {
                Ok(OutboxReservation::Reserved) => break,
                Err(_) if Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                other => {
                    panic!("expected inline rollback to clear reservation: {other:?}")
                }
            }
        }
        outbox.rollback_sending_async(key_after_cas).await.unwrap();

        // Case 3: cancelling a competing attempt must never roll back a pre-existing sending entry.
        let key_existing = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("acct-1"),
            source_id: &json!("INBOX"),
            message_id: &json!("msg-cancel-existing"),
            work_id: "work-cancel",
            to: &json!("bob@example.com"),
            subject: &json!("Re: cancel"),
            text: &json!("body"),
            reply: true,
        });
        assert_eq!(
            outbox
                .reserve_sending_async(key_existing.clone())
                .await
                .unwrap(),
            OutboxReservation::Reserved
        );
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        {
            let mut fut = std::pin::pin!(outbox.reserve_sending_async_with_hooks(
                key_existing.clone(),
                move || {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                },
                || {},
            ));
            assert!(poll_once(fut.as_mut()).is_pending());
            entered_rx.recv().unwrap();
        }
        let _ = release_tx.send(());
        assert_eq!(
            outbox
                .reserve_sending_async(key_existing)
                .await
                .unwrap_err()
                .code,
            "email_send_unknown"
        );
    }

    #[test]
    fn reserve_sending_async_rolls_back_before_runtime_shutdown_completes() {
        let temp = tempfile::tempdir().unwrap();
        let outbox = ActionOutbox::new(temp.path().join("action-outbox"));
        let key = ActionOutbox::key_for_email(&EmailOutboxKey {
            user: 7,
            provider: "@example/mail/inbox",
            profile: &json!("acct-1"),
            source_id: &json!("INBOX"),
            message_id: &json!("msg-cancel-shutdown"),
            work_id: "work-shutdown",
            to: &json!("bob@example.com"),
            subject: &json!("Re: shutdown"),
            text: &json!("body"),
            reply: true,
        });

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let (allow_send_tx, allow_send_rx) = std::sync::mpsc::channel();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        runtime.block_on(async {
            let mut fut = std::pin::pin!(outbox.reserve_sending_async_with_hooks(
                key.clone(),
                move || {
                    let _ = allow_send_rx.recv();
                },
                move || {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                },
            ));
            // First poll schedules `spawn_blocking` and parks on `result_rx`; `before_send`
            // guarantees `result_tx.send` cannot complete during this initial poll.
            assert!(poll_once(fut.as_mut()).is_pending());
            allow_send_tx.send(()).unwrap();
            // Wait until `reserve_sending` persisted `sending` and sent `Ok(Reserved)`.
            // Leaving this block drops `fut` (and `ack_tx`) without polling again.
            entered_rx.recv().unwrap();
        });
        let _ = release_tx.send(());
        drop(runtime);

        // Runtime shutdown waited for the in-flight blocking worker to roll back inline
        // without queueing a separate rollback task, so retry immediately succeeds.
        assert_eq!(
            outbox.reserve_sending(&key).unwrap(),
            OutboxReservation::Reserved
        );
    }
}
