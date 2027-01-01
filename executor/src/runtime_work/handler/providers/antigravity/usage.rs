// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    env, fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::Duration,
};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use tokio::{io::AsyncReadExt, process::Command, sync::watch};
use wegent_subprocess::{spawn_program_parts, GroupedChild};

use crate::runtime_work::handler::{
    acp_providers::{antigravity_profile_root, provider_db_path, AcpProvider, ANTIGRAVITY_ID},
    providers::antigravity::ISOLATED_ENV,
    AppIpcError, RuntimeWorkRpcHandler,
};

const USAGE_TIMEOUT: Duration = Duration::from_secs(20);
const STDOUT_LIMIT: u64 = 256 * 1024;
const STDERR_LIMIT: u64 = 64 * 1024;
const STATE_FILE_LIMIT: u64 = 1024 * 1024;
const CONFIG_FILE_LIMIT: u64 = 256 * 1024;
const CACHE_FILE_LIMIT: u64 = 64 * 1024;

const AUTH_STATE_FILES: &[&str] = &[
    "antigravity-oauth-token",
    "antigravity-oauth-token-unified",
    "antigravity-oauth-token-unified-session",
    "jetski-standalone-oauth-token",
    "jetski-standalone-oauth-token-unified",
    "jetski-standalone-oauth-token-unified-session",
    "authstore.enc",
    "authstore.key",
    "acp-auth-state.json",
    "jetski_state.pbtxt",
    "installation_id",
];

const BASE_ENVIRONMENT: &[&str] = &[
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SystemRoot",
    "COMSPEC",
    "PATHEXT",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

type SharedUsageResult = Result<Value, (String, String)>;
struct InFlightUsage {
    receiver: watch::Receiver<Option<SharedUsageResult>>,
    refresh_auth: bool,
}

static IN_FLIGHT_USAGE: LazyLock<Mutex<HashMap<String, InFlightUsage>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct InFlightGuard {
    key: Option<String>,
    sender: watch::Sender<Option<SharedUsageResult>>,
    completed: bool,
}

impl InFlightGuard {
    fn detach(&mut self) -> Option<InFlightUsage> {
        let key = self.key.take()?;
        IN_FLIGHT_USAGE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&key)
    }

    fn finish(mut self, result: SharedUsageResult) {
        self.completed = true;
        self.detach();
        let _ = self.sender.send(Some(result));
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if !self.completed {
            self.detach();
            let _ = self.sender.send(Some(Err((
                "antigravity_usage_unavailable".into(),
                "Antigravity quota read was cancelled".into(),
            ))));
        }
    }
}

fn from_shared_result(result: SharedUsageResult) -> Result<Value, AppIpcError> {
    result.map_err(|(code, message)| AppIpcError::new(code, message))
}

fn to_shared_result(result: &Result<Value, AppIpcError>) -> SharedUsageResult {
    match result {
        Ok(value) => Ok(value.clone()),
        Err(error) => Err((error.code.clone(), error.message.clone())),
    }
}

pub(in crate::runtime_work::handler) fn supports_account_quota(profile: Option<&str>) -> bool {
    let Some(name) = valid_profile_name(profile.unwrap_or("default")) else {
        return false;
    };
    let root = antigravity_profile_root();
    if is_symlink(&root) {
        return false;
    }
    let profile_dir = root.join(name);
    if is_symlink(&profile_dir) {
        return false;
    }
    let config_dir = profile_dir.join("config");
    if is_symlink(&config_dir) {
        return false;
    }
    let config_path = config_dir.join("config.json");
    let Ok(metadata) = fs::symlink_metadata(&config_path) else {
        return true;
    };
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() > CONFIG_FILE_LIMIT
    {
        return false;
    }
    let Ok(contents) = fs::read_to_string(&config_path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&contents) else {
        return false;
    };
    parsed["gateway"]["enabled"] != true
}

struct PreparedAntigravityProvider {
    provider: AcpProvider,
    revision: String,
    generation: String,
    scope: String,
    flight_key: String,
}

struct QuotaAvailability {
    available: bool,
    scope: Option<String>,
}

fn provider_scope(revision: &str, generation: &str) -> String {
    format!("{revision}:{generation}")
}

fn query_provider_status_without_snapshot(
    db: &Connection,
) -> Result<Option<(String, String, bool)>, rusqlite::Error> {
    // Check `provider_models` via its `(provider_id, ordinal)` primary key index instead of
    // reading or parsing `providers.snapshot`: `discover()` always populates >= 1 model when
    // `error.is_none()`, and error / `authentication_required` snapshots always clear models.
    db.query_row(
        "SELECT p.config, p.generation,
                EXISTS(SELECT 1 FROM provider_models m WHERE m.provider_id = p.id)
         FROM providers p
         WHERE p.id = ?1",
        [ANTIGRAVITY_ID],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, bool>(2)?,
            ))
        },
    )
    .optional()
}

fn read_antigravity_quota_availability_sync() -> Result<QuotaAvailability, AppIpcError> {
    let db_path = provider_db_path();
    if !db_path
        .try_exists()
        .map_err(|_| usage_unavailable("Antigravity provider store cannot be checked"))?
    {
        return Ok(QuotaAvailability {
            available: false,
            scope: None,
        });
    }
    let db = match Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(_) => {
            return Ok(QuotaAvailability {
                available: false,
                scope: None,
            })
        }
    };
    let _ = db.busy_timeout(Duration::from_secs(2));
    let row = match query_provider_status_without_snapshot(&db) {
        Ok(Some(row)) => row,
        Ok(None) | Err(_) => {
            return Ok(QuotaAvailability {
                available: false,
                scope: None,
            })
        }
    };
    let (config, generation, has_models) = row;
    if !has_models {
        return Ok(QuotaAvailability {
            available: false,
            scope: None,
        });
    }
    let Ok(provider) = serde_json::from_str::<AcpProvider>(&config) else {
        return Ok(QuotaAvailability {
            available: false,
            scope: None,
        });
    };
    if !supports_account_quota(provider.profile_directory.as_deref()) {
        return Ok(QuotaAvailability {
            available: false,
            scope: None,
        });
    }
    let revision = provider.revision();
    Ok(QuotaAvailability {
        available: true,
        scope: Some(provider_scope(&revision, &generation)),
    })
}

fn read_provider_error_from_empty_snapshot(db: &Connection) -> Option<String> {
    let snapshot: String = db
        .query_row(
            "SELECT snapshot FROM providers WHERE id = ?1",
            [ANTIGRAVITY_ID],
            |row| row.get(0),
        )
        .optional()
        .ok()??;
    serde_json::from_str::<Value>(&snapshot)
        .ok()
        .and_then(|parsed| parsed["error"].as_str().map(str::to_owned))
}

fn current_provider_matches_scope_sync(expected_revision: &str, expected_generation: &str) -> bool {
    let db_path = provider_db_path();
    let Ok(db) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return false;
    };
    let _ = db.busy_timeout(Duration::from_secs(2));
    let Ok(Some((config, generation, has_models))) = query_provider_status_without_snapshot(&db)
    else {
        return false;
    };
    if !has_models || generation != expected_generation {
        return false;
    }
    serde_json::from_str::<AcpProvider>(&config)
        .ok()
        .is_some_and(|provider| provider.revision() == expected_revision)
}

fn resolve_antigravity_for_usage_sync() -> Result<PreparedAntigravityProvider, AppIpcError> {
    let db_path = provider_db_path();
    if !db_path
        .try_exists()
        .map_err(|_| usage_unavailable("Antigravity provider store cannot be checked"))?
    {
        return Err(AppIpcError::new(
            "provider_unavailable",
            "ACP provider is not configured",
        ));
    }
    let db =
        Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|_| {
            AppIpcError::new(
                "acp_provider_store_unavailable",
                "ACP provider storage is unavailable",
            )
        })?;
    let _ = db.busy_timeout(Duration::from_secs(2));
    let row = match query_provider_status_without_snapshot(&db) {
        Ok(Some(row)) => row,
        Ok(None) => {
            return Err(AppIpcError::new(
                "provider_unavailable",
                "ACP provider is not configured",
            ))
        }
        Err(rusqlite::Error::SqliteFailure(_, Some(ref msg)))
            if msg.contains("no such table: providers")
                || msg.contains("no such table: provider_models") =>
        {
            return Err(AppIpcError::new(
                "provider_unavailable",
                "ACP provider is not configured",
            ))
        }
        Err(_) => {
            return Err(AppIpcError::new(
                "acp_provider_store_unavailable",
                "ACP provider storage is unavailable",
            ))
        }
    };
    let (config, generation, has_models) = row;
    if !has_models {
        if read_provider_error_from_empty_snapshot(&db).as_deref()
            == Some("authentication_required")
        {
            return Err(AppIpcError::new(
                "authentication_required",
                "Antigravity sign-in is required",
            ));
        }
        return Err(AppIpcError::new(
            "provider_unavailable",
            "ACP provider is unavailable",
        ));
    }
    let provider: AcpProvider = serde_json::from_str(&config).map_err(|_| {
        AppIpcError::new(
            "acp_provider_store_unavailable",
            "ACP provider storage is unavailable",
        )
    })?;
    if !supports_account_quota(provider.profile_directory.as_deref()) {
        return Err(AppIpcError::new(
            "quota_unavailable",
            "Antigravity account quota is unavailable for gateway profiles",
        ));
    }
    let revision = provider.revision();
    let scope = provider_scope(&revision, &generation);
    let flight_key = format!("{}:{scope}", db_path.display());
    Ok(PreparedAntigravityProvider {
        provider,
        revision,
        generation,
        scope,
        flight_key,
    })
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn antigravity_usage_rpc(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        if payload["checkOnly"] == true {
            let availability =
                tokio::task::spawn_blocking(read_antigravity_quota_availability_sync)
                    .await
                    .map_err(|_| usage_unavailable("Antigravity quota check failed"))??;
            return Ok(json!({
                "available": availability.available,
                "scope": availability.scope,
            }));
        }
        self.read_antigravity_usage(payload["readOnly"] != true)
            .await
    }

    async fn read_antigravity_usage(&self, refresh_auth: bool) -> Result<Value, AppIpcError> {
        let prepared = tokio::task::spawn_blocking(resolve_antigravity_for_usage_sync)
            .await
            .map_err(|_| usage_unavailable("Antigravity quota lookup failed"))??;

        let flight = {
            let mut in_flight = IN_FLIGHT_USAGE
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(active) = in_flight.get_mut(&prepared.flight_key) {
                active.refresh_auth |= refresh_auth;
                Err(active.receiver.clone())
            } else {
                let (sender, receiver) = watch::channel(None);
                in_flight.insert(
                    prepared.flight_key.clone(),
                    InFlightUsage {
                        receiver,
                        refresh_auth,
                    },
                );
                Ok(InFlightGuard {
                    key: Some(prepared.flight_key.clone()),
                    sender,
                    completed: false,
                })
            }
        };

        let mut guard = match flight {
            Ok(guard) => guard,
            Err(mut receiver) => loop {
                if let Some(result) = receiver.borrow().clone() {
                    return from_shared_result(result);
                }
                if receiver.changed().await.is_err() {
                    return Err(usage_unavailable("Antigravity quota read was interrupted"));
                }
            },
        };

        let profile_directory = prepared.provider.profile_directory.clone();
        let (temp_home, temp_cwd, executable) = tokio::task::spawn_blocking(move || {
            let home = prepare_isolated_usage_home(profile_directory.as_deref())?;
            let cwd = tempfile::tempdir()
                .map_err(|_| usage_unavailable("Antigravity quota workspace is unavailable"))?;
            let executable = super::ANTIGRAVITY.resolve(&prepared.provider.executable);
            Ok::<_, AppIpcError>((home, cwd, executable))
        })
        .await
        .map_err(|_| usage_unavailable("Antigravity quota staging failed"))??;

        let mut result = run_usage_command(&executable, temp_home.path(), temp_cwd.path()).await;
        let handler = self.clone();
        let expected_revision = prepared.revision.clone();
        let expected_generation = prepared.generation.clone();
        // Close this batch before deciding whether an explicit refresh joined it.
        // Passive quota reads alone must never remove models from the catalog.
        let auth_expired = matches!(&result, Err(error) if error.code == "authentication_required")
            && guard.detach().is_some_and(|batch| batch.refresh_auth);
        let succeeded = result.is_ok();
        let still_current = tokio::task::spawn_blocking(move || {
            drop((temp_home, temp_cwd));
            if auth_expired {
                // Atomically mark sign-in required only if neither revision nor generation
                // changed, so a slow request from a previous account cannot overwrite a newer sign-in.
                handler.mark_antigravity_sign_in_required(&expected_revision, &expected_generation);
                return false;
            }
            if succeeded {
                return current_provider_matches_scope_sync(
                    &expected_revision,
                    &expected_generation,
                );
            }
            true
        })
        .await
        .unwrap_or(false);

        if let Ok(Value::Object(ref mut object)) = result {
            if !still_current {
                result = Err(AppIpcError::new(
                    "configuration_changed",
                    "Antigravity account changed during quota lookup",
                ));
            } else {
                object.insert("scope".into(), json!(prepared.scope));
            }
        }
        guard.finish(to_shared_result(&result));
        result
    }
}

fn valid_profile_name(name: &str) -> Option<&str> {
    (!name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0'))
    .then_some(name)
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

fn prepare_isolated_usage_home(profile: Option<&str>) -> Result<tempfile::TempDir, AppIpcError> {
    let name = valid_profile_name(profile.unwrap_or("default"))
        .ok_or_else(|| usage_unavailable("Antigravity profile is invalid"))?;
    let temp_home = tempfile::tempdir()
        .map_err(|_| usage_unavailable("Antigravity quota directory is unavailable"))?;
    let gemini_dir = temp_home.path().join(".gemini");
    let cli_dir = gemini_dir.join("antigravity-cli");
    let config_dir = gemini_dir.join("config");
    create_private_dir(&cli_dir)?;
    create_private_dir(&config_dir)?;
    create_private_dir(&temp_home.path().join(".config"))?;
    create_private_dir(&temp_home.path().join(".local/share"))?;
    create_private_dir(&temp_home.path().join(".cache"))?;

    let root = antigravity_profile_root();
    if is_symlink(&root) {
        return Err(usage_unavailable("Antigravity profile root is invalid"));
    }
    let Some(canonical_root) = existing_real_dir(&root)? else {
        return Ok(temp_home);
    };
    let profile_dir = root.join(name);
    let Some(canonical_profile) = verified_child_dir(&profile_dir, &canonical_root)? else {
        return Ok(temp_home);
    };

    if let Some(source_app_dir) =
        verified_child_dir(&profile_dir.join("antigravity-acp"), &canonical_profile)?
    {
        for file_name in AUTH_STATE_FILES {
            copy_verified_regular_file(
                &source_app_dir.join(file_name),
                &source_app_dir,
                &cli_dir.join(file_name),
                STATE_FILE_LIMIT,
            )?;
        }
        if let Some(cache_dir) = verified_child_dir(&source_app_dir.join("cache"), &source_app_dir)?
        {
            let target_cache = cli_dir.join("cache");
            create_private_dir(&target_cache)?;
            copy_verified_regular_file(
                &cache_dir.join("default_project_id.txt"),
                &cache_dir,
                &target_cache.join("default_project_id.txt"),
                CACHE_FILE_LIMIT,
            )?;
        }
    }

    if let Some(source_config_dir) =
        verified_child_dir(&profile_dir.join("config"), &canonical_profile)?
    {
        for file_name in ["config.json", ".migrated"] {
            copy_verified_regular_file(
                &source_config_dir.join(file_name),
                &source_config_dir,
                &config_dir.join(file_name),
                CONFIG_FILE_LIMIT,
            )?;
        }
    }

    Ok(temp_home)
}

fn existing_real_dir(path: &Path) -> Result<Option<PathBuf>, AppIpcError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(usage_unavailable("Antigravity profile cannot be read")),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(usage_unavailable("Antigravity profile path is invalid"));
    }
    fs::canonicalize(path)
        .map(Some)
        .map_err(|_| usage_unavailable("Antigravity profile path cannot be resolved"))
}

fn verified_child_dir(path: &Path, expected_root: &Path) -> Result<Option<PathBuf>, AppIpcError> {
    let Some(canonical) = existing_real_dir(path)? else {
        return Ok(None);
    };
    if !canonical.starts_with(expected_root) {
        return Err(usage_unavailable("Antigravity profile path escaped root"));
    }
    Ok(Some(canonical))
}

fn copy_verified_regular_file(
    source: &Path,
    expected_parent: &Path,
    destination: &Path,
    max_bytes: u64,
) -> Result<(), AppIpcError> {
    let metadata = match fs::symlink_metadata(source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(usage_unavailable(
                "Antigravity state file cannot be inspected",
            ))
        }
    };
    if metadata.file_type().is_symlink() {
        return Err(usage_unavailable(
            "Antigravity state file must not be a symlink",
        ));
    }
    if !metadata.is_file() {
        return Err(usage_unavailable(
            "Antigravity state file must be a regular file",
        ));
    }
    if metadata.len() > max_bytes {
        return Err(usage_unavailable(
            "Antigravity state file exceeds size limit",
        ));
    }
    let canonical = fs::canonicalize(source)
        .map_err(|_| usage_unavailable("Antigravity state file cannot be resolved"))?;
    if !canonical.starts_with(expected_parent) {
        return Err(usage_unavailable("Antigravity state file escaped profile"));
    }
    let Some(bytes) = read_verified_regular_file(source, max_bytes)? else {
        return Ok(());
    };
    write_private_file(destination, &bytes)
}

fn read_verified_regular_file(
    source: &Path,
    max_bytes: u64,
) -> Result<Option<Vec<u8>>, AppIpcError> {
    use std::io::Read;

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = match options.open(source) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        #[cfg(unix)]
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => {
            return Err(usage_unavailable(
                "Antigravity state file must not be a symlink",
            ))
        }
        Err(_) => return Err(usage_unavailable("Antigravity state file cannot be opened")),
    };
    let metadata = file
        .metadata()
        .map_err(|_| usage_unavailable("Antigravity state file metadata is unavailable"))?;
    if !metadata.is_file() {
        return Err(usage_unavailable(
            "Antigravity state file must be a regular file",
        ));
    }
    if metadata.len() > max_bytes {
        return Err(usage_unavailable(
            "Antigravity state file exceeds size limit",
        ));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| usage_unavailable("Antigravity state file cannot be read"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(usage_unavailable(
            "Antigravity state file exceeds size limit",
        ));
    }
    Ok(Some(bytes))
}

fn create_private_dir(path: &Path) -> Result<(), AppIpcError> {
    fs::create_dir_all(path)
        .map_err(|_| usage_unavailable("Antigravity quota staging directory failed"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), AppIpcError> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    let mut file = options
        .open(path)
        .map_err(|_| usage_unavailable("Antigravity quota staging write failed"))?;
    file.write_all(bytes)
        .map_err(|_| usage_unavailable("Antigravity quota staging write failed"))
}

async fn run_usage_command(
    executable: &str,
    temp_home: &Path,
    temp_cwd: &Path,
) -> Result<Value, AppIpcError> {
    let (program, prefix) = spawn_program_parts(executable);
    let mut command = Command::new(program);
    command
        .args(prefix)
        .args(["usage", "--json"])
        .current_dir(temp_cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .envs(
            BASE_ENVIRONMENT
                .iter()
                .filter_map(|key| env::var_os(key).map(|value| (*key, value))),
        )
        .env("HOME", temp_home)
        .env("USERPROFILE", temp_home)
        .env("GEMINI_HOME", temp_home.join(".gemini"))
        .env("XDG_CONFIG_HOME", temp_home.join(".config"))
        .env("XDG_DATA_HOME", temp_home.join(".local/share"))
        .env("XDG_CACHE_HOME", temp_home.join(".cache"))
        .env("APPDATA", temp_home.join(".config"))
        .env("LOCALAPPDATA", temp_home.join(".local/share"))
        .envs(ISOLATED_ENV.iter().copied());

    let mut child = GroupedChild::spawn(&mut command).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            AppIpcError::new(
                "executable_not_found",
                "Antigravity executable is not installed",
            )
        } else {
            usage_unavailable("Antigravity quota command could not start")
        }
    })?;

    let mut stdout_pipe = child
        .take_stdout()
        .ok_or_else(|| usage_unavailable("Antigravity quota output pipe is unavailable"))?;
    let mut stderr_pipe = child
        .take_stderr()
        .ok_or_else(|| usage_unavailable("Antigravity quota error pipe is unavailable"))?;

    let execution = async {
        let stdout_task = async {
            let mut buf = Vec::new();
            let _ = (&mut stdout_pipe)
                .take(STDOUT_LIMIT)
                .read_to_end(&mut buf)
                .await;
            let _ = tokio::io::copy(&mut stdout_pipe, &mut tokio::io::sink()).await;
            buf
        };
        let stderr_task = async {
            let mut buf = Vec::new();
            let _ = (&mut stderr_pipe)
                .take(STDERR_LIMIT)
                .read_to_end(&mut buf)
                .await;
            let _ = tokio::io::copy(&mut stderr_pipe, &mut tokio::io::sink()).await;
            buf
        };
        let (stdout, stderr) = tokio::join!(stdout_task, stderr_task);
        let status = child.wait_and_terminate_group().await?;
        Ok::<_, io::Error>((status, stdout, stderr))
    };

    let (status, stdout, stderr) = tokio::time::timeout(USAGE_TIMEOUT, execution)
        .await
        .map_err(|_| AppIpcError::new("connection_timed_out", "Antigravity quota read timed out"))?
        .map_err(|_| usage_unavailable("Antigravity quota command failed"))?;

    let stdout_text = String::from_utf8_lossy(&stdout);
    let stderr_text = String::from_utf8_lossy(&stderr);
    if !status.success() {
        return Err(classify_cli_failure(&stdout_text, &stderr_text));
    }

    parse_usage_output(&stdout_text).ok_or_else(|| classify_cli_failure(&stdout_text, &stderr_text))
}

fn classify_cli_failure(stdout: &str, stderr: &str) -> AppIpcError {
    let lower = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if lower.contains("please sign in")
        || lower.contains("not logged in")
        || lower.contains("authentication expired")
        || lower.contains("authentication required")
    {
        return AppIpcError::new("authentication_required", "Antigravity sign-in is required");
    }
    if lower.contains("no quota summary is available") {
        return AppIpcError::new("quota_unavailable", "Antigravity quota is unavailable");
    }
    usage_unavailable("Antigravity quota is unavailable")
}

fn parse_usage_output(raw: &str) -> Option<Value> {
    let parsed: Value = serde_json::from_str(raw.trim()).ok()?;
    if let Some(status) = parsed.get("status").and_then(Value::as_str) {
        if !status.eq_ignore_ascii_case("SUCCESS") {
            return None;
        }
    }
    let groups = parsed
        .pointer("/command/data/groups")
        .or_else(|| parsed.get("groups"))?
        .as_array()?;

    let mut normalized_groups = Vec::with_capacity(groups.len());
    for group in groups {
        let name = group.get("name").and_then(Value::as_str)?.trim();
        if name.is_empty() {
            continue;
        }
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        let mut normalized_buckets = Vec::with_capacity(buckets.len());
        for bucket in buckets {
            let Some(remaining) = bucket
                .get("remaining_fraction")
                .or_else(|| bucket.get("remainingFraction"))
                .and_then(Value::as_f64)
            else {
                continue;
            };
            if !remaining.is_finite() {
                continue;
            }
            let clamped = remaining.clamp(0.0, 1.0);
            let window = bucket
                .get("window")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let bucket_name = bucket
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let bucket_id = bucket
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty());
            let resets_at = bucket
                .get("reset_time")
                .or_else(|| bucket.get("resetTime"))
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_epoch_seconds)
                .or_else(|| bucket.get("resetsAt").and_then(Value::as_i64));
            normalized_buckets.push(json!({
                "id": bucket_id,
                "name": bucket_name,
                "window": window,
                "remainingFraction": clamped,
                "resetsAt": resets_at,
            }));
        }
        if !normalized_buckets.is_empty() {
            normalized_groups.push(json!({
                "name": name,
                "buckets": normalized_buckets,
            }));
        }
    }

    Some(json!({ "groups": normalized_groups }))
}

fn parse_rfc3339_epoch_seconds(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.timestamp())
}

fn usage_unavailable(message: &'static str) -> AppIpcError {
    AppIpcError::new("antigravity_usage_unavailable", message)
}

#[cfg(test)]
#[path = "usage_tests.rs"]
mod tests;
