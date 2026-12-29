// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Archive one sandbox runtime's workspace and build its stored descriptor.
//!
//! Mirrors `ArchiveService.archive_workspace` for the sandbox endpoints
//! (`app/api/endpoints/internal/workspace_archives.py:100`): presign an object
//! URL under the task and archive generation, ask the executor
//! manager to archive the sandbox workspace, recover an upload that completed
//! even though its response failed, and build the `ArchiveInfo` the endpoint
//! persists on the task. The source's broad `except Exception` collapses every
//! failure to `None`, which the endpoint reports as
//! `500 Failed to archive sandbox`; an initialized sandbox with no data is
//! `ArchiveOutcome.EMPTY_SANDBOX`, which the endpoint reports as
//! `200 {"success": true, ..., "archive": null}`.
use chrono::{SecondsFormat, SubsecRound as _, Utc};
use serde::Serialize;
use serde_json::{Value, json};
use wegent_executor_manager::executor_manager::{ArchiveOutcome, ExecutorManager};

use super::save::number;
use super::storage::ArchiveStorage;

/// `settings.WORKSPACE_ARCHIVE_TIMEZONE`'s source default.
const DEFAULT_TIMEZONE: &str = "Asia/Shanghai";
/// `settings.WORKSPACE_ARCHIVE_RETENTION_DAYS`'s source default.
const DEFAULT_RETENTION_DAYS: u64 = 30;

/// `ArchiveService.archive_workspace(..., runtime_type)`: the stored descriptor,
/// the source's `ArchiveOutcome.EMPTY_SANDBOX` sentinel, or a skipped/failed
/// archive that the endpoint renders as `500`.
pub(crate) enum SandboxArchiveOutcome {
    /// The workspace was archived and its descriptor built.
    Archived(ArchiveInfo),
    /// An initialized sandbox has no data to archive (`EMPTY_SANDBOX`).
    EmptySandbox,
    /// Archiving is disabled or any step failed.
    Failed,
}

/// `ArchiveInfo` (`app/schemas/kind.py`): the camelCase model fields in
/// declaration order. `archivedAt`/`expiresAt` render with
/// `normalize_workspace_archive_datetime(...).isoformat()`, so they carry six
/// fractional digits in the configured archive zone, exactly like the source.
#[derive(Debug, Serialize)]
pub(crate) struct ArchiveInfo {
    #[serde(rename = "storageKey")]
    pub(crate) storage_key: String,
    #[serde(rename = "archivedAt")]
    pub(crate) archived_at: String,
    #[serde(rename = "expiresAt")]
    pub(crate) expires_at: String,
    #[serde(rename = "sizeBytes")]
    pub(crate) size_bytes: Option<i64>,
    #[serde(rename = "sessionFileIncluded")]
    pub(crate) session_file_included: bool,
    #[serde(rename = "gitIncluded")]
    pub(crate) git_included: bool,
}

/// `ArchiveService.archive_workspace(..., runtime_type)` for the sandbox
/// endpoints: the archived descriptor, `EMPTY_SANDBOX`, or a failed archive.
pub(crate) async fn archive_workspace(
    http: &brz_http::RequestHttp<'_>,
    executor_http: &brz_http::RequestHttp<'_>,
    executor_manager: &ExecutorManager,
    task_id: i64,
    executor_name: &str,
    executor_namespace: &str,
    generation: &str,
) -> SandboxArchiveOutcome {
    match archive(
        http,
        executor_http,
        executor_manager,
        task_id,
        executor_name,
        executor_namespace,
        generation,
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(error) => {
            tracing::error!(task_id, %error, "workspace archive failed");
            SandboxArchiveOutcome::Failed
        }
    }
}

async fn archive(
    http: &brz_http::RequestHttp<'_>,
    executor_http: &brz_http::RequestHttp<'_>,
    executor_manager: &ExecutorManager,
    task_id: i64,
    executor_name: &str,
    executor_namespace: &str,
    generation: &str,
) -> anyhow::Result<SandboxArchiveOutcome> {
    if !archive_enabled() {
        tracing::info!("workspace archiving is disabled");
        return Ok(SandboxArchiveOutcome::Failed);
    }
    let storage = ArchiveStorage::from_env()?;
    let (upload_url, storage_key) = storage
        .generate_upload_url(http, task_id, Some(generation))
        .await?;
    let max_size = number("WORKSPACE_ARCHIVE_MAX_SIZE_MB", 2048)?;
    let result = match executor_manager
        .archive_workspace_with_http(
            executor_http,
            task_id,
            &upload_url,
            executor_name,
            executor_namespace,
            max_size,
            crate::service::RUNTIME_TYPE_SANDBOX,
        )
        .await
    {
        // `if archive_result is ArchiveOutcome.EMPTY_SANDBOX: return archive_result`.
        Ok(ArchiveOutcome::EmptySandbox) => {
            tracing::info!(task_id, "sandbox has no data");
            return Ok(SandboxArchiveOutcome::EmptySandbox);
        }
        Ok(ArchiveOutcome::Archived(result)) if reported_archive_size(&result).is_some() => result,
        // The executor may have uploaded the file before its response failed;
        // `_try_recover_archive` stats the object so a successful upload is
        // not discarded.
        _ => match recover_archived_size(http, &storage, &storage_key).await? {
            Some(size) => json!({"size_bytes": size}),
            None => {
                tracing::warn!(task_id, "workspace archive upload not found in storage");
                return Ok(SandboxArchiveOutcome::Failed);
            }
        },
    };

    let now = Utc::now().with_timezone(&archive_zone());
    let retention = i64::try_from(number(
        "WORKSPACE_ARCHIVE_RETENTION_DAYS",
        DEFAULT_RETENTION_DAYS,
    )?)?;
    let expires = now + chrono::Duration::days(retention);
    Ok(SandboxArchiveOutcome::Archived(ArchiveInfo {
        storage_key,
        archived_at: archive_timestamp(now),
        expires_at: archive_timestamp(expires),
        size_bytes: reported_archive_size(&result),
        // `archive_result.get("session_file_included", False)` /
        // `archive_result.get("git_included", False)`.
        session_file_included: result
            .get("session_file_included")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        git_included: result
            .get("git_included")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }))
}

fn reported_archive_size(result: &Value) -> Option<i64> {
    result
        .get("size_bytes")
        .and_then(Value::as_i64)
        .filter(|size| *size > 0)
}

/// A failed or incomplete response can be recovered only from a nonempty upload.
async fn recover_archived_size(
    http: &brz_http::RequestHttp<'_>,
    storage: &ArchiveStorage,
    storage_key: &str,
) -> anyhow::Result<Option<i64>> {
    storage
        .archive_size(http, storage_key)
        .await?
        .filter(|size| *size > 0)
        .map(i64::try_from)
        .transpose()
        .map_err(Into::into)
}

/// Both sandbox and executor archiving use the same default-on boolean setting.
pub(super) fn archive_enabled() -> bool {
    parse_archive_enabled(crate::config::env_or_dotenv("WORKSPACE_ARCHIVE_ENABLED").as_deref())
}

fn parse_archive_enabled(value: Option<&str>) -> bool {
    value.is_none_or(|value| {
        !matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "false" | "0" | "off" | "no" | "n" | "f"
        )
    })
}

/// `get_workspace_archive_timezone()`: the configured zone, falling back to
/// UTC exactly like the source's `ZoneInfoNotFoundError` branch.
pub(super) fn archive_zone() -> chrono_tz::Tz {
    crate::config::env_or_dotenv("WORKSPACE_ARCHIVE_TIMEZONE")
        .unwrap_or_else(|| DEFAULT_TIMEZONE.to_owned())
        .parse()
        .unwrap_or(chrono_tz::UTC)
}

/// `datetime.isoformat()` for one archive timestamp: six fractional digits
/// when the microsecond component is nonzero, omitted otherwise.
pub(super) fn archive_timestamp(value: chrono::DateTime<chrono_tz::Tz>) -> String {
    value
        .trunc_subsecs(6)
        .to_rfc3339_opts(SecondsFormat::AutoSi, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone as _, Timelike as _};

    #[test]
    fn archive_receipt_requires_a_positive_size() {
        for receipt in [
            json!({"size_bytes": 0}),
            json!({"size_bytes": -1}),
            json!({"success": true}),
        ] {
            assert_eq!(reported_archive_size(&receipt), None);
        }
        assert_eq!(reported_archive_size(&json!({"size_bytes": 23})), Some(23));
    }

    #[test]
    fn archive_switch_defaults_on_and_accepts_boolean_spellings() {
        assert!(parse_archive_enabled(None));
        for value in ["false", "False", "0", " OFF ", "No", "N", "f"] {
            assert!(!parse_archive_enabled(Some(value)), "{value}");
        }
        for value in ["true", "1", "On", "YES", "y", "t"] {
            assert!(parse_archive_enabled(Some(value)), "{value}");
        }
    }

    #[test]
    fn timestamps_render_with_microsecond_precision_and_the_archive_offset() {
        let zone: chrono_tz::Tz = "Asia/Shanghai".parse().unwrap();
        let when = zone
            .with_ymd_and_hms(2026, 11, 26, 18, 55, 24)
            .unwrap()
            .with_nanosecond(821_687_123)
            .unwrap();
        assert_eq!(archive_timestamp(when), "2026-11-26T18:55:24.821687+08:00");

        let whole = zone.with_ymd_and_hms(2026, 11, 26, 18, 55, 24).unwrap();
        assert_eq!(archive_timestamp(whole), "2026-11-26T18:55:24+08:00");
    }

    #[test]
    fn descriptor_serializes_the_source_field_names_and_order() {
        let info = ArchiveInfo {
            storage_key: "workspace-archives/7/archive.tar.gz".to_owned(),
            archived_at: "2026-11-26T18:55:24.821687+08:00".to_owned(),
            expires_at: "2026-12-26T18:55:24.821695+08:00".to_owned(),
            size_bytes: Some(6816),
            session_file_included: false,
            git_included: false,
        };
        assert_eq!(
            serde_json::to_string(&info).unwrap(),
            "{\"storageKey\":\"workspace-archives/7/archive.tar.gz\",\
             \"archivedAt\":\"2026-11-26T18:55:24.821687+08:00\",\
             \"expiresAt\":\"2026-12-26T18:55:24.821695+08:00\",\
             \"sizeBytes\":6816,\"sessionFileIncluded\":false,\"gitIncluded\":false}"
        );
    }
}
