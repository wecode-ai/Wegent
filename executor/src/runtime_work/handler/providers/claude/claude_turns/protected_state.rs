// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::path::{Path, PathBuf};

use super::*;

#[derive(Clone, Copy)]
#[cfg_attr(not(unix), allow(dead_code))]
enum ProviderScope<'a> {
    Claude,
    Acp {
        instance_id: &'a str,
        revision: &'a str,
    },
}

#[cfg(unix)]
impl ProviderScope<'_> {
    fn record_key(self) -> &'static str {
        match self {
            Self::Claude => "protectedClaudeState",
            Self::Acp { .. } => "protectedAcpState",
        }
    }

    fn state_directory(self) -> &'static str {
        match self {
            Self::Claude => "protected-claude",
            Self::Acp { .. } => "protected-acp",
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn prepare_protected_claude_state(
        &self,
        task_id: &str,
        workspace: &Path,
        directory: &std::fs::File,
    ) -> Result<PathBuf, String> {
        self.prepare_protected_state(task_id, workspace, directory, ProviderScope::Claude)
    }

    pub(in crate::runtime_work::handler) fn prepare_protected_acp_state(
        &self,
        task_id: &str,
        workspace: &Path,
        directory: &std::fs::File,
        instance_id: &str,
        revision: &str,
    ) -> Result<PathBuf, String> {
        if instance_id.is_empty() || revision.is_empty() {
            return Err("Protected ACP state requires a provider instance and revision".into());
        }
        self.prepare_protected_state(
            task_id,
            workspace,
            directory,
            ProviderScope::Acp {
                instance_id,
                revision,
            },
        )
    }

    /// Prepare private session storage while the caller serializes this task's launch.
    fn prepare_protected_state(
        &self,
        task_id: &str,
        workspace: &Path,
        directory: &std::fs::File,
        scope: ProviderScope<'_>,
    ) -> Result<PathBuf, String> {
        #[cfg(unix)]
        {
            prepare_state(
                &self.store,
                task_id,
                workspace,
                directory,
                &runtime_work_dir(),
                scope,
            )
        }
        #[cfg(not(unix))]
        {
            let _ = (self, task_id, workspace, directory, scope);
            Err("Protected session state is unavailable on this platform".into())
        }
    }
}

#[cfg(unix)]
mod unix {
    use super::*;
    use serde::{Deserialize, Serialize};
    use std::{
        fs::{self, DirBuilder},
        io,
        os::unix::fs::{DirBuilderExt, MetadataExt},
    };

    #[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
    #[serde(deny_unknown_fields)]
    struct DirectoryIdentity {
        device: u64,
        inode: u64,
    }

    impl DirectoryIdentity {
        fn read(path: &Path, private: bool) -> Result<Self, String> {
            let metadata = fs::symlink_metadata(path).map_err(state_error)?;
            // SAFETY: geteuid has no preconditions or arguments.
            let owner = unsafe { libc::geteuid() };
            if !metadata.is_dir()
                || (private && (metadata.uid() != owner || metadata.mode() & 0o777 != 0o700))
            {
                return Err("Protected session state is not a private directory".into());
            }
            Ok(Self {
                device: metadata.dev(),
                inode: metadata.ino(),
            })
        }

        fn pinned_workspace(path: &Path, directory: &fs::File) -> Result<Self, String> {
            let opened = directory.metadata().map_err(state_error)?;
            let identity = Self {
                device: opened.dev(),
                inode: opened.ino(),
            };
            if !opened.is_dir() || Self::read(path, false)? != identity {
                return Err("Protected session workspace changed during preparation".into());
            }
            Ok(identity)
        }
    }

    #[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
    #[serde(deny_unknown_fields)]
    struct StateBinding {
        id: uuid::Uuid,
        task_id: String,
        directory: DirectoryIdentity,
        workspace: DirectoryIdentity,
        #[serde(skip_serializing_if = "Option::is_none")]
        acp_provider: Option<AcpProviderBinding>,
    }

    #[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
    #[serde(deny_unknown_fields)]
    struct AcpProviderBinding {
        instance_id: String,
        revision: String,
    }

    impl ProviderScope<'_> {
        fn matches(self, binding: Option<&AcpProviderBinding>) -> bool {
            match (self, binding) {
                (Self::Claude, None) => true,
                (
                    Self::Acp {
                        instance_id,
                        revision,
                    },
                    Some(binding),
                ) => binding.instance_id == instance_id && binding.revision == revision,
                _ => false,
            }
        }
    }

    fn state_error(error: io::Error) -> String {
        format!("Protected session state is unavailable: {error}")
    }

    fn read_binding(
        store: &RuntimeWorkStore,
        task_id: &str,
        scope: ProviderScope<'_>,
    ) -> Result<Option<StateBinding>, String> {
        store
            .read_loaded_task(task_id, |task| {
                task.runtime_handle
                    .get(scope.record_key())
                    .map(|binding| {
                        StateBinding::deserialize(binding)
                            .map_err(|_| "Protected session state binding is invalid".to_owned())
                    })
                    .transpose()
            })
            .ok_or_else(|| "Protected session task is unavailable".to_owned())?
    }

    fn create_private(path: &Path) -> io::Result<()> {
        DirBuilder::new().mode(0o700).create(path)
    }

    fn validate_owned_parent(path: &Path) -> Result<(), String> {
        let metadata = fs::symlink_metadata(path).map_err(state_error)?;
        // SAFETY: geteuid has no preconditions or arguments.
        let owner = unsafe { libc::geteuid() };
        if !metadata.is_dir() || metadata.uid() != owner || metadata.mode() & 0o022 != 0 {
            return Err("Protected session state parent is not a host-owned directory".into());
        }
        Ok(())
    }

    pub(super) fn prepare_state(
        store: &RuntimeWorkStore,
        task_id: &str,
        workspace: &Path,
        directory: &fs::File,
        runtime_dir: &Path,
        scope: ProviderScope<'_>,
    ) -> Result<PathBuf, String> {
        let workspace = workspace.canonicalize().map_err(state_error)?;
        let workspace_identity = DirectoryIdentity::pinned_workspace(&workspace, directory)?;
        let parent = runtime_dir
            .parent()
            .ok_or_else(|| "Protected session runtime directory is invalid".to_owned())?
            .canonicalize()
            .map_err(state_error)?;
        let runtime_dir = parent.join(
            runtime_dir
                .file_name()
                .ok_or_else(|| "Protected session runtime directory is invalid".to_owned())?,
        );
        let base = runtime_dir.join(scope.state_directory());
        if base.starts_with(&workspace) || workspace.starts_with(&base) {
            return Err("Protected session state must be separate from the workspace".into());
        }

        let saved_binding = read_binding(store, task_id, scope)?;
        validate_owned_parent(&parent)?;
        if saved_binding.is_none() {
            for path in [&runtime_dir, &base] {
                match create_private(path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(state_error(error)),
                }
                // Validate each parent before traversing to the next component.
                if path.canonicalize().map_err(state_error)? != *path {
                    return Err("Protected session state path changed".into());
                }
                validate_owned_parent(path)?;
            }
        }
        validate_owned_parent(&runtime_dir)?;
        if base.canonicalize().map_err(state_error)? != base {
            return Err("Protected session state path changed".into());
        }
        DirectoryIdentity::read(&base, true)?;

        if let Some(binding) = saved_binding {
            if !scope.matches(binding.acp_provider.as_ref()) {
                return Err(
                    "The provider for this protected session changed. Start a new conversation."
                        .into(),
                );
            }
            let path = base.join(binding.id.to_string());
            if binding.task_id != task_id
                || binding.workspace != workspace_identity
                || DirectoryIdentity::read(&path, true)? != binding.directory
            {
                return Err("Protected session state no longer matches the original task".into());
            }
            return Ok(path);
        }

        let id = uuid::Uuid::new_v4();
        let path = base.join(id.to_string());
        create_private(&path).map_err(state_error)?;
        let binding = StateBinding {
            id,
            task_id: task_id.to_owned(),
            directory: DirectoryIdentity::read(&path, true)?,
            workspace: workspace_identity,
            acp_provider: match scope {
                ProviderScope::Claude => None,
                ProviderScope::Acp {
                    instance_id,
                    revision,
                } => Some(AcpProviderBinding {
                    instance_id: instance_id.to_owned(),
                    revision: revision.to_owned(),
                }),
            },
        };
        let value = serde_json::to_value(&binding)
            .map_err(|_| "Could not serialize protected session state".to_owned())?;
        store
            .update_task_metadata(task_id, |task| {
                if let Some(handle) = task.runtime_handle.as_object_mut() {
                    handle
                        .entry(scope.record_key())
                        .or_insert_with(|| value.clone());
                }
            })
            .ok_or_else(|| "Could not persist protected session state".to_owned())?;
        if read_binding(store, task_id, scope)?.as_ref() != Some(&binding) {
            return Err("Protected session state binding changed during preparation".into());
        }
        Ok(path)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::fs::{symlink, PermissionsExt};

        #[test]
        fn protected_state_preserves_identity_across_reload_and_rejects_replacement() {
            let sandbox = tempfile::tempdir().unwrap();
            let workspace = sandbox.path().join("workspace");
            fs::create_dir(&workspace).unwrap();
            let directory = fs::File::open(&workspace).unwrap();
            let runtime = sandbox.path().join("runtime-work");
            let store = RuntimeWorkStore::new(sandbox.path().join("index.json"));
            let task = "task";
            store.upsert_task(RuntimeTaskLink::new_pending_with_runtime(
                task.to_owned(),
                workspace.to_string_lossy().into_owned(),
                "Test".to_owned(),
                "claude_code",
            ));
            let prepare = |store: &RuntimeWorkStore, scope| {
                prepare_state(store, task, &workspace, &directory, &runtime, scope)
            };
            let path = prepare(&store, ProviderScope::Claude).unwrap();
            let acp_scope = ProviderScope::Acp {
                instance_id: "configured-opencode",
                revision: "revision-1",
            };
            let acp_path = prepare(&store, acp_scope).unwrap();
            assert_ne!(path.parent(), acp_path.parent());

            drop(store);
            let store = RuntimeWorkStore::new(sandbox.path().join("index.json"));
            let prepare =
                |scope| prepare_state(&store, task, &workspace, &directory, &runtime, scope);
            assert_eq!(prepare(ProviderScope::Claude).unwrap(), path);
            assert_eq!(prepare(acp_scope).unwrap(), acp_path);
            for scope in [
                ProviderScope::Acp {
                    instance_id: "configured-opencode",
                    revision: "revision-2",
                },
                ProviderScope::Acp {
                    instance_id: "unrelated-instance",
                    revision: "revision-1",
                },
            ] {
                assert!(prepare(scope).is_err());
            }

            let original_workspace = workspace.with_extension("original");
            fs::rename(&workspace, &original_workspace).unwrap();
            fs::create_dir(&workspace).unwrap();
            assert!(prepare(ProviderScope::Claude).is_err());
            fs::remove_dir(&workspace).unwrap();
            fs::rename(&original_workspace, &workspace).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(prepare(ProviderScope::Claude).is_err());
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();

            let moved = path.with_extension("moved");
            fs::rename(&path, &moved).unwrap();
            create_private(&path).unwrap();
            assert!(prepare(ProviderScope::Claude).is_err());
            fs::remove_dir(&path).unwrap();
            symlink(&moved, &path).unwrap();
            assert!(prepare(ProviderScope::Claude).is_err());
        }
    }
}

#[cfg(unix)]
use unix::prepare_state;
