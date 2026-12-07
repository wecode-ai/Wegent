// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::collections::BTreeSet;

const MAX_MANIFEST_READS: usize = 4;

struct ManifestReads {
    slots: Arc<Semaphore>,
    sources: Mutex<BTreeSet<PathBuf>>,
}

impl ManifestReads {
    fn new(limit: usize) -> Self {
        Self {
            slots: Arc::new(Semaphore::new(limit)),
            sources: Mutex::new(BTreeSet::new()),
        }
    }
}

struct ActiveRead {
    reads: Arc<ManifestReads>,
    source: PathBuf,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl ActiveRead {
    fn begin(
        reads: Arc<ManifestReads>,
        source: PathBuf,
        permit: tokio::sync::OwnedSemaphorePermit,
    ) -> Result<Self, AppIpcError> {
        if !reads.sources.lock().unwrap().insert(source.clone()) {
            return Err(AppIpcError::new(
                "marketplace_manifest_busy",
                "This marketplace manifest is still being read. Wait before retrying installation.",
            ));
        }
        Ok(Self {
            reads,
            source,
            _permit: permit,
        })
    }
}

impl Drop for ActiveRead {
    fn drop(&mut self) {
        self.reads.sources.lock().unwrap().remove(&self.source);
    }
}

pub(super) async fn read_install_marketplace_name(path: PathBuf) -> Result<String, AppIpcError> {
    static READS: OnceLock<Arc<ManifestReads>> = OnceLock::new();
    let reads = READS
        .get_or_init(|| Arc::new(ManifestReads::new(MAX_MANIFEST_READS)))
        .clone();
    read_with_slots(reads, path.clone(), move || {
        crate::local::plugin_catalog::read_marketplace_manifest_name(&path)
    })
    .await
}

async fn read_with_slots(
    reads: Arc<ManifestReads>,
    source: PathBuf,
    read: impl FnOnce() -> Result<String, String> + Send + 'static,
) -> Result<String, AppIpcError> {
    let work = async {
        let permit = reads
            .slots
            .clone()
            .acquire_owned()
            .await
            .map_err(marketplace_management_error)?;
        let active = ActiveRead::begin(reads, source, permit)?;
        tokio::task::spawn_blocking(move || {
            // A timed-out caller cannot release the slot of a still-running filesystem read.
            let _active = active;
            read()
        })
        .await
        .map_err(marketplace_management_error)?
        .map_err(marketplace_management_error)
    };
    tokio::time::timeout(MARKETPLACE_MANIFEST_TIMEOUT, work)
        .await
        .map_err(|_| {
            AppIpcError::new(
                "marketplace_manifest_timeout",
                "Reading the marketplace manifest timed out. Retry the installation.",
            )
        })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn started_read_keeps_its_slot_after_timeout_and_recovers_when_released() {
        let reads = Arc::new(ManifestReads::new(1));
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let first_reads = reads.clone();
        let first = tokio::spawn(read_with_slots(
            first_reads,
            PathBuf::from("stalled"),
            move || {
                started.send(()).unwrap();
                release_rx.recv().unwrap();
                Ok("first".into())
            },
        ));
        started_rx.await.unwrap();
        tokio::time::pause();
        tokio::time::advance(MARKETPLACE_MANIFEST_TIMEOUT + Duration::from_millis(1)).await;
        assert_eq!(
            first.await.unwrap().unwrap_err().code,
            "marketplace_manifest_timeout"
        );
        assert_eq!(reads.slots.available_permits(), 0);
        assert_eq!(reads.sources.lock().unwrap().len(), 1);

        let retry = read_with_slots(reads.clone(), PathBuf::from("other"), || {
            panic!("A read exceeded the global capacity")
        });
        let mut retry = std::pin::pin!(retry);
        assert!(futures_util::poll!(&mut retry).is_pending());
        tokio::time::advance(MARKETPLACE_MANIFEST_TIMEOUT + Duration::from_millis(1)).await;
        assert_eq!(
            retry.await.unwrap_err().code,
            "marketplace_manifest_timeout"
        );
        assert_eq!(reads.slots.available_permits(), 0);
        assert_eq!(reads.sources.lock().unwrap().len(), 1);

        release.send(()).unwrap();
        tokio::time::resume();
        assert_eq!(
            read_with_slots(reads.clone(), PathBuf::from("healthy"), || Ok(
                "healthy".into()
            ))
            .await
            .unwrap(),
            "healthy"
        );
        assert_eq!(reads.slots.available_permits(), 1);
        assert!(reads.sources.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn stalled_source_does_not_block_healthy_reads_or_launch_duplicate_workers() {
        let reads = Arc::new(ManifestReads::new(MAX_MANIFEST_READS));
        let source = PathBuf::from("stalled");
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let first = tokio::spawn(read_with_slots(reads.clone(), source.clone(), move || {
            started.send(()).unwrap();
            release_rx.recv().unwrap();
            Ok("released".into())
        }));
        started_rx.await.unwrap();
        tokio::time::pause();
        tokio::time::advance(MARKETPLACE_MANIFEST_TIMEOUT + Duration::from_millis(1)).await;
        assert_eq!(
            first.await.unwrap().unwrap_err().code,
            "marketplace_manifest_timeout"
        );
        tokio::time::resume();

        assert_eq!(
            read_with_slots(reads.clone(), source.clone(), || panic!(
                "A stalled source was read twice"
            ))
            .await
            .unwrap_err()
            .code,
            "marketplace_manifest_busy"
        );
        let root = tempfile::tempdir().unwrap();
        let healthy = root.path().join("marketplace.json");
        fs::write(&healthy, r#"{"name":"healthy","plugins":[]}"#).unwrap();
        assert_eq!(
            read_with_slots(reads.clone(), healthy.clone(), move || {
                crate::local::plugin_catalog::read_marketplace_manifest_name(&healthy)
            })
            .await
            .unwrap(),
            "healthy"
        );
        assert_eq!(reads.slots.available_permits(), MAX_MANIFEST_READS - 1);
        assert_eq!(
            *reads.sources.lock().unwrap(),
            BTreeSet::from([source.clone()])
        );

        release.send(()).unwrap();
        tokio::time::timeout(MARKETPLACE_MANIFEST_TIMEOUT, async {
            while reads.slots.available_permits() != MAX_MANIFEST_READS {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("The released worker must relinquish its permit and source");
        assert!(reads.sources.lock().unwrap().is_empty());
        assert_eq!(
            read_with_slots(reads.clone(), source, || Ok("recovered".into()))
                .await
                .unwrap(),
            "recovered"
        );
        assert_eq!(reads.slots.available_permits(), MAX_MANIFEST_READS);
        assert!(reads.sources.lock().unwrap().is_empty());
    }
}
