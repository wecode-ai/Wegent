// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::{
    provider_db_path, provider_with_generation, AcpProvider, ANTIGRAVITY_ID, DB_BUSY_TIMEOUT,
};
use super::{billing, provider_db, store_error, stored_provider, AppIpcError, ID};
use rusqlite::Connection;

const CHANGED: &str = "Antigravity billing changed before sending. Please retry.";
const HISTORY: &str =
    "Could not open the original Antigravity conversation with the selected billing method.";

// The task and portable lineage keep their original identity. Only the process
// handling this turn uses the billing profile selected on the device.
pub(in crate::runtime_work::handler) struct Billing {
    selection: (bool, i64),
    pub(in crate::runtime_work::handler) revision: String,
    profiles: Option<(String, String)>,
}

pub(super) fn selection(db: &Connection) -> Result<(bool, i64), AppIpcError> {
    let configured: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM providers WHERE id=?1)",
            [ID],
            |row| row.get(0),
        )
        .map_err(store_error)?;
    if configured {
        billing(db)
    } else {
        Ok((false, 0))
    }
}

fn profile(provider: &AcpProvider) -> Result<String, AppIpcError> {
    match (provider.id.as_str(), provider.profile_directory.as_deref()) {
        (ID, None) => Ok(ID.into()),
        (ANTIGRAVITY_ID, None) => Ok("default".into()),
        (ANTIGRAVITY_ID, Some(name))
            if name.strip_prefix("profile-").is_some_and(|tail| {
                !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_alphanumeric())
            }) =>
        {
            Ok(name.into())
        }
        _ => Err(AppIpcError::new("invalid_provider_binding", HISTORY)),
    }
}

pub(in crate::runtime_work::handler) fn resolve(
    owner: &str,
    revision: &str,
) -> Result<(AcpProvider, String, Billing), AppIpcError> {
    let mut db = provider_db()?;
    let tx = db.transaction().map_err(store_error)?;
    let (original, generation) = provider_with_generation(&tx, owner)?;
    if original.kind != owner || original.revision() != revision {
        return Err(AppIpcError::new(
            "provider_binding_changed",
            "The original Antigravity configuration changed.",
        ));
    }
    let selection = selection(&tx)?;
    let target = if selection.0 { ID } else { ANTIGRAVITY_ID };
    let (provider, generation, profiles) = if target == owner {
        (original, generation, None)
    } else {
        let (active, generation) = provider_with_generation(&tx, target).map_err(|error| {
            if error.code == "provider_unavailable" {
                AppIpcError::new(
                    "billing_unavailable",
                    "Connect the selected billing method in Antigravity settings.",
                )
            } else {
                error
            }
        })?;
        if active.kind != target {
            return Err(AppIpcError::new("invalid_provider_binding", HISTORY));
        }
        let pair = (profile(&original)?, profile(&active)?);
        (active, generation, Some(pair))
    };
    let revision = if profiles.is_some() {
        provider.revision()
    } else {
        revision.to_owned()
    };
    Ok((
        provider,
        generation,
        Billing {
            selection,
            revision,
            profiles,
        },
    ))
}

impl Billing {
    pub(in crate::runtime_work::handler) fn switched(&self) -> bool {
        self.profiles.is_some()
    }

    pub(in crate::runtime_work::handler) async fn check(&self) -> Result<(), &'static str> {
        let expected = self.selection;
        let revision = self.switched().then(|| self.revision.clone());
        tokio::task::spawn_blocking(move || {
            let mut db = Connection::open_with_flags(
                provider_db_path(),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .map_err(|_| CHANGED)?;
            db.busy_timeout(DB_BUSY_TIMEOUT).map_err(|_| CHANGED)?;
            let tx = db.transaction().map_err(|_| CHANGED)?;
            if selection(&tx).map_err(|_| CHANGED)? != expected {
                return Err(CHANGED);
            }
            // The target may have been replaced before its lease was acquired.
            if let Some(revision) = revision {
                let target = if expected.0 { ID } else { ANTIGRAVITY_ID };
                let provider = stored_provider(&tx, target)
                    .map_err(|_| CHANGED)?
                    .ok_or(CHANGED)?;
                if provider.id != target
                    || provider.kind != target
                    || provider.revision() != revision
                {
                    return Err(CHANGED);
                }
            }
            Ok(())
        })
        .await
        .map_err(|_| CHANGED)?
    }

    pub(in crate::runtime_work::handler) async fn share(
        &self,
        session: &str,
        newly_created: bool,
    ) -> Result<(), &'static str> {
        let Some((owner, active)) = self.profiles.clone() else {
            return Ok(());
        };
        let id = uuid::Uuid::parse_str(session).map_err(|_| HISTORY)?;
        if id.to_string() != session {
            return Err(HISTORY);
        }
        tokio::task::spawn_blocking(move || {
            let (source, target) = if newly_created {
                (active, owner)
            } else {
                (owner, active)
            };
            share_history(&source, &target, id).map_err(|_| HISTORY)
        })
        .await
        .map_err(|_| HISTORY)?
    }
}

// agy stores authentication next to conversations. Link just this SQLite file,
// keeping one canonical database (including its WAL) and independent auth state.
#[cfg(target_os = "macos")]
fn share_history(source: &str, target: &str, id: uuid::Uuid) -> std::io::Result<()> {
    use std::{
        fs,
        io::{Error, ErrorKind},
        os::unix::fs::{symlink, MetadataExt},
    };
    let root = super::super::antigravity_profile_root();
    if !fs::symlink_metadata(&root)?.is_dir() {
        return Err(Error::other(HISTORY));
    }
    let root = root.canonicalize()?;
    let path = |profile: &str, create: bool| {
        let mut dir = root.clone();
        for component in [profile, "antigravity-acp", "conversations"] {
            dir.push(component);
            if create && component == "conversations" {
                match fs::create_dir(&dir) {
                    Ok(()) => {}
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e),
                }
            }
            if !fs::symlink_metadata(&dir)?.is_dir() {
                return Err(Error::other(HISTORY));
            }
        }
        Ok(dir.join(format!("{id}.db")))
    };
    let from = path(source, false)?;
    let to = path(target, true)?;
    let meta = fs::symlink_metadata(&from)?;
    if meta.is_symlink() {
        // A side session may have been born under the other billing profile.
        let peer = fs::symlink_metadata(&to)?;
        if fs::read_link(&from)? == to && peer.is_file() && peer.nlink() == 1 {
            return Ok(());
        }
    } else if meta.is_file() && meta.nlink() == 1 {
        match symlink(&from, &to) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::AlreadyExists && fs::read_link(&to)? == from => {
                return Ok(())
            }
            Err(e) => return Err(e),
        }
    }
    Err(Error::other(HISTORY))
}

#[cfg(not(target_os = "macos"))]
fn share_history(_: &str, _: &str, _: uuid::Uuid) -> std::io::Result<()> {
    Err(std::io::Error::other(HISTORY))
}
