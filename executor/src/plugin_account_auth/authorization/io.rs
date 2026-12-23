//! Bounded disk work and reserved cancellation cleanup for authorization attempts.
use super::{cancel_at, AuthError, AuthorizationScope};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{mpsc, Arc, Mutex, OnceLock, Weak},
};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};

const DISK_CONCURRENCY: usize = 4;
const CLEANUP_CAPACITY: usize = 64;

type Targets = Mutex<BTreeMap<PathBuf, Weak<Target>>>;

fn targets() -> &'static Targets {
    static TARGETS: OnceLock<Targets> = OnceLock::new();
    TARGETS.get_or_init(Default::default)
}

struct Target {
    path: PathBuf,
    gate: Arc<AsyncMutex<()>>,
}

impl Drop for Target {
    fn drop(&mut self) {
        if let Ok(mut entries) = targets().lock() {
            if entries
                .get(&self.path)
                .is_some_and(|entry| std::ptr::eq(entry.as_ptr(), self))
            {
                entries.remove(&self.path);
            }
        }
    }
}

pub(super) struct TargetLease {
    // Release the mutex before releasing the registry identity.
    _guard: OwnedMutexGuard<()>,
    _target: Arc<Target>,
}

pub(super) async fn target(path: PathBuf) -> Result<TargetLease, AuthError> {
    let target = {
        let mut entries = targets()
            .lock()
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        if let Some(target) = entries.get(&path).and_then(Weak::upgrade) {
            target
        } else {
            let target = Arc::new(Target {
                path: path.clone(),
                gate: Arc::new(AsyncMutex::new(())),
            });
            entries.insert(path, Arc::downgrade(&target));
            target
        }
    };
    let guard = target.gate.clone().lock_owned().await;
    Ok(TargetLease {
        _guard: guard,
        _target: target,
    })
}

/// Same-target waiters do not consume shared disk capacity. The worker owns
/// both admissions until its real work ends, including caller cancellation.
pub(crate) async fn blocking_target<T, F>(path: PathBuf, work: F) -> Result<T, AuthError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AuthError> + Send + 'static,
{
    let scope = AuthorizationScope::capture();
    let lease = target(path).await?;
    run(workers().clone(), scope, move || {
        let _lease = lease;
        work()
    })
    .await
}

fn workers() -> &'static Arc<Semaphore> {
    static WORKERS: OnceLock<Arc<Semaphore>> = OnceLock::new();
    WORKERS.get_or_init(|| Arc::new(Semaphore::new(DISK_CONCURRENCY)))
}

/// Admission stays with the worker if its asynchronous caller is cancelled.
pub(crate) async fn blocking<T, F>(work: F) -> Result<T, AuthError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AuthError> + Send + 'static,
{
    let scope = AuthorizationScope::capture();
    run(workers().clone(), scope, work).await
}

async fn run<T, F>(
    workers: Arc<Semaphore>,
    scope: AuthorizationScope,
    work: F,
) -> Result<T, AuthError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AuthError> + Send + 'static,
{
    let permit = workers
        .acquire_owned()
        .await
        .map_err(|_| AuthError("plugin_auth_execution_cancelled"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        scope.ensure_current()?;
        work()
    })
    .await
    .map_err(|_| AuthError("plugin_auth_source_unavailable"))?
}

struct Cleanup {
    path: PathBuf,
    directory: PathBuf,
    context: Value,
    _admission: OwnedSemaphorePermit,
}

struct Cleaner {
    sender: mpsc::SyncSender<Cleanup>,
    slots: Arc<Semaphore>,
}

fn cleaner() -> Result<&'static Cleaner, AuthError> {
    static CLEANER: OnceLock<Result<Cleaner, AuthError>> = OnceLock::new();
    CLEANER
        .get_or_init(|| {
            let (sender, receiver) = mpsc::sync_channel::<Cleanup>(CLEANUP_CAPACITY);
            std::thread::Builder::new()
                .name("plugin-auth-cleanup".into())
                .spawn(move || {
                    for cleanup in receiver {
                        if let Err(error) =
                            cancel_at(&cleanup.path, &cleanup.directory, &cleanup.context)
                        {
                            crate::logging::log_executor_event(
                                "plugin authorization cleanup deferred",
                                &[("code", error.0.to_owned())],
                            );
                        }
                    }
                })
                .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
            Ok(Cleaner {
                sender,
                slots: Arc::new(Semaphore::new(CLEANUP_CAPACITY)),
            })
        })
        .as_ref()
        .map_err(|error| *error)
}

pub(crate) struct CleanupPermit {
    admission: OwnedSemaphorePermit,
    sender: mpsc::SyncSender<Cleanup>,
}

pub(crate) async fn reserve_cleanup() -> Result<CleanupPermit, AuthError> {
    let cleaner = cleaner()?;
    let admission = cleaner
        .slots
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AuthError("plugin_auth_execution_cancelled"))?;
    Ok(CleanupPermit {
        admission,
        sender: cleaner.sender.clone(),
    })
}

impl CleanupPermit {
    pub(super) fn submit(self, path: PathBuf, directory: PathBuf, context: Value) {
        // Every active attempt reserves one slot before creation. A submitted job
        // retains that slot until cleanup ends, so this send cannot fill the queue.
        let result = self.sender.try_send(Cleanup {
            path,
            directory,
            context,
            _admission: self.admission,
        });
        debug_assert!(result.is_ok(), "reserved authorization cleanup admission");
        if result.is_err() {
            crate::logging::log_executor_event("plugin authorization cleanup unavailable", &[]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_call_retains_disk_admission_until_worker_finishes() {
        let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
        let workers = Arc::new(Semaphore::new(1));
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, blocked) = mpsc::channel();
        let slots = workers.clone();
        let task = tokio::spawn(run(slots, AuthorizationScope::capture(), move || {
            started.send(()).unwrap();
            blocked
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(())
        }));
        ready.await.unwrap();
        task.abort();
        let _ = task.await;
        let retained = workers.clone().try_acquire_owned().is_err();
        release.send(()).unwrap();
        let permit =
            tokio::time::timeout(std::time::Duration::from_secs(1), workers.acquire_owned())
                .await
                .unwrap()
                .unwrap();
        assert!(
            retained,
            "caller cancellation must not admit another disk worker"
        );
        drop(permit);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_target_caller_retains_the_gate_until_disk_work_finishes() {
        let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
        let path = PathBuf::from("cancelled-target-admission");
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, blocked) = mpsc::channel();
        let task = tokio::spawn(blocking_target(path.clone(), move || {
            started.send(()).unwrap();
            blocked
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(())
        }));
        ready.await.unwrap();
        task.abort();
        let _ = task.await;
        let queued = {
            targets()
                .lock()
                .unwrap()
                .get(&path)
                .unwrap()
                .upgrade()
                .unwrap()
        };
        assert!(queued.gate.clone().try_lock_owned().is_err());
        release.send(()).unwrap();
        let lease = tokio::time::timeout(std::time::Duration::from_secs(1), target(path))
            .await
            .unwrap()
            .unwrap();
        drop(lease);
        drop(queued);
    }

    #[tokio::test]
    async fn reserved_cleanup_admission_covers_active_queued_and_running_jobs() {
        let (sender, receiver) = mpsc::sync_channel(2);
        let slots = Arc::new(Semaphore::new(2));
        let first = CleanupPermit {
            admission: slots.clone().acquire_owned().await.unwrap(),
            sender: sender.clone(),
        };
        let second = CleanupPermit {
            admission: slots.clone().acquire_owned().await.unwrap(),
            sender,
        };
        first.submit(PathBuf::new(), PathBuf::new(), Value::Null);
        second.submit(PathBuf::new(), PathBuf::new(), Value::Null);
        assert!(slots.clone().try_acquire_owned().is_err());
        let running = receiver.try_recv().unwrap();
        assert!(slots.clone().try_acquire_owned().is_err());
        drop(running);
        assert_eq!(slots.available_permits(), 1);
        drop(receiver.try_recv().unwrap());
        assert_eq!(slots.available_permits(), 2);
    }
}
