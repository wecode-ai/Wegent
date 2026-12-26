// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Desktop-owned scratch data. Never walk repositories or user-selected workspace roots.
use crate::logging::log_executor_event;
use std::{
    fs::{self, File},
    io::{self, Read},
    path::Path,
    time::{Duration, SystemTime},
};
use wegent_runtime_config::paths::{executor_home, wework_codex_home};

const DAY: Duration = Duration::from_secs(86400);

pub(super) async fn maintain_desktop_home() {
    tokio::time::sleep(Duration::from_secs(60)).await;
    loop {
        if let Err(error) = tokio::task::spawn_blocking(clean_scratch).await {
            report(error);
        }
        if let Err(error) = clean_builds().await {
            report(error);
        }
        crate::local::plugin_recovery::default_plugin_store()
            .compact_retained_plugin_cache()
            .await;
        tokio::time::sleep(DAY).await;
    }
}

fn report(error: impl std::fmt::Display) {
    log_executor_event(
        "desktop scratch cleanup deferred",
        &[("error", error.to_string())],
    );
}

fn clean_scratch() {
    let cutoff = SystemTime::now() - 14 * DAY;

    let home = executor_home();
    if real_dir(&home) {
        clean_runtime(&home.join("runtime-work"), cutoff);
        let codex = wework_codex_home();
        if codex == home.join("codex") && real_dir(&codex) {
            clean_clones(&codex.join(".tmp"), cutoff);
        }
    }
}

async fn clean_builds() -> io::Result<()> {
    let Some(home) = wegent_runtime_config::home::configured_home_dir() else {
        return Ok(());
    };
    let root = home.join(".wegent/workspace");
    if root != crate::workspace_paths::workspace_root() {
        return Ok(());
    }
    let mut entries = tokio::fs::read_dir(&root).await?;
    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        if !entry
            .file_name()
            .to_str()
            .and_then(|name| name.rsplit_once('.'))
            .is_some_and(|(prefix, id)| !prefix.is_empty() && random_suffix(id))
        {
            continue;
        }
        tokio::task::spawn_blocking(move || {
            if path.ancestors().take(3).all(real_dir) {
                if let Err(error) = clean_build_scratch(&path, SystemTime::now() - 14 * DAY) {
                    report(error);
                }
            }
        })
        .await?;
    }
    Ok(())
}

// Only accept a single explicitly tagged Cargo cache alongside build logs.
// Unknown siblings (including nested repositories and source trees) disqualify it.
fn clean_build_scratch(path: &Path, cutoff: SystemTime) -> io::Result<()> {
    let mut cache = None;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Ok(());
        };
        if kind.is_file() && name.ends_with(".log") {
            continue;
        }
        if cache.is_some() || !kind.is_dir() || !(name == "target" || name.ends_with("-target")) {
            return Ok(());
        }
        cache = Some(entry.path());
    }
    if let Some(target) = cache {
        clean_cargo_cache(&target, cutoff)?;
    }
    Ok(())
}

fn clean_runtime(runtime: &Path, cutoff: SystemTime) {
    visit(runtime, |path, name| {
        if name
            .strip_prefix(".turn-queue.json.")
            .and_then(|s| s.strip_suffix(".tmp"))
            .is_some_and(|id| {
                id.split('.').count() == 3 && id.split('.').all(|n| n.parse::<u64>().is_ok())
            })
        {
            let meta = fs::symlink_metadata(path)?;
            if meta.is_file() && meta.len() == 0 && meta.modified()? < cutoff {
                fs::remove_file(path)?;
            }
        }
        Ok(())
    });
    if real_dir(runtime) {
        visit(&runtime.join("transcript-restore"), |path, name| {
            if uuid::Uuid::parse_str(name)
                .is_ok_and(|id| id.get_version_num() == 4 && id.to_string() == name)
                && real_dir(path)
                && real_dir(&path.join("workspace"))
                && path.metadata()?.modified()? < cutoff
            {
                fs::remove_dir_all(path)?;
            }
            Ok(())
        });
    }
}

fn clean_clones(tmp: &Path, cutoff: SystemTime) {
    visit(tmp, |path, name| {
        if ["git-", "plugins-clone-"]
            .iter()
            .any(|prefix| name.strip_prefix(prefix).is_some_and(random_suffix))
            && real_dir(path)
            && path.metadata()?.modified()? < cutoff
        {
            fs::remove_dir_all(path)?;
        }
        Ok(())
    });
    if real_dir(tmp) {
        visit(&tmp.join("marketplaces"), |path, name| {
            if name
                .strip_prefix("marketplace-backup-")
                .is_some_and(random_suffix)
                && real_dir(path)
                && real_dir(&path.join("root"))
                && real_dir(&path.join("root/.git"))
                && path.metadata()?.modified()? < cutoff
            {
                fs::remove_dir_all(path)?;
            }
            Ok(())
        });
    }
}

fn random_suffix(id: &str) -> bool {
    id.len() == 6 && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

fn visit(root: &Path, action: impl Fn(&Path, &str) -> io::Result<()>) {
    if !real_dir(root) {
        return;
    }
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) => return report(error),
    };
    for entry in entries {
        let result = entry.and_then(|e| match e.file_name().to_str() {
            Some(name) => action(&e.path(), name),
            None => Ok(()),
        });
        if let Err(error) = result {
            if error.kind() != io::ErrorKind::NotFound {
                report(error);
            }
        }
    }
}

struct CargoCacheLock(File);

impl Drop for CargoCacheLock {
    fn drop(&mut self) {
        // A concurrent fork can retain the open file description until exec.
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

fn clean_cargo_cache(target: &Path, cutoff: SystemTime) -> io::Result<()> {
    const TAG: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";
    if !real_dir(target) {
        return Ok(());
    }
    let tag = target.join("CACHEDIR.TAG");
    let info = fs::symlink_metadata(target.join(".rustc_info.json"))?;
    if !info.is_file() || info.modified()? >= cutoff || !fs::symlink_metadata(&tag)?.is_file() {
        return Ok(());
    }
    let mut signature = [0; TAG.len()];
    File::open(tag)?.read_exact(&mut signature)?;
    if signature != TAG {
        return Ok(());
    }
    let mut locks = Vec::new();
    for entry in fs::read_dir(target)? {
        let entry = entry?;
        if entry.metadata()?.modified()? >= cutoff {
            return Ok(());
        }
        match entry.file_name().to_str() {
            Some("CACHEDIR.TAG" | ".rustc_info.json" | "tmp") => continue,
            Some("debug" | "release") if entry.file_type()?.is_dir() => {}
            _ => return Ok(()),
        }
        for name in [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"] {
            let lock = entry.path().join(name);
            if name != ".cargo-lock" && !lock.try_exists()? {
                continue;
            }
            let metadata = fs::symlink_metadata(&lock)?;
            if !metadata.is_file() || metadata.modified()? >= cutoff {
                return Ok(());
            }
            let file = File::open(lock)?;
            if fs2::FileExt::try_lock_exclusive(&file).is_err() {
                return Ok(());
            }
            locks.push(CargoCacheLock(file));
        }
    }
    if !locks.is_empty() {
        let trash = tempfile::tempdir_in(target.parent().unwrap())?;
        fs::rename(target, trash.path().join("cache"))?;
        drop(locks);
        trash.close()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_expired_unlocked_cargo_caches_are_removed() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        fs::create_dir_all(target.join("debug")).unwrap();
        fs::write(target.join(".rustc_info.json"), "{}").unwrap();
        let tag = target.join("CACHEDIR.TAG");
        fs::write(&tag, "x".repeat(64)).unwrap();
        File::create(target.join("debug/.cargo-lock")).unwrap();
        let lock = File::create(target.join("debug/.cargo-build-lock")).unwrap();
        let cutoff = SystemTime::now() + DAY;
        clean_cargo_cache(&target, cutoff).unwrap();
        assert!(target.exists());
        fs::write(tag, "Signature: 8a477f597d28d172789f06886806bc55\n").unwrap();
        clean_cargo_cache(&target, SystemTime::now() - DAY).unwrap();
        assert!(target.exists());
        fs2::FileExt::lock_exclusive(&lock).unwrap();
        clean_cargo_cache(&target, cutoff).unwrap();
        assert!(target.exists());
        // A concurrent fork can retain the file description until exec.
        fs2::FileExt::unlock(&lock).unwrap();
        drop(lock);
        let source = root.path().join("crate");
        fs::create_dir(&source).unwrap();
        clean_build_scratch(root.path(), cutoff).unwrap();
        assert!(target.exists());
        fs::remove_dir(source).unwrap();
        clean_build_scratch(root.path(), cutoff).unwrap();
        assert!(!target.exists());
    }

    #[test]
    fn scratch_cleanup_preserves_real_queues_and_active_marketplaces() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let queue = root.join(".turn-queue.json.1.2.3.tmp");
        let empty = root.join(".turn-queue.json.4.5.6.tmp");
        fs::write(&queue, "pending").unwrap();
        File::create(&empty).unwrap();
        let active = root.join("marketplaces/active/root/.git");
        let backup = root.join("marketplaces/marketplace-backup-abc123/root/.git");
        fs::create_dir_all(&active).unwrap();
        fs::create_dir_all(&backup).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&active, root.join("git-abcdef")).unwrap();
        clean_clones(root, SystemTime::now() - DAY);
        assert!(backup.exists());
        clean_runtime(root, SystemTime::now() + DAY);
        clean_clones(root, SystemTime::now() + DAY);
        assert!(active.exists() && queue.exists());
        #[cfg(unix)]
        assert!(root.join("git-abcdef").is_symlink());
        assert!(!backup.exists() && !empty.exists());
    }
}
