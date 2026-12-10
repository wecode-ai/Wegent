//! Account-scoped public routing bindings and isolated local authorization attempts.
use super::{AuthError, ConnectionMetadata, PreparedPackage};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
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
}

pub(crate) struct AuthorizationScope {
    home: Option<PathBuf>,
    account: Option<Value>,
}

impl AuthorizationScope {
    pub(crate) fn capture() -> Self {
        Self {
            home: super::broker::runtime_home(),
            account: super::broker::account_scope(),
        }
    }

    pub(crate) fn ensure_current(&self) -> Result<(), AuthError> {
        if super::broker::runtime_home() != self.home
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
            .then(|| proof(&self.context, &self.directory))
            .transpose()
    }
}

impl Drop for AuthorizationAttempt {
    fn drop(&mut self) {
        let _ = cancel_at(&self.path, &self.directory, &self.context);
    }
}

/// Constructed only after the isolated source attests this host-owned attempt.
pub(crate) struct AuthorizedAttempt {
    account_id: String,
    attempt_id: String,
    directory: PathBuf,
}

impl AuthorizedAttempt {
    pub(crate) fn account_id(&self) -> &str {
        &self.account_id
    }
    pub(crate) fn attempt_id(&self) -> &str {
        &self.attempt_id
    }
    pub(crate) fn ensure_current(&self) -> Result<(), AuthError> {
        if scoped_directory()? != self.directory {
            return Err(AuthError("plugin_auth_execution_cancelled"));
        }
        Ok(())
    }
}

pub(super) fn directory(home: &Path, scope: &Value) -> PathBuf {
    let key = format!("{:x}", Sha256::digest(scope.to_string().as_bytes()));
    home.join("plugin-auth/managed").join(key)
}

mod projection;
pub(super) use projection::{project_inventory, project_root, Projection};

fn scoped_directory() -> Result<PathBuf, AuthError> {
    let home = super::broker::runtime_home().ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    let scope =
        super::broker::account_scope().ok_or(AuthError("plugin_auth_backend_unavailable"))?;
    Ok(directory(&home, &scope))
}

fn valid_identity(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

fn proof(context: &Value, directory: &Path) -> Result<AuthorizedAttempt, AuthError> {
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
        directory: directory.to_path_buf(),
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
fn lock_attempt(path: &Path) -> Result<fs::File, AuthError> {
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
    let file = options
        .open(lock)
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    file.lock_exclusive()
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    Ok(file)
}

fn owns_attempt(attempt: &Attempt, context: &Value) -> bool {
    context["attempt_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty() && attempt.context["attempt_id"].as_str() == Some(id))
}

pub(crate) fn begin(
    root: &Path,
    slug: &str,
    source_name: &str,
    definition: &Value,
    payload: &Value,
    current: &dyn Fn() -> Result<(), AuthError>,
) -> Result<AuthorizationAttempt, AuthError> {
    if definition["localEnvironment"][source_name]["type"] != "directory" {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    current()?;
    let home = super::broker::runtime_home().ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    let scope =
        super::broker::account_scope().ok_or(AuthError("plugin_auth_backend_unavailable"))?;
    let directory = directory(&home, &scope);
    let id = projection::installed_id(&home, &scope, root)?;
    let path = directory.join("attempts").join(target_name(id, slug)?);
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
                let _ = proof(&previous.context, &directory)?;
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
                });
            }
            "authorizing" => discard_source(&previous.context, &directory)?,
            _ => return Err(AuthError("plugin_auth_invalid_local_configuration")),
        }
    }
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    let attempt: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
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
    })
}

pub(crate) fn authorized(
    attempt: &AuthorizationAttempt,
    result: &Value,
) -> Result<AuthorizedAttempt, AuthError> {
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
    proof(&stored.context, &attempt.directory)
}

pub(super) fn for_package(
    home: &Path,
    scope: Option<Value>,
    package: &PreparedPackage,
) -> Result<Option<Value>, AuthError> {
    let Some(scope) = scope else {
        return Ok(None);
    };
    let path = directory(home, &scope).join("attempts").join(target_name(
        package.installed_plugin_id,
        &package.connector_slug,
    )?);
    let Some(attempt) = read_attempt(&path)? else {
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
) -> Result<(), AuthError> {
    let Some(scope) = scope else {
        return Ok(());
    };
    let directory = directory(home, &scope);
    let name = target_name(package.installed_plugin_id, &package.connector_slug)?;
    let path = directory.join("attempts").join(&name);
    let _lock = lock_attempt(&path)?;
    let attempt = read_attempt(&path)?;
    let current = match (context, attempt.as_ref()) {
        (None, None) => true,
        (Some(context), Some(attempt)) => owns_attempt(attempt, context),
        _ => false,
    };
    if !current {
        return Ok(());
    }
    if let Err(error) = project_root(home, &scope, root, package.installed_plugin_id) {
        crate::logging::log_executor_event(
            "plugin auth routing projection deferred after registration",
            &[("code", error.0.to_owned())],
        );
    }
    write(
        &directory.join("bindings").join(&name),
        &json!({"account_id":connection.account_id,"connection_id":connection.id}),
    )?;
    if let (Some(_), Some(attempt)) = (context, attempt) {
        discard_source(&attempt.context, &directory)?;
        fs::remove_file(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    Ok(())
}

pub(crate) fn disconnect(root: &Path, slug: &str) -> Result<(), AuthError> {
    let (Some(home), Some(scope)) = (
        super::broker::runtime_home(),
        super::broker::account_scope(),
    ) else {
        return Ok(());
    };
    let Some(id) = super::local_lifecycle::installed_plugin_id_for_connector(root, slug)? else {
        return Ok(());
    };
    let directory = directory(&home, &scope);
    let name = target_name(id, slug)?;
    let attempt_path = directory.join("attempts").join(&name);
    let _lock = lock_attempt(&attempt_path)?;
    let path = directory.join("bindings").join(&name);
    if path.exists() {
        fs::remove_file(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    if let Some(attempt) = read_attempt(&attempt_path)? {
        discard_source(&attempt.context, &directory)?;
        fs::remove_file(attempt_path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    Ok(())
}

fn cancel_at(path: &Path, directory: &Path, context: &Value) -> Result<(), AuthError> {
    let _lock = lock_attempt(path)?;
    if let Some(attempt) = read_attempt(path)? {
        // Escrow or a pending activation must be resolved through the transfer protocol.
        if attempt.phase == "authorizing" && owns_attempt(&attempt, context) {
            discard_source(&attempt.context, directory)?;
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
    let path = directory(home, scope)
        .join("bindings")
        .join(target_name(id, slug)?);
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

fn discard_source(context: &Value, directory: &Path) -> Result<(), AuthError> {
    let Some(attempt_id) = context["attempt_id"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        return Err(AuthError("plugin_auth_invalid_request"));
    };
    let source = directory.join("sources").join(attempt_id);
    if source.exists() {
        fs::remove_dir_all(source).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    }
    Ok(())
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

/// An expired source can be replaced only before any credentials reached escrow.
pub(super) fn export_rejected(
    home: &Path,
    scope: Option<Value>,
    package: &PreparedPackage,
    context: Option<&Value>,
    error: AuthError,
) -> Result<(), AuthError> {
    if !matches!(
        error.0,
        "plugin_auth_invalid_credential"
            | "plugin_auth_invalid_expiry"
            | "plugin_auth_reconnect_required"
            | "plugin_auth_oauth_source_unavailable"
            | "plugin_auth_source_missing"
    ) {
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
    let _lock = lock_attempt(&path)?;
    if let Some(attempt) = read_attempt(&path)? {
        if owns_attempt(&attempt, context) && attempt.phase == "authorized" {
            discard_source(&attempt.context, &directory)?;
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
    let _lock = lock_attempt(&path)?;
    if let Some(attempt) = read_attempt(&path)? {
        if owns_attempt(&attempt, context) {
            discard_source(&attempt.context, &directory)?;
            fs::remove_file(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registered_binding_completes_even_when_root_projection_is_ambiguous() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"backend_url":"https://backend.example", "user_id":42});
        let root = home.path().join("plugin");
        fs::create_dir_all(&root).unwrap();
        project_root(home.path(), &scope, &root, 99).unwrap();
        let directory = directory(home.path(), &scope);
        let path = directory.join("attempts/42-mail.json");
        let context = json!({"attempt_id":"a".repeat(64), "account_id":"account"});
        let source = directory.join("sources").join("a".repeat(64));
        fs::create_dir_all(&source).unwrap();
        write(
            &path,
            &Attempt {
                context: context.clone(),
                auth_definition: Value::Null,
                phase: "transferring".into(),
            },
        )
        .unwrap();
        let package = PreparedPackage {
            installed_plugin_id: 42,
            connector_slug: "mail".into(),
            checksum: "unused".into(),
            auth_definition: Value::Null,
        };
        let connection: ConnectionMetadata = serde_json::from_value(json!({"id":"connection", "account_id":"account", "revision":1,"installed_plugin_id":42,"plugin_key":"mail","connector_slug":"mail","account_label":"Account","credential_type":"oauth2","status":"connected","device_ids":[]})).unwrap();
        activate(
            home.path(),
            Some(scope.clone()),
            &package,
            &connection,
            &root,
            Some(&context),
        )
        .unwrap();
        assert!(!path.exists());
        assert!(!source.exists());
        let binding: Value =
            serde_json::from_slice(&fs::read(directory.join("bindings/42-mail.json")).unwrap())
                .unwrap();
        assert_eq!(binding["connection_id"], "connection");
        assert_eq!(
            project_root(home.path(), &scope, &root, 42),
            Err(AuthError("plugin_auth_invalid_package"))
        );
    }

    #[test]
    fn definitive_export_rejection_can_replace_only_an_unstaged_source() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"backend_url":"https://backend.example", "user_id":42});
        let directory = directory(home.path(), &scope);
        let path = directory.join("attempts/42-gitlab.json");
        let source = directory.join("sources").join("a".repeat(64));
        let package = PreparedPackage {
            installed_plugin_id: 42,
            connector_slug: "gitlab".into(),
            checksum: "unused".into(),
            auth_definition: Value::Null,
        };
        let context = json!({"attempt_id":"a".repeat(64), "account_id":"gitlab.example:42"});
        fs::create_dir_all(&source).unwrap();
        let mut attempt = Attempt {
            context: context.clone(),
            auth_definition: Value::Null,
            phase: "authorized".into(),
        };
        write(&path, &attempt).unwrap();
        export_rejected(
            home.path(),
            Some(scope.clone()),
            &package,
            Some(&context),
            AuthError("plugin_auth_provider_unavailable"),
        )
        .unwrap();
        assert!(path.is_file());
        assert!(source.is_dir());
        sending_credentials(home.path(), Some(scope.clone()), &package, Some(&context)).unwrap();
        export_rejected(
            home.path(),
            Some(scope.clone()),
            &package,
            Some(&context),
            AuthError("plugin_auth_invalid_credential"),
        )
        .unwrap();
        assert!(path.is_file());
        assert!(source.is_dir());
        transfer_aborted(home.path(), Some(scope.clone()), &package, Some(&context)).unwrap();
        assert!(!path.exists());
        assert!(!source.exists());
        fs::create_dir_all(&source).unwrap();
        attempt.phase = "authorized".into();
        write(&path, &attempt).unwrap();
        export_rejected(
            home.path(),
            Some(scope),
            &package,
            Some(&context),
            AuthError("plugin_auth_invalid_credential"),
        )
        .unwrap();
        assert!(!path.exists());
        assert!(!source.exists());
    }

    #[test]
    fn stale_migration_results_preserve_the_new_attempt_and_source() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"backend_url":"https://backend.example", "user_id":42});
        let directory = directory(home.path(), &scope);
        let root = home.path().join("plugin");
        fs::create_dir_all(&root).unwrap();
        let path = directory.join("attempts/42-mail.json");
        let context = json!({"attempt_id":"a".repeat(64), "account_id":"new-account"});
        let stale = json!({"attempt_id":"b".repeat(64), "account_id":"old-account"});
        let source = directory.join("sources").join("a".repeat(64));
        fs::create_dir_all(&source).unwrap();
        let package = PreparedPackage {
            installed_plugin_id: 42,
            connector_slug: "mail".into(),
            checksum: "unused".into(),
            auth_definition: Value::Null,
        };
        let connection: ConnectionMetadata = serde_json::from_value(json!({"id":"connection", "account_id":"old-account", "revision":1,"installed_plugin_id":42,"plugin_key":"mail","connector_slug":"mail","account_label":"Account","credential_type":"oauth2","status":"connected","device_ids":[]})).unwrap();
        assert_eq!(
            for_package(home.path(), Some(scope.clone()), &package).unwrap(),
            None
        );
        let binding = directory.join("bindings/42-mail.json");
        write(
            &binding,
            &json!({"account_id":"new-account","connection_id":"new-connection"}),
        )
        .unwrap();
        let original_binding = fs::read(&binding).unwrap();
        for phase in ["authorizing", "authorized", "transferring"] {
            write(
                &path,
                &Attempt {
                    context: context.clone(),
                    auth_definition: Value::Null,
                    phase: phase.into(),
                },
            )
            .unwrap();
            let original = fs::read(&path).unwrap();
            for old_context in [None, Some(&stale)] {
                sending_credentials(home.path(), Some(scope.clone()), &package, old_context)
                    .unwrap();
                export_rejected(
                    home.path(),
                    Some(scope.clone()),
                    &package,
                    old_context,
                    AuthError("plugin_auth_invalid_credential"),
                )
                .unwrap();
                transfer_aborted(home.path(), Some(scope.clone()), &package, old_context).unwrap();
                activate(
                    home.path(),
                    Some(scope.clone()),
                    &package,
                    &connection,
                    &root,
                    old_context,
                )
                .unwrap();
                assert_eq!(fs::read(&path).unwrap(), original);
                assert_eq!(fs::read(&binding).unwrap(), original_binding);
                assert!(source.is_dir());
            }
        }
        transfer_aborted(home.path(), Some(scope), &package, Some(&context)).unwrap();
        assert!(!path.exists());
        assert!(!source.exists());
    }

    #[test]
    fn cleanup_rechecks_ownership_after_waiting_for_the_target_lock() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"backend_url":"https://backend.example", "user_id":42});
        let directory = directory(home.path(), &scope);
        let path = directory.join("attempts/42-mail.json");
        let old = json!({"attempt_id":"a".repeat(64)});
        let new = json!({"attempt_id":"b".repeat(64)});
        let source = directory.join("sources").join("b".repeat(64));
        fs::create_dir_all(&source).unwrap();
        let lock = lock_attempt(&path).unwrap();
        let home_path = home.path().to_path_buf();
        let worker_scope = scope.clone();
        let cleanup = std::thread::spawn(move || {
            let package = PreparedPackage {
                installed_plugin_id: 42,
                connector_slug: "mail".into(),
                checksum: "unused".into(),
                auth_definition: Value::Null,
            };
            transfer_aborted(&home_path, Some(worker_scope), &package, Some(&old)).unwrap();
        });
        write(
            &path,
            &Attempt {
                context: new.clone(),
                auth_definition: Value::Null,
                phase: "authorizing".into(),
            },
        )
        .unwrap();
        drop(lock);
        cleanup.join().unwrap();
        assert_eq!(read_attempt(&path).unwrap().unwrap().context, new);
        assert!(source.is_dir());
    }

    #[test]
    fn cancellation_is_fenced_to_its_attempt_and_preserves_pending_transfer() {
        let home = tempfile::tempdir().unwrap();
        let directory = home.path();
        let path = directory.join("attempts/42-gitlab.json");
        let context = json!({"attempt_id":"a".repeat(64)});
        let source = directory.join("sources").join("a".repeat(64));
        fs::create_dir_all(&source).unwrap();
        let mut attempt = Attempt {
            context: context.clone(),
            auth_definition: Value::Null,
            phase: "authorizing".into(),
        };
        write(&path, &attempt).unwrap();
        cancel_at(&path, directory, &json!({"attempt_id":"b".repeat(64)})).unwrap();
        assert!(source.is_dir());
        assert!(path.is_file());

        attempt.phase = "authorized".into();
        attempt.context["account_id"] = json!("gitlab.example:42");
        write(&path, &attempt).unwrap();
        let resumed = AuthorizationAttempt {
            context: attempt.context.clone(),
            directory: directory.to_path_buf(),
            path: path.clone(),
            resumed: true,
        };
        let proof = resumed.resumed_proof().unwrap().unwrap();
        assert_eq!(proof.attempt_id(), "a".repeat(64));
        assert_eq!(proof.account_id(), "gitlab.example:42");
        drop(resumed);
        cancel_at(&path, directory, &context).unwrap();
        assert!(source.is_dir());
        assert!(path.is_file());

        attempt.phase = "authorizing".into();
        write(&path, &attempt).unwrap();
        cancel_at(&path, directory, &context).unwrap();
        assert!(!source.exists());
        assert!(!path.exists());
    }

    #[test]
    fn source_records_are_bounded_and_dangling_links_are_rejected() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("attempt.json");
        fs::write(&path, vec![b' '; 32_769]).unwrap();
        assert!(matches!(
            read_attempt(&path),
            Err(AuthError("plugin_auth_invalid_local_configuration"))
        ));
        #[cfg(unix)]
        {
            fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(home.path().join("absent"), &path).unwrap();
            assert!(matches!(
                read_attempt(&path),
                Err(AuthError("plugin_auth_invalid_local_configuration"))
            ));
        }
    }
}
