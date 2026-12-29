//! The device owns one desired state per authenticated owner, installation and connector.
//! Only public routing IDs are persisted. Credential export stays in the enrollment protocol.
use super::*;
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;
pub(super) mod cleanup;

const STORAGE: AuthError = AuthError("plugin_auth_source_unavailable");
const CANCELLED: AuthError = AuthError("plugin_auth_execution_cancelled");

#[derive(Clone)]
pub(super) struct Intent {
    pub id: u64,
    pub root: PathBuf,
    pub slug: String,
    pub logout: bool,
    pub revision: String,
    pub failures: u32,
    pub wave: i64,
    pub due: i64,
    pub revoke_first: bool,
    pub target: Value,
}

impl Intent {
    pub fn new(connector: &ResolvedConnector<'_>, logout: bool, target: Value) -> Self {
        Self {
            id: connector.id,
            root: connector.root.to_owned(),
            slug: connector.slug.to_owned(),
            logout,
            failures: 0,
            wave: 0,
            due: 0,
            revoke_first: false,
            revision: Uuid::new_v4().to_string(),
            target,
        }
    }

    pub async fn save(
        &self,
        scope: &AuthorizationScope,
        ticket: watch::Receiver<()>,
        profile: Option<String>,
    ) -> Result<(), AuthError> {
        let item = self.clone();
        let epoch = scope.epoch.clone();
        update(scope, move |db| {
            if ticket.has_changed().is_err() {
                return Err(CANCELLED);
            }
            let tx = db.unchecked_transaction().map_err(|_| STORAGE)?;
            tx.execute(
                "INSERT INTO intents (installation, slug, root, revision, logout, pending, account, connection)
                 VALUES (?1,?2,?3,?4,?5,1,?6,?7)
                 ON CONFLICT(installation, slug) DO UPDATE SET
                 root=excluded.root, revision=excluded.revision, logout=excluded.logout,
                 pending=1, account=excluded.account, connection=excluded.connection,
                 failures=0, wave=0, due=0, revoke_first=NOT excluded.logout AND
                     (intents.revoke_first OR (intents.pending AND intents.logout))",
                params![
                    item.id, item.slug, item.root.to_str().ok_or(STORAGE)?, item.revision, item.logout,
                    item.target["account_id"].as_str(), item.target["connection_id"].as_str()
                ],
            ).map_err(|_| STORAGE)?;
            if let Some(generation) = &profile {
                cleanup::stage(&tx, &item, generation)?;
            }
            tx.commit().map_err(|_| STORAGE)?;
            if let Some((logins, revision)) = epoch {
                logins.delivery_changed(revision, item.id, &item.slug);
                if profile.is_some() {
                    logins.cleanup_ready.notify_one();
                }
            }
            Ok(())
        }).await
    }

    // Compare the revision even when a response arrives after an owner or login change.
    pub async fn pin(&self, scope: &AuthorizationScope, payload: &Value) -> Result<(), AuthError> {
        let revision = self.revision.clone();
        let account = payload["account_id"].as_str().map(str::to_owned);
        let connection = payload["connection_id"].as_str().map(str::to_owned);
        update(scope, move |db| {
            let changed = db
                .execute(
                    "UPDATE intents SET account=?1, connection=?2 WHERE revision=?3 AND pending=1",
                    params![account, connection, revision],
                )
                .map_err(|_| STORAGE)?;
            if changed == 1 {
                Ok(())
            } else {
                Err(CANCELLED)
            }
        })
        .await
    }

    pub async fn reschedule(
        &self,
        scope: &AuthorizationScope,
        wave: i64,
        delay: Duration,
    ) -> Result<(), AuthError> {
        let revision = self.revision.clone();
        let due = now_ms() + delay.as_millis() as i64;
        update(scope, move |db| {
            db.execute(
                "UPDATE intents SET failures=MIN(failures+1,3), wave=?1,due=?2 WHERE revision=?3",
                params![wave, due, revision],
            )
            .map_err(|_| STORAGE)?;
            Ok(())
        })
        .await
    }

    pub async fn revoked(&self, scope: &AuthorizationScope) -> Result<(), AuthError> {
        let revision = self.revision.clone();
        update(scope, move |db| {
            if db
                .execute(
                    "UPDATE intents SET revoke_first=0 WHERE revision=?1",
                    [revision],
                )
                .map_err(|_| STORAGE)?
                == 0
            {
                return Err(CANCELLED);
            }
            Ok(())
        })
        .await
    }

    pub async fn finish(&self, scope: &AuthorizationScope) -> Result<(), AuthError> {
        let revision = self.revision.clone();
        update(scope, move |db| {
            db.execute("UPDATE intents SET pending=0 WHERE revision=?1", [revision])
                .map_err(|_| STORAGE)?;
            Ok(())
        })
        .await?;
        if let Some((logins, epoch)) = &scope.epoch {
            logins.delivery_changed(*epoch, self.id, &self.slug);
        }
        Ok(())
    }

    pub async fn current(&self, scope: &AuthorizationScope) -> Result<bool, AuthError> {
        let revision = self.revision.clone();
        let directory = owner(scope)?;
        let scope = scope.clone();
        authorization::blocking(move || {
            scope.ensure_current()?;
            let Some(db) = open(&directory, false)? else {
                return Ok(false);
            };
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM intents WHERE revision=?1 AND pending=1)",
                [revision],
                |r| r.get(0),
            )
            .map_err(|_| STORAGE)
        })
        .await
    }
}

fn owner(scope: &AuthorizationScope) -> Result<PathBuf, AuthError> {
    Ok(authorization::directory(
        scope.home.as_ref().ok_or(CANCELLED)?,
        scope.account.as_ref().ok_or(CANCELLED)?,
    ))
}

fn open(directory: &Path, create: bool) -> Result<Option<Connection>, AuthError> {
    let path = directory.join("local-sync.sqlite3");
    if directory.is_symlink() || path.is_symlink() {
        return Err(STORAGE);
    }
    if !path.try_exists().map_err(|_| STORAGE)? {
        if !create {
            return Ok(None);
        }
        fs::create_dir_all(directory).map_err(|_| STORAGE)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
                .map_err(|_| STORAGE)?;
        }
    }
    let db = Connection::open(path).map_err(|_| STORAGE)?;
    if create {
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS intents (
                 installation INTEGER NOT NULL, slug TEXT NOT NULL, root TEXT NOT NULL,
                 revision TEXT NOT NULL UNIQUE, logout INTEGER NOT NULL, pending INTEGER NOT NULL,
                 account TEXT, connection TEXT, failures INTEGER NOT NULL DEFAULT 0,
                 wave INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
                 revoke_first INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (installation,slug)
             );
             CREATE INDEX IF NOT EXISTS due ON intents (wave,due) WHERE pending=1;
             CREATE INDEX IF NOT EXISTS local_login ON intents (root,slug) WHERE pending=1 AND logout=0;",
        )
        .map_err(|_| STORAGE)?;
    }
    Ok(Some(db))
}

async fn update<T: Send + 'static>(
    scope: &AuthorizationScope,
    work: impl FnOnce(&Connection) -> Result<T, AuthError> + Send + 'static,
) -> Result<T, AuthError> {
    let directory = owner(scope)?;
    let scope = scope.clone();
    authorization::blocking_target(directory.clone(), move || {
        scope.ensure_current()?;
        work(&open(&directory, true)?.ok_or(STORAGE)?)
    })
    .await
}

pub(super) async fn revision(
    scope: &AuthorizationScope,
    id: u64,
    slug: &str,
    registering: bool,
) -> Result<Option<String>, AuthError> {
    if scope.account.is_none() || scope.home.is_none() {
        return Ok(None);
    }
    let directory = owner(scope)?;
    let slug = slug.to_owned();
    authorization::blocking(move || {
        let Some(db) = open(&directory, false)? else {
            return Ok(None);
        };
        let item:Option<(String,bool)>=db.query_row(
            "SELECT revision, pending AND (logout OR revoke_first) FROM intents WHERE installation=?1 AND slug=?2",
            params![id, slug],
            |r| Ok((r.get(0)?,r.get(1)?)),
        ).optional().map_err(|_| STORAGE)?;
        if registering && item.as_ref().is_some_and(|(_,revoking)| *revoking) {
            return Err(AuthError("plugin_auth_revocation_pending"));
        }
        Ok(item.map(|(revision,_)|revision))
    })
    .await
}

pub(super) async fn clear(
    scope: &AuthorizationScope,
    revision: Option<String>,
) -> Result<(), AuthError> {
    let Some(revision) = revision else {
        return Ok(());
    };
    update(scope, move |db| {
        db.execute("DELETE FROM intents WHERE revision=?1", [revision])
            .map_err(|_| STORAGE)?;
        Ok(())
    })
    .await
}

pub(in crate::plugin_account_auth) fn logged_out(
    directory: &Path,
    id: u64,
    slug: &str,
) -> Result<bool, AuthError> {
    Ok(device_state(directory, id, slug)?.revoking)
}

#[derive(Default)]
pub(super) struct DeviceState {
    pub login: Option<bool>,
    pub revoking: bool,
    pub login_pending: bool,
}

fn device_state(directory: &Path, id: u64, slug: &str) -> Result<DeviceState, AuthError> {
    let Some(db) = open(directory, false)? else {
        return Ok(DeviceState::default());
    };
    db.query_row(
        "SELECT NOT logout, logout OR revoke_first, pending AND NOT logout
         FROM intents WHERE installation=?1 AND slug=?2",
        params![id, slug],
        |r| {
            Ok(DeviceState {
                login: Some(r.get(0)?),
                revoking: r.get(1)?,
                login_pending: r.get(2)?,
            })
        },
    )
    .optional()
    .map(Option::unwrap_or_default)
    .map_err(|_| STORAGE)
}

// A cheap prefilter for passive reads. The caller must still validate the
// current installation after probing, since a package path can be reused.
pub(crate) async fn pending_at(root: &Path, slug: &str) -> Result<bool, AuthError> {
    let scope = AuthorizationScope::capture();
    if scope.account.is_none() || scope.home.is_none() {
        return Ok(false);
    }
    let directory = owner(&scope)?;
    let (root, slug) = (root.to_owned(), slug.to_owned());
    authorization::blocking(move || {
        let Some(db) = open(&directory, false)? else {return Ok(false)};
        let pending = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM intents WHERE root=?1 AND slug=?2 AND pending=1 AND logout=0)",
            params![root.to_str().ok_or(STORAGE)?, slug],
            |row| row.get(0),
        ).map_err(|_| STORAGE)?;
        scope.ensure_current()?;
        Ok(pending)
    }).await
}

pub(super) async fn device_login(id: u64, slug: &str) -> Result<DeviceState, AuthError> {
    let scope = AuthorizationScope::capture();
    if scope.account.is_none() || scope.home.is_none() {
        return Ok(DeviceState::default());
    }
    let directory = owner(&scope)?;
    let slug = slug.to_owned();
    authorization::blocking(move || {
        scope.ensure_current()?;
        device_state(&directory, id, &slug)
    })
    .await
}

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

// Stream the due index only until the first unreserved intent; releases wake the worker.
// A new process or reconnect advances the wave, waking old retries without a table update.
pub(super) async fn next(
    scope: &AuthorizationScope,
    excluded: Vec<(PathBuf, String)>,
) -> Result<Option<Intent>, AuthError> {
    let directory = owner(scope)?;
    let scope = scope.clone();
    authorization::blocking(move || {
        scope.ensure_current()?;
        let Some(db) = open(&directory, false)? else {
            return Ok(None);
        };
        let mut args = Vec::with_capacity(excluded.len() * 2);
        for (root, slug) in &excluded {
            args.push(root.to_str().ok_or(STORAGE)?);
            args.push(slug.as_str());
        }
        let filter = if excluded.is_empty() {
            String::new()
        } else {
            format!(
                "AND (root,slug) NOT IN (VALUES {})",
                vec!["(?,?)"; excluded.len()].join(",")
            )
        };
        db.query_row(
            &format!(
                "SELECT installation, slug, root, revision, logout, account, connection,
                        failures, wave, due, revoke_first
                   FROM intents WHERE pending=1 {filter} ORDER BY wave,due LIMIT 1"
            ),
            rusqlite::params_from_iter(args),
            |row| {
                let account: Option<String> = row.get(5)?;
                let connection: Option<String> = row.get(6)?;
                Ok(Intent {
                    id: row.get(0)?,
                    slug: row.get(1)?,
                    root: PathBuf::from(row.get::<_, String>(2)?),
                    revision: row.get(3)?,
                    logout: row.get(4)?,
                    failures: row.get(7)?,
                    wave: row.get(8)?,
                    due: row.get(9)?,
                    revoke_first: row.get(10)?,
                    target: json!({"account_id": account, "connection_id": connection}),
                })
            },
        )
        .optional()
        .map_err(|_| STORAGE)
    })
    .await
}
