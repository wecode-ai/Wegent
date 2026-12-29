//! Account-scoped public routing bindings and isolated local authorization attempts.
use super::{AuthError, ConnectionMetadata, PreparedPackage};
use crate::file_lease::FileLease;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Attempt {
    context: Value,
    auth_definition: Value,
    phase: String,
}

pub(crate) struct AuthorizationAttempt {
    context: Value,
    directory: PathBuf,
    path: PathBuf,
    resumed: bool,
    cleanup: Option<CleanupPermit>,
    scope: AuthorizationScope,
}

#[derive(Clone)]
pub(crate) struct AuthorizationScope {
    pub(super) home: Option<PathBuf>,
    pub(super) account: Option<Value>,
    pub(super) epoch: Option<(std::sync::Arc<super::automation::PendingLogins>, u64)>,
}

impl AuthorizationScope {
    pub(crate) fn capture() -> Self {
        Self {
            home: super::broker::runtime_home(),
            account: super::broker::account_scope(),
            epoch: super::broker::authorization_epoch(),
        }
    }

    pub(super) async fn wait_for_registration(
        &self,
        id: u64,
        slug: &str,
        deadline: tokio::time::Instant,
    ) -> Result<(), AuthError> {
        self.ensure_current()?;
        let (logins, revision) = self
            .epoch
            .as_ref()
            .ok_or(AuthError("plugin_auth_broker_unavailable"))?;
        logins
            .wait_registered(*revision, &(id, slug.to_owned()), deadline)
            .await?;
        self.ensure_current()
    }

    pub(crate) fn ensure_current(&self) -> Result<(), AuthError> {
        let epoch = super::broker::authorization_epoch();
        let same_epoch = match (&self.epoch, &epoch) {
            (Some((expected, revision)), Some((current, current_revision))) => {
                std::sync::Arc::ptr_eq(expected, current) && revision == current_revision
            }
            (None, None) => true,
            _ => false,
        };
        if !same_epoch
            || super::broker::runtime_home() != self.home
            || super::broker::account_scope() != self.account
        {
            return Err(AuthError("plugin_auth_execution_cancelled"));
        }
        Ok(())
    }
}

impl AuthorizationAttempt {
    pub(crate) fn context(&self) -> &Value {
        &self.context
    }
    pub(crate) fn resumed_proof(&self) -> Result<Option<AuthorizedAttempt>, AuthError> {
        self.resumed
            .then(|| proof(&self.context, &self.path, &self.scope))
            .transpose()
    }
}

impl Drop for AuthorizationAttempt {
    fn drop(&mut self) {
        if let Some(cleanup) = self.cleanup.take() {
            cleanup.submit(
                self.path.clone(),
                self.directory.clone(),
                self.context.clone(),
            );
        }
    }
}

/// Constructed only after the isolated source attests this host-owned attempt.
pub(crate) struct AuthorizedAttempt {
    account_id: String,
    attempt_id: String,
    path: PathBuf,
    scope: AuthorizationScope,
}

impl AuthorizedAttempt {
    pub(super) fn ensure_target(&self, id: u64, slug: &str) -> Result<(), AuthError> {
        self.ensure_current()?;
        if self.path.file_name() != Some(std::ffi::OsStr::new(&target_name(id, slug)?)) {
            return Err(AuthError("plugin_auth_execution_cancelled"));
        }
        Ok(())
    }

    pub(crate) fn account_id(&self) -> &str {
        &self.account_id
    }
    pub(crate) fn attempt_id(&self) -> &str {
        &self.attempt_id
    }
    pub(crate) fn ensure_current(&self) -> Result<(), AuthError> {
        self.scope.ensure_current()?;
        if self.path.parent().and_then(Path::parent) != Some(scoped_directory()?.as_path()) {
            return Err(AuthError("plugin_auth_execution_cancelled"));
        }
        Ok(())
    }
}

pub(super) fn directory(home: &Path, scope: &Value) -> PathBuf {
    let key = format!("{:x}", Sha256::digest(scope.to_string().as_bytes()));
    home.join("plugin-auth/managed").join(key)
}

mod profile;
pub(crate) use profile::Profile;
mod projection;
pub(super) use projection::{project_inventory, project_root};
mod io;
pub(crate) use io::{blocking, blocking_target, reserve_cleanup, CleanupPermit};
mod cleanup;
pub(crate) use cleanup::recover as recover_retired_sources;
use cleanup::RetiredSource;
mod transaction;
pub(super) use transaction::MigrationState;

fn scoped_directory() -> Result<PathBuf, AuthError> {
    let home = super::broker::runtime_home().ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    let scope =
        super::broker::account_scope().ok_or(AuthError("plugin_auth_backend_unavailable"))?;
    Ok(directory(&home, &scope))
}

fn valid_identity(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

fn proof(
    context: &Value,
    path: &Path,
    scope: &AuthorizationScope,
) -> Result<AuthorizedAttempt, AuthError> {
    scope.ensure_current()?;
    let account_id = context["account_id"]
        .as_str()
        .filter(|value| valid_identity(value))
        .ok_or(AuthError("plugin_auth_account_mismatch"))?;
    let attempt_id = context["attempt_id"]
        .as_str()
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or(AuthError("plugin_auth_invalid_local_configuration"))?;
    Ok(AuthorizedAttempt {
        account_id: account_id.to_owned(),
        attempt_id: attempt_id.to_owned(),
        path: path.to_path_buf(),
        scope: scope.clone(),
    })
}

fn target_name(id: u64, slug: &str) -> Result<String, AuthError> {
    if id == 0
        || slug.is_empty()
        || slug.len() > 100
        || !slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
    {
        return Err(AuthError("plugin_auth_invalid_request"));
    }
    Ok(format!("{id}-{slug}.json"))
}

fn write(path: &Path, value: &impl Serialize) -> Result<(), AuthError> {
    let parent = path
        .parent()
        .ok_or(AuthError("plugin_auth_invalid_request"))?;
    fs::create_dir_all(parent).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    let mut temporary = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    serde_json::to_writer(&mut temporary, value)
        .map_err(|_| AuthError("plugin_auth_invalid_response"))?;
    temporary
        .flush()
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    temporary
        .persist(path)
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    Ok(())
}

fn read_attempt(path: &Path) -> Result<Option<Attempt>, AuthError> {
    if path.is_symlink() {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    if !path.exists() {
        return Ok(None);
    }
    if fs::metadata(path)
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?
        .len()
        > 32_768
    {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    serde_json::from_slice(
        &fs::read(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?,
    )
    .map(Some)
    .map_err(|_| AuthError("plugin_auth_invalid_local_configuration"))
}

// All attempt transitions use the same per-target lock, including source removal.
fn lock_attempt(path: &Path) -> Result<FileLease, AuthError> {
    let file = open_lock(path)?;
    file.lock_exclusive()
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    Ok(FileLease(file))
}

fn open_lock(path: &Path) -> Result<fs::File, AuthError> {
    let parent = path
        .parent()
        .ok_or(AuthError("plugin_auth_invalid_request"))?;
    fs::create_dir_all(parent).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    let lock = path.with_extension("lock");
    if parent.is_symlink() || lock.is_symlink() {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    options
        .open(lock)
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))
}

fn owns_attempt(attempt: &Attempt, context: &Value) -> bool {
    context["attempt_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty() && attempt.context["attempt_id"].as_str() == Some(id))
}

pub(crate) async fn begin(
    root: &Path,
    slug: &str,
    source_name: &str,
    definition: &Value,
    payload: &Value,
    current: impl Fn() -> Result<(), AuthError> + Send + 'static,
    cleanup: CleanupPermit,
) -> Result<AuthorizationAttempt, AuthError> {
    let id = super::local_lifecycle::installed_plugin_id_for_connector(root, slug)
        .await?
        .ok_or(AuthError("plugin_auth_package_sync_required"))?;
    current()?;
    let path = scoped_directory()?
        .join("attempts")
        .join(target_name(id, slug)?);
    let slug = slug.to_owned();
    let source_name = source_name.to_owned();
    let definition = definition.clone();
    let payload = payload.clone();
    blocking_target(path, move || {
        begin_at(
            id,
            &slug,
            &source_name,
            &definition,
            &payload,
            &current,
            cleanup,
        )
    })
    .await
}

fn begin_at(
    id: u64,
    slug: &str,
    source_name: &str,
    definition: &Value,
    payload: &Value,
    current: &dyn Fn() -> Result<(), AuthError>,
    cleanup: CleanupPermit,
) -> Result<AuthorizationAttempt, AuthError> {
    if definition["localEnvironment"][source_name]["type"] != "directory" {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    current()?;
    let runtime_scope = AuthorizationScope::capture();
    let home = super::broker::runtime_home().ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    let scope =
        super::broker::account_scope().ok_or(AuthError("plugin_auth_backend_unavailable"))?;
    let directory = directory(&home, &scope);
    let path = directory.join("attempts").join(target_name(id, slug)?);
    let mut retired = RetiredSource::default();
    let _lock = lock_attempt(&path)?;
    current()?;
    if scoped_directory()? != directory {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    if let Some(previous) = read_attempt(&path)? {
        match previous.phase.as_str() {
            "authorized" | "transferring" => {
                if previous.auth_definition != *definition {
                    return Err(AuthError("plugin_auth_definition_mismatch"));
                }
                let _ = proof(&previous.context, &path, &runtime_scope)?;
                for (input, output) in [
                    ("accountId", "account_id"),
                    ("connectionId", "connection_id"),
                ] {
                    if payload[input]
                        .as_str()
                        .is_some_and(|value| previous.context[output].as_str() != Some(value))
                    {
                        return Err(AuthError("plugin_auth_account_mismatch"));
                    }
                }
                return Ok(AuthorizationAttempt {
                    context: previous.context,
                    directory,
                    path,
                    resumed: true,
                    cleanup: Some(cleanup),
                    scope: runtime_scope,
                });
            }
            "authorizing" => retired.detach(&previous.context, &directory)?,
            _ => return Err(AuthError("plugin_auth_invalid_local_configuration")),
        }
    }
    let attempt = new_generation()?;
    let source = directory.join("sources").join(&attempt);
    fs::create_dir_all(&source).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&source, fs::Permissions::from_mode(0o700))
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    let mut context = json!({"purpose":"managed_recovery", "attempt_id":attempt,
        "source_configuration": {source_name:source}, "use_keyring":false, "action_scope":"managed"});
    for (input, output) in [
        ("accountId", "account_id"),
        ("connectionId", "connection_id"),
    ] {
        if let Some(value) = payload[input]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
        {
            context[output] = json!(value);
        }
    }
    write_generation(&_lock, &attempt)?;
    write(
        &path,
        &Attempt {
            context: context.clone(),
            auth_definition: definition.clone(),
            phase: "authorizing".into(),
        },
    )?;
    Ok(AuthorizationAttempt {
        context,
        directory,
        path,
        resumed: false,
        cleanup: Some(cleanup),
        scope: runtime_scope,
    })
}

pub(crate) async fn authorized(
    attempt: &AuthorizationAttempt,
    result: &Value,
    active: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> Result<AuthorizedAttempt, AuthError> {
    let attempt = AuthorizationAttempt {
        context: attempt.context.clone(),
        directory: attempt.directory.clone(),
        path: attempt.path.clone(),
        resumed: attempt.resumed,
        cleanup: None,
        scope: attempt.scope.clone(),
    };
    let result = result.clone();
    blocking_target(attempt.path.clone(), move || {
        let current = || {
            if !active.load(std::sync::atomic::Ordering::Acquire) {
                return Err(AuthError("plugin_auth_execution_cancelled"));
            }
            Ok(())
        };
        authorized_at(&attempt, &result, &current)
    })
    .await
}

fn authorized_at(
    attempt: &AuthorizationAttempt,
    result: &Value,
    current: &dyn Fn() -> Result<(), AuthError>,
) -> Result<AuthorizedAttempt, AuthError> {
    current()?;
    attempt.scope.ensure_current()?;
    let context = &attempt.context;
    if result["oauth_ready"] != true
        || result["attempt_id"] != context["attempt_id"]
        || result["account_id"]
            .as_str()
            .is_none_or(|s| !valid_identity(s))
        || context
            .get("account_id")
            .is_some_and(|id| *id != result["account_id"])
    {
        return Err(AuthError("plugin_auth_account_mismatch"));
    }
    if scoped_directory()? != attempt.directory {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    let _lock = lock_attempt(&attempt.path)?;
    current()?;
    attempt.scope.ensure_current()?;
    if scoped_directory()? != attempt.directory {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    let mut stored =
        read_attempt(&attempt.path)?.ok_or(AuthError("plugin_auth_invalid_request"))?;
    if !owns_attempt(&stored, context) {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    stored.context["account_id"] = result["account_id"].clone();
    stored.phase = "authorized".into();
    write(&attempt.path, &stored)?;
    proof(&stored.context, &attempt.path, &attempt.scope)
}

fn for_package(path: &Path, package: &PreparedPackage) -> Result<Option<Value>, AuthError> {
    let Some(attempt) = read_attempt(path)? else {
        return Ok(None);
    };
    match attempt.phase.as_str() {
        "authorizing" => return Err(AuthError("plugin_auth_source_busy")),
        "authorized" | "transferring" => {}
        _ => return Err(AuthError("plugin_auth_invalid_local_configuration")),
    }
    if attempt.auth_definition != package.auth_definition {
        return Err(AuthError("plugin_auth_definition_mismatch"));
    }
    Ok(Some(attempt.context))
}

pub(super) fn activate(
    home: &Path,
    scope: Option<Value>,
    package: &PreparedPackage,
    connection: &ConnectionMetadata,
    root: &Path,
    context: Option<&Value>,
    generation: &str,
) -> Result<(), AuthError> {
    let Some(scope) = scope else {
        return Ok(());
    };
    let directory = directory(home, &scope);
    let name = target_name(package.installed_plugin_id, &package.connector_slug)?;
    let path = directory.join("attempts").join(&name);
    let mut retired = RetiredSource::default();
    let lock = lock_attempt(&path)?;
    if read_generation(&lock)? != generation
        || super::local_lifecycle::logged_out(
            &directory,
            package.installed_plugin_id,
            &package.connector_slug,
        )?
    {
        return Ok(());
    }
    let attempt = read_attempt(&path)?;
    let current = match (context, attempt.as_ref()) {
        (None, None) => true,
        (Some(context), Some(attempt)) => owns_attempt(attempt, context),
        _ => false,
    };
    if !current {
        return Ok(());
    }
    write(
        &directory.join("bindings").join(&name),
        &json!({"account_id":connection.account_id,"connection_id":connection.id}),
    )?;
    if let (Some(_), Some(attempt)) = (context, attempt) {
        retired.detach(&attempt.context, &directory)?;
        fs::remove_file(&path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    drop(lock);
    if let Err(error) = project_root(home, &scope, root, package.installed_plugin_id) {
        crate::logging::log_executor_event(
            "plugin auth routing projection deferred after registration",
            &[("code", error.0.to_owned())],
        );
    }
    Ok(())
}

pub(crate) struct Disconnection {
    scope: AuthorizationScope,
    directory: PathBuf,
    name: String,
    generation: String,
}

fn read_generation(lease: &FileLease) -> Result<String, AuthError> {
    let mut generation = String::new();
    (&lease.0)
        .take(65)
        .read_to_string(&mut generation)
        .map_err(|_| AuthError("plugin_auth_invalid_local_configuration"))?;
    if !generation.is_empty()
        && (generation.len() != 64 || !generation.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    Ok(generation)
}

fn write_generation(lease: &FileLease, generation: &str) -> Result<(), AuthError> {
    let mut lock = &lease.0;
    lock.set_len(0)
        .and_then(|_| lock.write_all(generation.as_bytes()))
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))
}

fn new_generation() -> Result<String, AuthError> {
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    Ok(nonce.iter().map(|byte| format!("{byte:02x}")).collect())
}

// A first automatic enrollment may have no explicit login. Share its generation
// with a concurrent logout, whichever starts first.
fn current_generation(lease: &FileLease) -> Result<String, AuthError> {
    let mut generation = read_generation(lease)?;
    if generation.is_empty() {
        generation = new_generation()?;
        write_generation(lease, &generation)?;
    }
    Ok(generation)
}

/// A released login has no isolated attempt. Fence it at the explicit login
/// action, never when a potentially older enrollment response arrives.
pub(super) async fn mark_login(
    id: u64,
    slug: &str,
    scope: AuthorizationScope,
    cancelled: Option<tokio::sync::watch::Receiver<()>>,
) -> Result<(), AuthError> {
    scope.ensure_current()?;
    let (Some(home), Some(account)) = (&scope.home, &scope.account) else {
        return Ok(());
    };
    let path = directory(home, account)
        .join("attempts")
        .join(target_name(id, slug)?);
    blocking_target(path.clone(), move || {
        scope.ensure_current()?;
        let lock = lock_attempt(&path)?;
        scope.ensure_current()?;
        if cancelled.is_some_and(|cancelled| cancelled.has_changed().is_err()) {
            return Err(AuthError("plugin_auth_execution_cancelled"));
        }
        // An isolated grant owns this migration until it is activated or retired.
        if read_attempt(&path)?.is_some() {
            return Err(AuthError("plugin_auth_source_busy"));
        }
        write_generation(&lock, &new_generation()?)
    })
    .await
}

pub(super) async fn prepare_disconnect(
    id: u64,
    slug: &str,
    scope: AuthorizationScope,
) -> Result<Option<Disconnection>, AuthError> {
    scope.ensure_current()?;
    let (Some(home), Some(account)) = (&scope.home, &scope.account) else {
        return Ok(None);
    };
    let directory = directory(home, account);
    let name = target_name(id, slug)?;
    blocking_target(directory.join("attempts").join(&name), move || {
        scope.ensure_current()?;
        let lock = lock_attempt(&directory.join("attempts").join(&name))?;
        scope.ensure_current()?;
        let generation = current_generation(&lock)?;
        Ok(Some(Disconnection {
            scope,
            directory,
            name,
            generation,
        }))
    })
    .await
}

pub(crate) async fn disconnect(expected: Option<Disconnection>) -> Result<bool, AuthError> {
    let Some(expected) = expected else {
        return Ok(true);
    };
    blocking_target(
        expected.directory.join("attempts").join(&expected.name),
        move || disconnect_at(&expected, &|| expected.scope.ensure_current()),
    )
    .await
}

fn disconnect_at(
    expected: &Disconnection,
    current: &dyn Fn() -> Result<(), AuthError>,
) -> Result<bool, AuthError> {
    current()?;
    let attempt_path = expected.directory.join("attempts").join(&expected.name);
    let mut retired = RetiredSource::default();
    let lock = lock_attempt(&attempt_path)?;
    current()?;
    if read_generation(&lock)? != expected.generation {
        return Ok(false);
    }
    // Retire this generation under the same lock as binding cleanup. A late
    // enrollment may finish at the backend but cannot recreate local state.
    lock.0
        .set_len(0)
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    let path = expected.directory.join("bindings").join(&expected.name);
    if path.exists() {
        fs::remove_file(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    if let Some(attempt) = read_attempt(&attempt_path)? {
        retired.detach(&attempt.context, &expected.directory)?;
        fs::remove_file(attempt_path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    Ok(true)
}

fn cancel_at(path: &Path, directory: &Path, context: &Value) -> Result<(), AuthError> {
    let mut retired = RetiredSource::default();
    let _lock = lock_attempt(path)?;
    if let Some(attempt) = read_attempt(path)? {
        // Escrow or a pending activation must be resolved through the transfer protocol.
        if attempt.phase == "authorizing" && owns_attempt(&attempt, context) {
            retired.detach(&attempt.context, directory)?;
            fs::remove_file(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        }
    }
    Ok(())
}

pub(crate) fn remember(
    id: u64,
    slug: &str,
    root: &Path,
    response: &Value,
    home: &Path,
    scope: &Value,
) -> Result<(), AuthError> {
    let Some(connection) = response["connection_id"]
        .as_str()
        .filter(|v| valid_identity(v))
    else {
        return Ok(());
    };
    let Some(account) = response["account_id"]
        .as_str()
        .filter(|v| valid_identity(v))
    else {
        return Ok(());
    };
    if super::broker::account_scope().as_ref() != Some(scope)
        || super::broker::runtime_home().as_deref() != Some(home)
    {
        return Err(AuthError("plugin_auth_execution_cancelled"));
    }
    if let Err(error) = project_root(home, scope, root, id) {
        crate::logging::log_executor_event(
            "plugin auth routing projection deferred after status",
            &[("code", error.0.to_owned())],
        );
    }
    let owner = directory(home, scope);
    let name = target_name(id, slug)?;
    let _lock = lock_attempt(&owner.join("attempts").join(&name))?;
    if super::local_lifecycle::logged_out(&owner, id, slug)? {
        return Ok(());
    }
    let path = owner.join("bindings").join(name);
    let value = json!({"connection_id":connection,"account_id":account});
    if read_binding(&path)?.as_ref() != Some(&value) {
        write(&path, &value)?;
    }
    Ok(())
}

pub(crate) fn binding(id: u64, slug: &str) -> Result<Option<Value>, AuthError> {
    let (Some(home), Some(scope)) = (
        super::broker::runtime_home(),
        super::broker::account_scope(),
    ) else {
        return Ok(None);
    };
    let path = directory(&home, &scope)
        .join("bindings")
        .join(target_name(id, slug)?);
    read_binding(&path)
}

fn read_binding(path: &Path) -> Result<Option<Value>, AuthError> {
    if path.is_symlink() {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    let metadata = match fs::metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(AuthError("plugin_auth_source_unavailable")),
    };
    if !metadata.is_file() || metadata.len() > 4096 {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    let value: Value = serde_json::from_slice(
        &fs::read(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?,
    )
    .map_err(|_| AuthError("plugin_auth_invalid_local_configuration"))?;
    if value.as_object().map(|value| value.len()) != Some(2)
        || ["account_id", "connection_id"].iter().any(|key| {
            value[key]
                .as_str()
                .is_none_or(|v| v.is_empty() || v.len() > 256 || v.chars().any(char::is_control))
        })
    {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    Ok(Some(value))
}

pub(super) fn sending_credentials(
    home: &Path,
    scope: Option<Value>,
    package: &PreparedPackage,
    context: Option<&Value>,
) -> Result<(), AuthError> {
    let (Some(scope), Some(context)) = (scope, context) else {
        return Ok(());
    };
    let path = directory(home, &scope).join("attempts").join(target_name(
        package.installed_plugin_id,
        &package.connector_slug,
    )?);
    let _lock = lock_attempt(&path)?;
    if let Some(mut attempt) = read_attempt(&path)? {
        if owns_attempt(&attempt, context) && attempt.phase == "authorized" {
            attempt.phase = "transferring".into();
            write(&path, &attempt)?;
        }
    }
    Ok(())
}

pub(super) fn definitive_export_rejection(error: AuthError) -> bool {
    matches!(
        error.0,
        "plugin_auth_invalid_credential"
            | "plugin_auth_invalid_expiry"
            | "plugin_auth_reconnect_required"
            | "plugin_auth_oauth_source_unavailable"
            | "plugin_auth_source_missing"
    )
}

/// The backend must atomically retire the unstaged intent before this cleanup.
pub(super) fn export_rejected(
    home: &Path,
    scope: Option<Value>,
    package: &PreparedPackage,
    context: Option<&Value>,
    error: AuthError,
) -> Result<(), AuthError> {
    if !definitive_export_rejection(error) {
        return Ok(());
    }
    let (Some(scope), Some(context)) = (scope, context) else {
        return Ok(());
    };
    let directory = directory(home, &scope);
    let path = directory.join("attempts").join(target_name(
        package.installed_plugin_id,
        &package.connector_slug,
    )?);
    let mut retired = RetiredSource::default();
    let _lock = lock_attempt(&path)?;
    if let Some(attempt) = read_attempt(&path)? {
        if owns_attempt(&attempt, context)
            && matches!(attempt.phase.as_str(), "authorized" | "transferring")
        {
            retired.detach(&attempt.context, &directory)?;
            fs::remove_file(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        }
    }
    Ok(())
}

pub(super) fn transfer_aborted(
    home: &Path,
    scope: Option<Value>,
    package: &PreparedPackage,
    context: Option<&Value>,
) -> Result<(), AuthError> {
    let (Some(scope), Some(context)) = (scope, context) else {
        return Ok(());
    };
    let directory = directory(home, &scope);
    let path = directory.join("attempts").join(target_name(
        package.installed_plugin_id,
        &package.connector_slug,
    )?);
    let mut retired = RetiredSource::default();
    let _lock = lock_attempt(&path)?;
    if let Some(attempt) = read_attempt(&path)? {
        if owns_attempt(&attempt, context) {
            retired.detach(&attempt.context, &directory)?;
            fs::remove_file(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
