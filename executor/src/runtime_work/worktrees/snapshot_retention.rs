// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use super::*;

const ORPHAN_SNAPSHOT_RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);

pub(super) fn observe_orphaned_snapshot(
    record: &mut ManagedWorktree,
    linked: bool,
    now: i64,
    unlinked_at: Option<i64>,
) {
    if linked || snapshot_identity(record).is_none() {
        record.snapshot_orphaned_since = None;
    } else {
        let since = record.snapshot_orphaned_since.get_or_insert(now);
        if let Some(unlinked_at) = unlinked_at {
            *since = (*since).max(unlinked_at);
        }
    }
}

pub(super) fn plan_expirations(
    listed: &[(ManagedWorktree, Vec<RuntimeTaskLink>)],
    now: i64,
) -> WorktreePrunePlan {
    let mut plan = WorktreePrunePlan::default();
    for (record, _) in listed {
        let Some(expiration) = expiration_at(record) else {
            continue;
        };
        if expiration <= now {
            plan.candidates.push(WorktreePruneCandidate {
                record: record.clone(),
                target: WorktreePruneTarget::ExpiredSnapshot,
            });
        } else {
            let remaining = Duration::from_millis(expiration.saturating_sub(now) as u64);
            plan.next_snapshot_expiration = Some(
                plan.next_snapshot_expiration
                    .map_or(remaining, |current| current.min(remaining)),
            );
        }
    }
    plan
}

fn expiration_at(record: &ManagedWorktree) -> Option<i64> {
    record
        .snapshot_orphaned_since
        .map(|since| since.saturating_add(ORPHAN_SNAPSHOT_RETENTION.as_millis() as i64))
}

fn snapshot_identity(record: &ManagedWorktree) -> Option<(&str, &str, &str)> {
    if record.state != STATE_RESTORABLE
        || record.permanent
        || record.pending_snapshot.is_some()
        || record.retired_checkout.is_some()
    {
        return None;
    }
    let reference = record.snapshot_ref.as_deref()?;
    let hash = reference.strip_prefix(SNAPSHOT_REF_PREFIX)?;
    if hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some((
        record.git_common_dir.as_deref()?,
        reference,
        record.snapshot_commit.as_deref()?,
    ))
}

impl WorktreeManager {
    pub(super) fn expire_orphaned_snapshot(
        &self,
        candidate: &ManagedWorktree,
        store: &RuntimeWorkStore,
        next_expiration: &mut Option<Duration>,
    ) -> Result<Option<ManagedWorktree>, String> {
        let path = Path::new(&candidate.path);
        let worktree_lock = self.worktree_lock(path)?;
        let _worktree_guard = worktree_lock
            .lock()
            .map_err(|_| "Worktree operation lock is unavailable".to_owned())?;
        let Some(mut removed) = self.snapshot_to_expire(candidate)? else {
            return Ok(None);
        };
        let Some((common_dir, reference, commit)) = snapshot_identity(&removed) else {
            return Ok(None);
        };
        let mut newer_unlink = None;
        let deleted = store.with_reclaimable_worktree(
            &removed.worktree_id,
            &removed.path,
            false,
            |unlinked_at| {
                if unlinked_at > removed.snapshot_orphaned_since {
                    newer_unlink = unlinked_at;
                    return Ok(false);
                }
                delete_unchanged_snapshot_ref(Path::new(common_dir), reference, commit)
            },
        )?;
        if let Some(unlinked_at) = newer_unlink {
            removed.snapshot_orphaned_since = Some(unlinked_at);
            let expiration = expiration_at(&removed).expect("updated orphan deadline");
            let remaining =
                Duration::from_millis(expiration.saturating_sub(now_ms()).max(0) as u64);
            *next_expiration =
                Some(next_expiration.map_or(remaining, |current| current.min(remaining)));
            self.save_worktree_cleanup_record(&removed, true)?;
        }
        if deleted != Some(true) {
            return Ok(None);
        }

        removed.state = STATE_DELETED.to_owned();
        removed.updated_at = now_ms();
        removed.snapshot_ref = None;
        removed.snapshot_commit = None;
        removed.snapshot_at = None;
        removed.snapshot_orphaned_since = None;
        self.save_worktree_cleanup_record(&removed, false)?;
        Ok(Some(removed))
    }

    fn snapshot_to_expire(
        &self,
        candidate: &ManagedWorktree,
    ) -> Result<Option<ManagedWorktree>, String> {
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let state = self.load();
        let path = Path::new(&candidate.path);
        let Some(current) = state.records.get(&normalized_path_key(path)) else {
            return Ok(None);
        };
        if !state.settings.auto_cleanup_enabled
            || snapshot_identity(current) != snapshot_identity(candidate)
            || current.snapshot_orphaned_since != candidate.snapshot_orphaned_since
            || !expiration_at(current).is_some_and(|expiration| expiration <= now_ms())
            || path.try_exists().map_err(|error| error.to_string())?
        {
            return Ok(None);
        }
        ensure_managed_path(path, &state.known_roots)?;
        Ok(Some(current.clone()))
    }
}

fn delete_unchanged_snapshot_ref(
    common_dir: &Path,
    reference: &str,
    commit: &str,
) -> Result<bool, String> {
    let deleted = git_common_dir_command(common_dir)
        .args(["update-ref", "--no-deref", "-d", reference, commit])
        .output()
        .map_err(|error| error.to_string())?;
    if !deleted.status.success() {
        // If an earlier sweep deleted the ref but could not save the registry,
        // finish that cleanup without deleting a replacement ref.
        let current = git_common_dir_command(common_dir)
            .args(["rev-parse", "--verify", "--quiet", reference])
            .output()
            .map_err(|error| error.to_string())?;
        if current.status.success() && String::from_utf8_lossy(&current.stdout).trim() != commit {
            return Ok(false);
        }
        if current.status.code() != Some(1) {
            command_result(deleted)?;
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use crate::runtime_work::store::workspace_task_key;
    use serde_json::Value;

    use super::*;

    #[test]
    fn worktree_snapshot_expires_only_after_seven_days_without_tasks() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        super::super::tests::initialize_repository(&source);
        let state_path = root.path().join("runtime-work/worktrees.json");
        let store = RuntimeWorkStore::new(root.path().join("runtime-work/index.json"));
        let manager = WorktreeManager::new(state_path.clone());
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: root.path().join("managed").to_str().map(str::to_owned),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let worktree = manager.prepare(&source, "orphan", None, false).unwrap();
        let path = Path::new(&worktree.path);
        fs::write(path.join("tracked.txt"), "local changes\n").unwrap();
        let snapshot = manager.delete(path, true).unwrap();
        let reference = snapshot.snapshot_ref.as_deref().unwrap();
        assert!(git_ref_exists(&source, reference).unwrap());

        // Old records get a full recovery window starting at first observation.
        let plan = manager
            .prune_candidates(&[], true, &HashMap::new())
            .unwrap();
        assert!(plan.candidates.is_empty());
        assert_eq!(
            plan.next_snapshot_expiration,
            Some(ORPHAN_SNAPSHOT_RETENTION)
        );

        let manager = WorktreeManager::new(state_path);
        let key = normalized_path_key(path);
        let age_snapshot = || {
            let mut state = manager.load();
            state.records.get_mut(&key).unwrap().snapshot_orphaned_since =
                Some(now_ms() - ORPHAN_SNAPSHOT_RETENTION.as_millis() as i64);
            manager.save(&state).unwrap();
        };
        age_snapshot();
        let due = manager
            .prune_candidates(&[], true, &HashMap::new())
            .unwrap()
            .candidates
            .pop()
            .unwrap();
        let linked = RuntimeTaskLink::new_pending(
            "linked-after-scan".to_owned(),
            snapshot.path.clone(),
            "Recovered link".to_owned(),
        );
        store.upsert_task(linked);
        assert!(manager
            .delete_prune_candidate(&due, &store, &mut None)
            .unwrap()
            .is_none());
        assert!(git_ref_exists(&source, reference).unwrap());
        assert!(manager.prune(&store).unwrap().is_empty());
        assert!(manager.load().records[&key]
            .snapshot_orphaned_since
            .is_none());

        age_snapshot();
        store.delete_task("linked-after-scan");
        assert!(manager.prune(&store).unwrap().is_empty());
        assert!(git_ref_exists(&source, reference).unwrap());

        age_snapshot();
        let mut by_id = RuntimeTaskLink::new_pending(
            worktree.worktree_id.clone(),
            source.display().to_string(),
            "Same worktree ID".to_owned(),
        );
        by_id.status = "archived".to_owned();
        store.upsert_task(by_id);
        store.delete_task(&worktree.worktree_id);
        assert!(manager.prune(&store).unwrap().is_empty());
        assert!(git_ref_exists(&source, reference).unwrap());
        age_snapshot();
        let index = fs::read(store.index_path()).unwrap();
        fs::write(store.index_path(), "invalid index").unwrap();
        assert!(manager.prune(&store).is_err());
        assert!(git_ref_exists(&source, reference).unwrap());
        let mut index: Value = serde_json::from_slice(&index).unwrap();
        index["workspace_last_unlinked"][workspace_task_key(&snapshot.path)] = Value::from(1);
        index["workspace_last_unlinked"][format!("\0{}", worktree.worktree_id)] = Value::from(1);
        fs::write(store.index_path(), serde_json::to_vec(&index).unwrap()).unwrap();
        let store = RuntimeWorkStore::new(store.index_path().to_path_buf());
        let common_dir = Path::new(snapshot.git_common_dir.as_deref().unwrap());
        let original = snapshot.snapshot_commit.as_deref().unwrap();
        git_output(&source, &["update-ref", reference, "HEAD"], None).unwrap();
        assert!(!delete_unchanged_snapshot_ref(common_dir, reference, original).unwrap());
        git_output(&source, &["update-ref", reference, original], None).unwrap();
        let removed = manager.prune(&store).unwrap();
        assert_eq!(removed.len(), 1);
        assert!(!git_ref_exists(&source, reference).unwrap());
        assert!(!manager.load().records.contains_key(&key));
    }
}
