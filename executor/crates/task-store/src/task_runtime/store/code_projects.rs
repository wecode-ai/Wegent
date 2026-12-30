// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use sha2::{Digest, Sha256};
#[cfg(test)]
use std::process::Command;
use std::{
    path::Path,
    time::{Duration, Instant},
};

use super::*;
use wegent_runtime_logging::project_index_diagnostics::trace;

pub(super) fn merge_execution_environment(previous: &Value, mut incoming: Value) -> Value {
    let same_preparation = ["repositories", "setup_steps"]
        .iter()
        .all(|key| previous.get(*key) == incoming.get(*key));
    if same_preparation {
        if let Some(environment) = incoming.as_object_mut() {
            for key in ["fingerprint", "devices"] {
                if !environment.contains_key(key) {
                    if let Some(value) = previous.get(key) {
                        environment.insert(key.to_owned(), value.clone());
                    }
                }
            }
        }
    }
    incoming
}

impl LocalTaskStore {
    /// Inspect a catalog alias without importing or enriching its persisted project.
    pub fn code_project_visibility(
        &self,
        key: &str,
        bound_local_id: Option<&str>,
    ) -> Result<Option<bool>, TaskRuntimeError> {
        let id = format!("local-code-{:x}", Sha256::digest(key.as_bytes()));
        let bound_local_id = bound_local_id.filter(|id| *id != DEFAULT_WORK_ITEM_PROJECT_ID);
        let connection = self.connection()?;
        Ok(connection
            .query_row(
                "SELECT deleted_at FROM loop_items WHERE resource_type = 'project'
             AND (id = ?1 OR id = ?2) ORDER BY CASE WHEN id = ?2 THEN 0 ELSE 1 END LIMIT 1",
                params![id, bound_local_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .map(|deleted_at| deleted_at.is_none()))
    }

    pub fn ensure_code_project(
        &self,
        key: &str,
        name: &str,
        roots: &[String],
        bound_local_id: Option<&str>,
    ) -> Result<bool, TaskRuntimeError> {
        let id = format!("local-code-{:x}", Sha256::digest(key.as_bytes()));
        let bound_local_id = bound_local_id.filter(|id| *id != DEFAULT_WORK_ITEM_PROJECT_ID);
        let needs_environment = {
            let connection = self.connection()?;
            let metadata = connection.query_row(
                "SELECT metadata FROM loop_items WHERE resource_type = 'project' AND (id = ?1 OR id = ?2) ORDER BY CASE WHEN id = ?2 THEN 0 ELSE 1 END LIMIT 1",
                params![&id, bound_local_id],
                |row| row.get::<_, String>(0),
            ).optional()?;
            metadata
                .as_deref()
                .and_then(|value| serde_json::from_str::<Value>(value).ok())
                .is_none_or(|value| value.get("execution_environment").is_none())
        };
        // Existing configured projects need no Git discovery. Keep external I/O outside the transaction.
        let execution_environment = if needs_environment {
            code_project_execution_environment(roots)?
        } else {
            None
        };
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Archived projects remain tombstones; refreshing must not resurrect them.
        let existing = transaction
            .query_row(
                "SELECT id, deleted_at FROM loop_items
                 WHERE resource_type = 'project' AND (id = ?1 OR id = ?2)
                 ORDER BY CASE WHEN id = ?2 THEN 0 ELSE 1 END
                 LIMIT 1",
                params![&id, bound_local_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?;
        if let Some((existing_id, deleted_at)) = existing {
            if deleted_at.is_some() {
                transaction.commit()?;
                return Ok(false);
            }
            if let Some(environment) = execution_environment {
                let metadata = transaction.query_row(
                    "SELECT metadata FROM loop_items
                     WHERE id = ?1 AND resource_type = 'project'",
                    [&existing_id],
                    |row| row.get::<_, String>(0),
                )?;
                let mut metadata =
                    serde_json::from_str::<Value>(&metadata).unwrap_or_else(|_| json!({}));
                if metadata.get("execution_environment").is_none() {
                    metadata["execution_environment"] = environment;
                    transaction.execute(
                        "UPDATE loop_items
                         SET metadata = ?1, version = version + 1, updated_at = ?2
                         WHERE id = ?3 AND resource_type = 'project'",
                        params![metadata.to_string(), now(), existing_id],
                    )?;
                }
            }
            transaction.commit()?;
            return Ok(true);
        }

        let project_key = unused_project_key(&transaction)?;
        let mut metadata = local_project_metadata(TaskProviderKind::Local, json!({}));
        metadata["code_project_key"] = json!(key);
        metadata["workspace_roots"] = json!(roots);
        if let Some(environment) = execution_environment {
            metadata["execution_environment"] = environment;
        }
        let timestamp = now();
        transaction.execute(
            "INSERT INTO loop_items (
                id, resource_type, project_space, public_id, project_key, name,
                storage_prefix, next_item_number, status, sort_order,
                metadata, version, created_at, updated_at
             ) VALUES (?1, 'project', 'default', ?1, ?2, ?3, ?4, 1, 'active',
                       0, ?5, 1, ?6, ?6)",
            params![
                id,
                project_key,
                name,
                format!("projects/{id}"),
                metadata.to_string(),
                timestamp
            ],
        )?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn import_code_project(
        &self,
        key: &str,
        name: &str,
        roots: &[String],
    ) -> Result<LoopItem, TaskRuntimeError> {
        let id = format!("local-code-{:x}", Sha256::digest(key.as_bytes()));
        // Explicit imports own Git discovery now that listing is read-only.
        let environment = if self.code_project_visibility(key, None)?.is_none() {
            code_project_execution_environment(roots)?
        } else {
            None
        };
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing_metadata = transaction
            .query_row(
                "SELECT metadata FROM loop_items
                 WHERE id = ?1 AND resource_type = 'project'",
                params![id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let mut metadata = existing_metadata
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|error| {
                TaskRuntimeError::Invalid(format!("invalid project metadata: {error}"))
            })?
            .unwrap_or_else(|| local_project_metadata(TaskProviderKind::Local, json!({})));
        metadata["code_project_key"] = json!(key);
        metadata["workspace_roots"] = json!(roots);
        if let Some(environment) = environment.filter(|_| existing_metadata.is_none()) {
            metadata["execution_environment"] = environment;
        }
        let timestamp = now();
        let updated = transaction.execute(
            "UPDATE loop_items
             SET name = ?1, status = 'active', metadata = ?2, deleted_at = NULL,
                 version = version + 1, updated_at = ?3
             WHERE id = ?4 AND resource_type = 'project'",
            params![name, metadata.to_string(), timestamp, id],
        )?;
        if updated == 0 {
            let project_key = unused_project_key(&transaction)?;
            transaction.execute(
                "INSERT INTO loop_items (
                    id, resource_type, project_space, public_id, project_key, name,
                    storage_prefix, next_item_number, status, sort_order,
                    metadata, version, created_at, updated_at
                 ) VALUES (?1, 'project', 'default', ?1, ?2, ?3, ?4, 1, 'active',
                           0, ?5, 1, ?6, ?6)",
                params![
                    id,
                    project_key,
                    name,
                    format!("projects/{id}"),
                    metadata.to_string(),
                    timestamp
                ],
            )?;
        }
        transaction.commit()?;
        drop(connection);
        self.get_project(&id)
    }
}

fn code_project_execution_environment(roots: &[String]) -> Result<Option<Value>, TaskRuntimeError> {
    let Some(root) = roots.first() else {
        return Ok(None);
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    let Some(repository_root) = trace("projects_list.git.toplevel", || {
        git_output(root, &["rev-parse", "--show-toplevel"], deadline)
    })?
    else {
        return Ok(None);
    };
    let Some(remote_url) = trace("projects_list.git.origin", || {
        git_output(&repository_root, &["remote", "get-url", "origin"], deadline)
    })?
    else {
        return Ok(None);
    };
    let branch = trace("projects_list.git.branch", || {
        git_output(&repository_root, &["branch", "--show-current"], deadline)
    })?
    .unwrap_or_default();
    let Some(repository_name) = Path::new(&repository_root)
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    Ok(Some(json!({
        "repositories": [{
            "name": repository_name,
            "url": remote_url,
            "ref": branch,
            "path": repository_name,
            "primary": true,
        }],
        "setup_steps": [],
    })))
}

fn git_output(
    cwd: &str,
    args: &[&str],
    deadline: Instant,
) -> Result<Option<String>, TaskRuntimeError> {
    let output = wegent_workspace::native_git::run_git_capture_blocking(
        &wegent_workspace::native_git::owned_args(args),
        Some(Path::new(cwd)),
        &std::env::vars().collect(),
        deadline.saturating_duration_since(Instant::now()),
        64 * 1024,
    );
    let output = match output {
        Ok(output) => output,
        Err(error) if error.timed_out => {
            return Err(TaskRuntimeError::ProjectDiscovery(
                "Project Git discovery timed out. Retry the import.".to_owned(),
            ))
        }
        Err(_) => return Ok(None),
    };
    if output.truncated {
        return Err(TaskRuntimeError::ProjectDiscovery(
            "Project Git metadata exceeds the capture limit".to_owned(),
        ));
    }
    if !output.success {
        return Ok(None);
    }
    Ok(String::from_utf8(output.stdout)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_changes_preserve_preparation_but_repository_changes_invalidate_it() {
        let previous = json!({
            "repositories": [{"url": "/repo", "ref": "main"}],
            "setup_steps": [],
            "workspace_policy": "git_worktree",
            "fingerprint": "prepared",
            "devices": {"device": {"status": "ready", "workspace_path": "/prepared"}}
        });
        let mut incoming = json!({
            "repositories": previous["repositories"],
            "setup_steps": [],
            "workspace_policy": "project"
        });
        let merged = merge_execution_environment(&previous, incoming.clone());
        assert_eq!(merged["workspace_policy"], "project");
        assert_eq!(merged["fingerprint"], previous["fingerprint"]);
        assert_eq!(merged["devices"], previous["devices"]);

        incoming["repositories"][0]["ref"] = json!("develop");
        let changed = merge_execution_environment(&previous, incoming.clone());
        assert!(changed.get("devices").is_none());
        assert!(changed.get("fingerprint").is_none());

        incoming["repositories"] = previous["repositories"].clone();
        incoming["devices"] = json!({"device": {"status": "error"}});
        assert_eq!(
            merge_execution_environment(&previous, incoming)["devices"]["device"]["status"],
            "error"
        );
    }

    fn git(repository: &Path, args: &[&str]) {
        let mut command = Command::new("git");
        wegent_workspace::native_git::clear_local_git_env(&mut command);
        let status = command.args(args).current_dir(repository).status().unwrap();
        assert!(status.success(), "git command failed: {args:?}");
    }

    #[test]
    fn generated_code_project_records_primary_git_repository() {
        let home = tempfile::tempdir().unwrap();
        let repository = home.path().join("Wegent");
        std::fs::create_dir(&repository).unwrap();
        git(&repository, &["init", "-b", "main"]);
        git(
            &repository,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/wecode-ai/Wegent.git",
            ],
        );
        let store = LocalTaskStore::open(home.path().join("tasks.sqlite")).unwrap();

        store
            .ensure_code_project(
                "wegent",
                "Wegent",
                &[repository.display().to_string()],
                None,
            )
            .unwrap();

        let project = store
            .list_projects()
            .unwrap()
            .into_iter()
            .find(|project| project.metadata["code_project_key"] == "wegent")
            .unwrap();
        assert_eq!(
            project.metadata["execution_environment"],
            json!({
                "repositories": [{
                    "name": "Wegent",
                    "url": "https://github.com/wecode-ai/Wegent.git",
                    "ref": "main",
                    "path": "Wegent",
                    "primary": true,
                }],
                "setup_steps": [],
            })
        );
    }

    #[test]
    fn generated_code_project_backfills_git_repository_without_overwriting_configuration() {
        let home = tempfile::tempdir().unwrap();
        let repository = home.path().join("Wegent");
        std::fs::create_dir(&repository).unwrap();
        let store = LocalTaskStore::open(home.path().join("tasks.sqlite")).unwrap();
        let roots = [repository.display().to_string()];

        store
            .ensure_code_project("wegent", "Wegent", &roots, None)
            .unwrap();
        let initial = store
            .list_projects()
            .unwrap()
            .into_iter()
            .find(|project| project.metadata["code_project_key"] == "wegent")
            .unwrap();
        assert!(initial.metadata.get("execution_environment").is_none());

        git(&repository, &["init", "-b", "main"]);
        git(
            &repository,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/wecode-ai/Wegent.git",
            ],
        );
        store
            .ensure_code_project("wegent", "Wegent", &roots, None)
            .unwrap();
        let backfilled = store
            .list_projects()
            .unwrap()
            .into_iter()
            .find(|project| project.metadata["code_project_key"] == "wegent")
            .unwrap();
        assert_eq!(
            backfilled.metadata["execution_environment"]["repositories"][0]["url"],
            "https://github.com/wecode-ai/Wegent.git"
        );

        store
            .update_project(
                &backfilled.id,
                ProjectUpdate {
                    version: backfilled.version,
                    execution_environment: Some(json!({
                        "repositories": [{
                            "name": "Custom",
                            "url": "https://example.com/custom.git",
                            "ref": "release",
                            "path": "custom",
                            "primary": true,
                        }],
                        "setup_steps": [],
                    })),
                    ..ProjectUpdate::default()
                },
            )
            .unwrap();
        store
            .ensure_code_project("wegent", "Wegent", &roots, None)
            .unwrap();
        let preserved = store
            .list_projects()
            .unwrap()
            .into_iter()
            .find(|project| project.metadata["code_project_key"] == "wegent")
            .unwrap();
        assert_eq!(
            preserved.metadata["execution_environment"]["repositories"][0]["url"],
            "https://example.com/custom.git"
        );
    }

    #[test]
    fn generated_code_project_updates_the_bound_collaboration_project() {
        let home = tempfile::tempdir().unwrap();
        let repository = home.path().join("Wegent");
        std::fs::create_dir(&repository).unwrap();
        git(&repository, &["init", "-b", "main"]);
        git(
            &repository,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/wecode-ai/Wegent.git",
            ],
        );
        let store = LocalTaskStore::open(home.path().join("tasks.sqlite")).unwrap();
        let project = store
            .create_project(ProjectCreate {
                name: "Bound collaboration project".to_owned(),
                project_key: None,
                description: String::new(),
                task_provider: TaskProviderKind::Local,
                provider_config: json!({}),
            })
            .unwrap();

        store
            .ensure_code_project(
                "wegent",
                "Wegent",
                &[repository.display().to_string()],
                Some(&project.id),
            )
            .unwrap();

        let projects = store.list_projects().unwrap();
        let bound = projects
            .iter()
            .find(|candidate| candidate.id == project.id)
            .unwrap();
        assert_eq!(
            bound.metadata["execution_environment"]["repositories"][0]["url"],
            "https://github.com/wecode-ai/Wegent.git"
        );
        assert!(!projects
            .iter()
            .any(|candidate| candidate.metadata["code_project_key"] == "wegent"));
    }
}
