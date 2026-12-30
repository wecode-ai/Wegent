//! Local CLI cleanup has its own receipt. Server acknowledgement cannot consume it.
use super::*;
use crate::plugin_account_auth::automation;

pub(super) fn stage(db: &Connection, item: &Intent, generation: &str) -> Result<(), AuthError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS local_cleanup (
            installation INTEGER NOT NULL, slug TEXT NOT NULL, root TEXT NOT NULL,
            revision TEXT NOT NULL UNIQUE, generation TEXT NOT NULL,
            failures INTEGER NOT NULL DEFAULT 0, wave INTEGER NOT NULL DEFAULT 0,
            due INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (installation,slug)
        );
        CREATE INDEX IF NOT EXISTS cleanup_due ON local_cleanup (wave,due);",
    )
    .map_err(|_| STORAGE)?;
    db.execute(
        "INSERT OR REPLACE INTO local_cleanup (installation,slug,root,revision,generation)
         VALUES (?1,?2,?3,?4,?5)",
        params![
            item.id,
            item.slug,
            item.root.to_str().ok_or(STORAGE)?,
            item.revision,
            generation
        ],
    )
    .map_err(|_| STORAGE)?;
    Ok(())
}

pub(in crate::plugin_account_auth) struct Cleanup {
    pub id: u64,
    pub slug: String,
    pub root: PathBuf,
    pub revision: String,
    pub generation: String,
    pub(in crate::plugin_account_auth) failures: u32,
    wave: i64,
    due: i64,
}

pub(in crate::plugin_account_auth) async fn next(
    scope: &AuthorizationScope,
) -> Result<Option<Cleanup>, AuthError> {
    let directory = owner(scope)?;
    authorization::blocking(move || {
        let Some(db) = open(&directory, false)? else {
            return Ok(None);
        };
        // Older databases and devices without an explicit logout have no cleanup queue.
        if !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='local_cleanup')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|_| STORAGE)?
        {
            return Ok(None);
        }
        db.query_row(
            "SELECT installation,slug,root,revision,generation,failures,wave,due
             FROM local_cleanup ORDER BY wave,due LIMIT 1",
            [],
            |row| {
                Ok(Cleanup {
                    id: row.get(0)?,
                    slug: row.get(1)?,
                    root: PathBuf::from(row.get::<_, String>(2)?),
                    revision: row.get(3)?,
                    generation: row.get(4)?,
                    failures: row.get(5)?,
                    wave: row.get(6)?,
                    due: row.get(7)?,
                })
            },
        )
        .optional()
        .map_err(|_| STORAGE)
    })
    .await
}

pub(crate) async fn finish(scope: &AuthorizationScope, revision: String) -> Result<(), AuthError> {
    update(scope, move |db| {
        db.execute("DELETE FROM local_cleanup WHERE revision=?1", [revision])
            .map_err(|_| STORAGE)?;
        Ok(())
    })
    .await
}

impl Cleanup {
    async fn retry(self, scope: &AuthorizationScope, wave: i64) -> Result<(), AuthError> {
        let delay = automation::retry_delay(self.failures.saturating_add(1));
        let due = now_ms() + delay.as_millis() as i64;
        update(scope, move |db| {
            db.execute(
                "UPDATE local_cleanup SET failures=MIN(failures+1,3),wave=?1,due=?2
                       WHERE revision=?3",
                params![wave, due, self.revision],
            )
            .map_err(|_| STORAGE)?;
            Ok(())
        })
        .await
    }

    // A missing package may be a temporary startup condition. Only a loaded
    // manifest can confirm removal or point to the same installation after upgrade.
    async fn installed_root(&self) -> Result<Option<PathBuf>, AuthError> {
        let recorded = self.root.clone();
        let id = self.id;
        authorization::blocking(move || {
            use crate::local::{capabilities, plugin_catalog};
            let path = capabilities::default_manifest_path();
            let unavailable = AuthError("plugin_auth_package_sync_required");
            if !path.is_file() {
                return Err(unavailable);
            }
            let snapshot = capabilities::ManagedCapabilityManifest::new(&path)
                .load_installed_snapshot()
                .map_err(|_| unavailable)?;
            if !snapshot.manifest()["plugins"].is_object() {
                return Err(unavailable);
            }
            let Some(entry) = snapshot.installed_plugin(id).map_err(|_| unavailable)? else {
                return Ok(None);
            };
            // A previous managed package may still be on disk for rollback.
            // Only explicit author or runtime paths can differ from the current store.
            if entry["materialization"] == "author_source"
                || registered_runtime(entry, &crate::agents::wework_codex_home().join("plugins"))
                    .as_ref()
                    == Some(&recorded)
            {
                return Ok(Some(recorded));
            }
            let shared = crate::services::workbench::workbench_root()
                .map_err(|_| unavailable)?
                .join("shared/plugins");
            plugin_catalog::managed_plugin_root(path.parent().ok_or(unavailable)?, &shared, entry)
                .map(Some)
                .map_err(|_| unavailable)
        })
        .await
    }

    async fn replay(&self, scope: &AuthorizationScope) -> Result<(), AuthError> {
        let profile = authorization::Profile::acquire(&self.slug, false).await?;
        scope.ensure_current()?;
        // The foreground command may have completed while we waited for its lease.
        if profile.generation != self.generation {
            return finish(scope, self.revision.clone()).await;
        }
        if !next(scope)
            .await?
            .is_some_and(|item| item.revision == self.revision)
        {
            return Ok(());
        }
        // Never execute a command from the outbox. Resolve the installed package
        // and its declaration again, including after an owner or package change.
        if let Some(root) = self.installed_root().await? {
            let connector = resolve(&root, &self.slug, true, true).await?;
            scope.ensure_current()?;
            if !connector.is_some_and(|connector| connector.id == self.id) {
                return Err(AuthError("plugin_auth_package_sync_required"));
            }
            crate::runtime_work::local_connector_auth::retry_logout(&root, &self.slug, scope)
                .await?;
        }
        finish(scope, self.revision.clone()).await
    }
}

pub(in crate::plugin_account_auth) async fn run(
    scope: &AuthorizationScope,
    logins: &automation::PendingLogins,
) -> Result<(), AuthError> {
    let wave = now_ms();
    loop {
        let Some(job) = next(scope).await? else {
            logins.cleanup_ready.notified().await;
            continue;
        };
        let delay = job.due.saturating_sub(now_ms());
        if job.wave >= wave && delay > 0 {
            tokio::select! {
                _ = logins.cleanup_ready.notified() => {},
                _ = tokio::time::sleep(Duration::from_millis((delay as u64).min(300_000))) => {},
            }
        } else if let Err(error) = job.replay(scope).await {
            crate::logging::log_executor_event(
                "plugin local logout deferred",
                &[("code", error.0.to_owned())],
            );
            job.retry(scope, wave).await?;
        }
    }
}
