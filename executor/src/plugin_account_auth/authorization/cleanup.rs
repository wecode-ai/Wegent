//! Retired sources are durable garbage, never live authorization state.
use super::*;
use std::sync::{mpsc, OnceLock};

enum Job {
    Source(PathBuf),
    Home(PathBuf),
    #[cfg(test)]
    Pause(tokio::sync::oneshot::Sender<()>, mpsc::Receiver<()>),
}

fn sender() -> Result<&'static mpsc::SyncSender<Job>, AuthError> {
    static SENDER: OnceLock<Result<mpsc::SyncSender<Job>, AuthError>> = OnceLock::new();
    SENDER
        .get_or_init(|| {
            let (sender, jobs) = mpsc::sync_channel(64);
            std::thread::Builder::new()
                .name("plugin-auth-retired-sources".into())
                .spawn(move || {
                    for job in jobs {
                        let result = match job {
                            Job::Source(path) => collect_source(&path),
                            Job::Home(home) => collect_home(&home),
                            #[cfg(test)]
                            Job::Pause(ready, release) => {
                                let _ = ready.send(());
                                let _ = release.recv_timeout(std::time::Duration::from_secs(10));
                                Ok(())
                            }
                        };
                        if let Err(error) = result {
                            crate::logging::log_executor_event(
                                "retired plugin authorization cleanup deferred",
                                &[("code", error.0.into())],
                            );
                        }
                    }
                })
                .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
            Ok(sender)
        })
        .as_ref()
        .map_err(|error| *error)
}

fn request(job: Job) {
    // A full queue or a failed remover never rolls back a completed transition.
    // The retired directory is the durable queue, rediscovered at broker startup.
    if match sender() {
        Ok(sender) => sender.try_send(job).is_err(),
        Err(_) => true,
    } {
        crate::logging::log_executor_event("retired plugin authorization cleanup deferred", &[]);
    }
}

pub(crate) fn recover(home: &Path) {
    request(Job::Home(home.to_owned()));
}

fn collect_home(home: &Path) -> Result<(), AuthError> {
    let path = home.join("plugin-auth/managed");
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(metadata) if metadata.is_dir() => {}
        _ => return Err(AuthError("plugin_auth_invalid_local_configuration")),
    }
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(AuthError("plugin_auth_source_unavailable")),
    };
    let mut failed = false;
    for entry in entries {
        let entry = entry.map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        if entry.file_type().is_ok_and(|kind| kind.is_dir())
            && entry.file_name().to_str().is_some_and(valid_name)
        {
            // One unreadable account must not prevent another account's cleanup.
            failed |= collect_scope(&entry.path()).is_err();
        }
    }
    if failed {
        Err(AuthError("plugin_auth_source_unavailable"))
    } else {
        Ok(())
    }
}

fn valid_name(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn collect_scope(directory: &Path) -> Result<(), AuthError> {
    let retired = directory.join("retired");
    match fs::symlink_metadata(&retired) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(metadata) if metadata.is_dir() => {}
        _ => return Err(AuthError("plugin_auth_invalid_local_configuration")),
    }
    let mut failed = false;
    for entry in fs::read_dir(retired).map_err(|_| AuthError("plugin_auth_source_unavailable"))? {
        let entry = entry.map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        if !entry.file_name().to_str().is_some_and(valid_name) {
            continue;
        }
        failed |= collect_source(&entry.path()).is_err();
    }
    if failed {
        Err(AuthError("plugin_auth_source_unavailable"))
    } else {
        Ok(())
    }
}

fn collect_source(path: &Path) -> Result<(), AuthError> {
    let result = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(_) => return Err(AuthError("plugin_auth_source_unavailable")),
    };
    result.map_err(|_| AuthError("plugin_auth_source_unavailable"))
}

/// Declare before the target lock so unwinding releases that lock before enqueueing.
#[derive(Default)]
pub(super) struct RetiredSource(Option<PathBuf>);

impl RetiredSource {
    pub(super) fn detach(&mut self, context: &Value, directory: &Path) -> Result<(), AuthError> {
        let id = context["attempt_id"]
            .as_str()
            .filter(|id| valid_name(id))
            .ok_or(AuthError("plugin_auth_invalid_request"))?;
        let source = directory.join("sources").join(id);
        match fs::symlink_metadata(&source) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(AuthError("plugin_auth_source_unavailable")),
            Ok(_) => {}
        }
        let retired = directory.join("retired");
        match fs::create_dir(&retired) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(AuthError("plugin_auth_source_unavailable")),
        }
        if !fs::symlink_metadata(&retired).is_ok_and(|metadata| metadata.is_dir()) {
            return Err(AuthError("plugin_auth_invalid_local_configuration"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&retired, fs::Permissions::from_mode(0o700))
                .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        }
        fs::rename(source, retired.join(id))
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        self.0 = Some(retired.join(id));
        Ok(())
    }
}

impl Drop for RetiredSource {
    fn drop(&mut self) {
        if let Some(directory) = self.0.take() {
            request(Job::Source(directory));
        }
    }
}

#[cfg(test)]
pub(super) async fn pause() -> mpsc::Sender<()> {
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, receiver) = mpsc::channel();
    sender()
        .unwrap()
        .send(Job::Pause(started, receiver))
        .unwrap();
    ready.await.unwrap();
    release
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_recovers_only_retired_sources_and_preserves_the_live_attempt() {
        let home = tempfile::tempdir().unwrap();
        let scope = home.path().join("plugin-auth/managed").join("a".repeat(64));
        let old = scope.join("sources").join("b".repeat(64));
        let live = scope.join("sources").join("c".repeat(64));
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&live).unwrap();
        fs::write(old.join("token"), b"fixture").unwrap();
        let mut retired = RetiredSource::default();
        retired
            .detach(&json!({"attempt_id":"b".repeat(64)}), &scope)
            .unwrap();
        // Simulate process loss between the durable rename and wakeup enqueue.
        std::mem::forget(retired);
        assert!(!old.exists());
        collect_home(home.path()).unwrap();
        assert!(!scope.join("retired").join("b".repeat(64)).exists());
        assert!(live.exists());
    }

    #[test]
    fn a_new_retirement_only_cleans_its_own_source() {
        let scope = tempfile::tempdir().unwrap();
        let old = scope.path().join("retired").join("b".repeat(64));
        let source = scope.path().join("sources").join("a".repeat(64));
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&source).unwrap();
        let mut retired = RetiredSource::default();
        retired
            .detach(&json!({"attempt_id":"a".repeat(64)}), scope.path())
            .unwrap();
        collect_source(&retired.0.take().unwrap()).unwrap();
        assert!(
            old.exists(),
            "ordinary cleanup must not scan historical garbage"
        );
        assert!(!source.exists());
        assert!(!scope.path().join("retired").join("a".repeat(64)).exists());
        collect_scope(scope.path()).unwrap();
        assert!(
            !old.exists(),
            "restart discovery must still recover old garbage"
        );
    }

    #[test]
    fn failed_detach_leaves_the_source_owned_and_retryable() {
        let scope = tempfile::tempdir().unwrap();
        let source = scope.path().join("sources").join("a".repeat(64));
        fs::create_dir_all(&source).unwrap();
        fs::write(scope.path().join("retired"), b"not a directory").unwrap();
        assert!(RetiredSource::default()
            .detach(&json!({"attempt_id":"a".repeat(64)}), scope.path())
            .is_err());
        assert!(source.exists());
    }
}
