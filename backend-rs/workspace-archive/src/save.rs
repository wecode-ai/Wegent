//! Archive before executor deletion and persist the resulting task metadata.

use anyhow::Result;
use chrono::Utc;
use serde_json::{Value, json};
use wegent_executor_manager::executor_manager::{ArchiveOutcome, ExecutorManager};
use wegent_python_compat::json_compat::python_truthy;
use wegent_task_store::task_store::TaskStore;

use super::storage::ArchiveStorage;

/// A failed archive must block deletion until the explicit force-idle threshold.
pub async fn archive(
    http: &brz_http::Client,
    executor_manager: &ExecutorManager,
    task_store: &dyn TaskStore,
    task_id: i64,
    owner_id: i64,
    executor: &str,
    namespace: &str,
) -> Result<()> {
    if !super::sandbox::archive_enabled() {
        return Ok(());
    }
    archive_executor(
        http,
        executor_manager,
        task_store,
        task_id,
        owner_id,
        executor,
        namespace,
    )
    .await
    .map(|_| ())
}

pub(super) async fn archive_executor(
    http: &brz_http::Client,
    executor_manager: &ExecutorManager,
    task_store: &dyn TaskStore,
    task_id: i64,
    owner_id: i64,
    executor: &str,
    namespace: &str,
) -> Result<super::sandbox::ArchiveInfo> {
    let storage = ArchiveStorage::from_env()?;
    let context = brz_http_server::Context::current();
    let http = &http.with_context(&context);
    let (url, key) = storage.generate_upload_url(http, task_id, None).await?;
    let max_size = number("WORKSPACE_ARCHIVE_MAX_SIZE_MB", 2048)?;
    let result = match executor_manager
        .archive_workspace(task_id, &url, executor, namespace, max_size, "executor")
        .await
    {
        // The deletion flow archives an `executor`, so the sandbox-only
        // `EMPTY_SANDBOX` outcome cannot arise here; a failed call or a falsy
        // body falls back to the uploaded-object recovery.
        Ok(ArchiveOutcome::Archived(result)) if python_truthy(&result) => result,
        _ => {
            let size = storage
                .archive_size(http, &key)
                .await?
                .ok_or_else(|| anyhow::anyhow!("workspace archive was not uploaded"))?;
            json!({"size_bytes":size})
        }
    };
    let zone = super::sandbox::archive_zone();
    let now = Utc::now().with_timezone(&zone);
    let expires = now
        + chrono::Duration::days(i64::try_from(number(
            "WORKSPACE_ARCHIVE_RETENTION_DAYS",
            30,
        )?)?);
    let archive = super::sandbox::ArchiveInfo {
        storage_key: key,
        archived_at: super::sandbox::archive_timestamp(now),
        expires_at: super::sandbox::archive_timestamp(expires),
        size_bytes: result.get("size_bytes").and_then(Value::as_i64),
        session_file_included: result
            .get("session_file_included")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        git_included: result
            .get("git_included")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };
    // Update only the archive field so a concurrent task status does not get overwritten.
    if !task_store
        .save_task_archive(
            task_id,
            owner_id,
            &serde_json::to_string(&archive)?,
            chrono::Local::now().naive_local(),
        )
        .await?
    {
        anyhow::bail!("task disappeared before its workspace archive was recorded");
    }
    Ok(archive)
}

pub(crate) fn number(name: &str, default: u64) -> Result<u64> {
    Ok(crate::config::env_or_dotenv(name)
        .map(|value| value.parse())
        .transpose()?
        .unwrap_or(default))
}
