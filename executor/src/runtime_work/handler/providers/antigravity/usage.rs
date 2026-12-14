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
    AppIpcError, RuntimeWorkRpcHandler,
};

const USAGE_TIMEOUT: Duration = Duration::from_secs(20);
const STDOUT_LIMIT: u64 = 256 * 1024;
const STDERR_LIMIT: u64 = 64 * 1024;
const STATE_FILE_LIMIT: u64 = 1024 * 1024;
const CONFIG_FILE_LIMIT: u64 = 256 * 1024;
const CACHE_FILE_LIMIT: u64 = 64 * 1024;

const AUTH_STATE_FILES: &[&str] = &[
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
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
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
type InFlightReceiver = watch::Receiver<Option<SharedUsageResult>>;

static IN_FLIGHT_USAGE: LazyLock<Mutex<HashMap<String, InFlightReceiver>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static EXPIRED_USAGE_GENERATIONS: LazyLock<Mutex<HashMap<PathBuf, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct InFlightGuard {
    key: String,
    sender: watch::Sender<Option<SharedUsageResult>>,
    completed: bool,
}

impl InFlightGuard {
    fn finish(mut self, result: SharedUsageResult) {
        self.completed = true;
        remove_in_flight(&self.key);
        let _ = self.sender.send(Some(result));
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if !self.completed {
            remove_in_flight(&self.key);
            let _ = self.sender.send(Some(Err((
                "antigravity_usage_unavailable".into(),
                "Antigravity quota read was cancelled".into(),
            ))));
        }
    }
}

fn remove_in_flight(key: &str) {
    if let Ok(mut map) = IN_FLIGHT_USAGE.lock() {
        map.remove(key);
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
    db_path: PathBuf,
    generation: String,
    flight_key: String,
}

fn is_generation_expired(db_path: &Path, generation: &str) -> bool {
    EXPIRED_USAGE_GENERATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(db_path)
        .is_some_and(|expired| expired == generation)
}

fn mark_generation_expired(db_path: PathBuf, generation: String) {
    EXPIRED_USAGE_GENERATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(db_path, generation);
}

fn clear_generation_expired(db_path: &Path) {
    EXPIRED_USAGE_GENERATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(db_path);
}

fn read_antigravity_quota_available_sync() -> Result<bool, AppIpcError> {
    let db_path = provider_db_path();
    if !db_path
        .try_exists()
        .map_err(|_| usage_unavailable("Antigravity provider store cannot be checked"))?
    {
        return Ok(false);
    }
    let db = match Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(_) => return Ok(false),
    };
    let _ = db.busy_timeout(Duration::from_secs(2));
    let row = match db
        .query_row(
            "SELECT json_extract(config, '$.profile_directory'), json_extract(snapshot, '$.error'), generation
             FROM providers WHERE id = ?1",
            [ANTIGRAVITY_ID],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
    {
        Ok(Some(row)) => row,
        Ok(None) | Err(_) => return Ok(false),
    };
    let (profile_directory, error, generation) = row;
    Ok(error.is_none()
        && !is_generation_expired(&db_path, &generation)
        && supports_account_quota(profile_directory.as_deref()))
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
    let row = match db
        .query_row(
            "SELECT config, json_extract(snapshot, '$.error'), generation FROM providers WHERE id = ?1",
            [ANTIGRAVITY_ID],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
    {
        Ok(Some(row)) => row,
        Ok(None) => {
            return Err(AppIpcError::new(
                "provider_unavailable",
                "ACP provider is not configured",
            ))
        }
        Err(rusqlite::Error::SqliteFailure(_, Some(ref msg)))
            if msg.contains("no such table: providers") =>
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
    let (config, error, generation) = row;
    if let Some(code) = error.as_deref() {
        if code == "authentication_required" {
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
    let flight_key = format!(
        "{}:{}:{}",
        db_path.display(),
        provider.revision(),
        generation
    );
    Ok(PreparedAntigravityProvider {
        provider,
        db_path,
        generation,
        flight_key,
    })
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn antigravity_usage_rpc(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        if payload["checkOnly"] == true {
            let available = tokio::task::spawn_blocking(read_antigravity_quota_available_sync)
                .await
                .map_err(|_| usage_unavailable("Antigravity quota check failed"))??;
            return Ok(json!({ "available": available }));
        }
        self.read_antigravity_usage().await
    }

    pub(in crate::runtime_work::handler) async fn read_antigravity_usage(
        &self,
    ) -> Result<Value, AppIpcError> {
        let prepared = tokio::task::spawn_blocking(resolve_antigravity_for_usage_sync)
            .await
            .map_err(|_| usage_unavailable("Antigravity quota lookup failed"))??;

        let flight = {
            let mut in_flight = IN_FLIGHT_USAGE
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(receiver) = in_flight.get(&prepared.flight_key) {
                if receiver.borrow().is_none() {
                    Err(receiver.clone())
                } else {
                    let (sender, receiver) = watch::channel(None);
                    in_flight.insert(prepared.flight_key.clone(), receiver);
                    Ok(InFlightGuard {
                        key: prepared.flight_key.clone(),
                        sender,
                        completed: false,
                    })
                }
            } else {
                let (sender, receiver) = watch::channel(None);
                in_flight.insert(prepared.flight_key.clone(), receiver);
                Ok(InFlightGuard {
                    key: prepared.flight_key.clone(),
                    sender,
                    completed: false,
                })
            }
        };

        let guard = match flight {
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
        let (temp_home, temp_cwd) = tokio::task::spawn_blocking(move || {
            let home = prepare_isolated_usage_home(profile_directory.as_deref())?;
            let cwd = tempfile::tempdir()
                .map_err(|_| usage_unavailable("Antigravity quota workspace is unavailable"))?;
            Ok::<_, AppIpcError>((home, cwd))
        })
        .await
        .map_err(|_| usage_unavailable("Antigravity quota staging failed"))??;

        let result = run_usage_command(&prepared.provider, temp_home.path(), temp_cwd.path()).await;
        match &result {
            Ok(_) => clear_generation_expired(&prepared.db_path),
            Err(error) if error.code == "authentication_required" => {
                mark_generation_expired(prepared.db_path.clone(), prepared.generation.clone());
            }
            Err(_) => {}
        }
        let _ = tokio::task::spawn_blocking(move || drop((temp_home, temp_cwd))).await;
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
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() > max_bytes {
        return Ok(());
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
    if !metadata.is_file() || metadata.len() > max_bytes {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(metadata.len().min(max_bytes) as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| usage_unavailable("Antigravity state file cannot be read"))?;
    if bytes.len() as u64 > max_bytes {
        return Ok(None);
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
    provider: &AcpProvider,
    temp_home: &Path,
    temp_cwd: &Path,
) -> Result<Value, AppIpcError> {
    let (program, prefix) = spawn_program_parts(&provider.executable);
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
        // Antigravity CLI 1.5 reads AGY_CLI_FORCE_FILE_TOKEN_STORAGE to stay on file token
        // storage inside the staged temporary HOME rather than touching the host OS keyring.
        .env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1")
        .env("PYTHONUNBUFFERED", "1")
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");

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
mod tests {
    use super::*;
    use crate::runtime_work::handler::acp_providers::{AcpProvider, Discovery};

    #[test]
    fn parses_grouped_antigravity_usage_json_and_rfc3339_reset_times() {
        let raw = r#"{
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.8584,
                                    "reset_time": "2026-12-19T21:59:31Z"
                                },
                                {
                                    "id": "gemini-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 1.2,
                                    "reset_time": "2026-12-14T07:30:21Z"
                                }
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 1
                                },
                                {
                                    "id": "3p-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": -0.1
                                }
                            ]
                        }
                    ]
                }
            }
        }"#;

        let parsed = parse_usage_output(raw).expect("valid usage JSON");
        let groups = parsed["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["name"], "Gemini Models");
        assert_eq!(groups[0]["buckets"][0]["window"], "weekly");
        assert_eq!(groups[0]["buckets"][0]["resetsAt"], 1_797_717_571);
        assert_eq!(groups[0]["buckets"][1]["remainingFraction"], 1.0);
        assert_eq!(groups[1]["name"], "Claude and GPT models");
        assert_eq!(groups[1]["buckets"][1]["remainingFraction"], 0.0);
        assert!(groups[1]["buckets"][0]["resetsAt"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn stages_isolated_profile_coalesces_concurrent_reads_and_drains_large_stderr() {
        use std::os::unix::fs::PermissionsExt;

        crate::test_env::run_with_executor_home(async {
            let cli_dir = tempfile::tempdir().unwrap();
            let invocations = cli_dir.path().join("invocations.log");
            let cli = cli_dir.path().join("fake-agy");
            fs::write(
                &cli,
                format!(
                    r#"#!/bin/sh
if [ "$1" != "usage" ] || [ "$2" != "--json" ]; then
  exit 2
fi
printf 'x\n' >> '{}'
sleep 0.15
token_file="$HOME/.gemini/antigravity-cli/authstore.enc"
if [ ! -f "$token_file" ]; then
  echo "Error: Please sign in to view account usage." >&2
  exit 1
fi
if [ -e "$HOME/.gemini/antigravity-cli/escaped.txt" ] || [ -e "$HOME/.gemini/antigravity-cli/conversation_summaries.db" ] || [ -e "$HOME/.gemini/antigravity-cli/unlisted.txt" ]; then
  echo "Error: Unexpected non-allowlisted file staged" >&2
  exit 3
fi
# Emit >64 KiB on stderr to verify pipe draining never deadlocks child exit.
dd if=/dev/zero bs=1024 count=96 2>/dev/null | tr '\0' 'w' >&2
token_marker=$(cat "$token_file")
printf '{{"status":"SUCCESS","command":{{"name":"usage","data":{{"groups":[{{"name":"%s","buckets":[{{"id":"g-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.64,"reset_time":"2026-12-14T07:30:21Z"}}]}}]}}}}}}\n' "$token_marker"
"#,
                    invocations.display()
                ),
            )
            .unwrap();
            fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();

            let handler = RuntimeWorkRpcHandler::new("mac", "unused");
            assert_eq!(
                handler
                    .antigravity_usage_rpc(json!({"checkOnly": true}))
                    .await
                    .unwrap(),
                json!({"available": false})
            );
            assert_eq!(
                handler.read_antigravity_usage().await.unwrap_err().code,
                "provider_unavailable"
            );

            let profile_root = antigravity_profile_root();
            let profile_app_dir = profile_root.join("profile-quota/antigravity-acp");
            fs::create_dir_all(&profile_app_dir).unwrap();
            fs::write(profile_app_dir.join("authstore.enc"), "Gemini Models").unwrap();
            fs::write(profile_app_dir.join("conversation_summaries.db"), "sqlite").unwrap();
            fs::write(profile_app_dir.join("unlisted.txt"), "extra").unwrap();
            let outside = cli_dir.path().join("outside-secret.txt");
            fs::write(&outside, "secret").unwrap();
            std::os::unix::fs::symlink(&outside, profile_app_dir.join("escaped.txt")).unwrap();

            let mut provider = AcpProvider::antigravity();
            provider.executable = cli.to_string_lossy().into_owned();
            provider.profile_directory = Some("profile-quota".into());

            handler
                .persist_acp_provider(&provider, &Discovery::authentication_required(), None)
                .unwrap();
            let generation =
                crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                    .unwrap();
            assert_eq!(
                handler
                    .antigravity_usage_rpc(json!({"checkOnly": true}))
                    .await
                    .unwrap(),
                json!({"available": false})
            );
            assert_eq!(
                handler.read_antigravity_usage().await.unwrap_err().code,
                "authentication_required"
            );

            handler
                .persist_acp_provider(&provider, &Discovery::default(), generation.as_deref())
                .unwrap();
            assert_eq!(
                handler
                    .antigravity_usage_rpc(json!({"checkOnly": true}))
                    .await
                    .unwrap(),
                json!({"available": true})
            );

            let (first, second, third) = tokio::join!(
                handler.read_antigravity_usage(),
                handler.read_antigravity_usage(),
                handler.read_antigravity_usage(),
            );
            let usage = first.unwrap();
            assert_eq!(usage, second.unwrap());
            assert_eq!(usage, third.unwrap());
            assert_eq!(usage["groups"][0]["name"], "Gemini Models");
            assert_eq!(usage["groups"][0]["buckets"][0]["remainingFraction"], 0.64);
            let spawn_count = fs::read_to_string(&invocations).unwrap().lines().count();
            assert_eq!(
                spawn_count, 1,
                "Concurrent usage reads must coalesce into one CLI execution"
            );

            // Confirmed authentication_required invalidates availability for the current
            // generation until re-authentication writes a new generation.
            fs::remove_file(profile_app_dir.join("authstore.enc")).unwrap();
            assert_eq!(
                handler.read_antigravity_usage().await.unwrap_err().code,
                "authentication_required"
            );
            assert_eq!(
                handler
                    .antigravity_usage_rpc(json!({"checkOnly": true}))
                    .await
                    .unwrap(),
                json!({"available": false})
            );
            fs::write(profile_app_dir.join("authstore.enc"), "Gemini Models").unwrap();
            let current_generation =
                crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                    .unwrap();
            handler
                .persist_acp_provider(
                    &provider,
                    &Discovery::default(),
                    current_generation.as_deref(),
                )
                .unwrap();
            assert_eq!(
                handler
                    .antigravity_usage_rpc(json!({"checkOnly": true}))
                    .await
                    .unwrap(),
                json!({"available": true})
            );

            // Gateway-only profiles without Google sign-in must not report account quota.
            let config_dir = profile_root.join("profile-quota/config");
            fs::create_dir_all(&config_dir).unwrap();
            fs::write(
                config_dir.join("config.json"),
                r#"{"gateway":{"enabled":true}}"#,
            )
            .unwrap();
            assert!(!supports_account_quota(Some("profile-quota")));
            assert_eq!(
                handler
                    .antigravity_usage_rpc(json!({"checkOnly": true}))
                    .await
                    .unwrap(),
                json!({"available": false})
            );
            assert_eq!(
                handler.read_antigravity_usage().await.unwrap_err().code,
                "quota_unavailable"
            );
        });
    }
}
