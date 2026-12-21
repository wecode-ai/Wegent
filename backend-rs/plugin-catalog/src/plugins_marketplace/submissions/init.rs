// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Initialize personal submissions under the owner's catalog lock.
use super::super::db::{
    PLUGIN_COLUMNS, PluginReleaseRow, PluginRow, RELEASE_COLUMNS, UserRepository,
};
use crate::plugin_release_publish::{valid_slug, valid_version};
use crate::{
    CatalogState,
    auth::SessionUser,
    http_compat::FastApiError,
    transaction_outcome::{self, Completion},
};
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Init {
    slug: String,
    display_name: String,
    version: String,
    filename: String,
    sha256: String,
    size_bytes: i64,
    release_notes: Option<String>,
    listing_type: Option<String>,
    purpose: Option<String>,
    visibility: Option<String>,
    #[serde(default)]
    private_first_install: bool,
    #[serde(default)]
    allow_copy: bool,
    #[serde(default)]
    targets: Vec<serde::de::IgnoredAny>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ticket {
    submission_id: i64,
    plugin_id: i64,
    release_id: i64,
    upload_url: String,
    expires_at: String,
}
#[derive(FromMysqlRow)]
struct Identity {
    plugins_id: i64,
}
#[derive(FromMysqlRow)]
struct Submitted {
    plugin_submissions_id: i64,
}
fn invalid(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, detail)
}
fn conflict(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, detail)
}
fn db_error(e: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%e,"plugin submission initialization failed");
    FastApiError::internal()
}
impl Init {
    fn validate(&self) -> Result<(), FastApiError> {
        if self.purpose.as_deref().unwrap_or("restricted_share") != "restricted_share"
            || self.visibility.as_deref().unwrap_or("personal") != "personal"
        {
            return Err(invalid(
                "Legacy submissions only support restricted personal sharing; use /plugins/publication-requests for enterprise publication",
            ));
        }
        if !valid_slug(&self.slug) {
            return Err(invalid("Invalid plugin slug"));
        }
        if !valid_version(&self.version) {
            return Err(invalid("Plugin version must be SemVer"));
        }
        if self.sha256.len() != 64 || !self.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid("sha256 must be hexadecimal"));
        }
        if !(1..=50 * 1024 * 1024).contains(&self.size_bytes)
            || !matches!(
                self.listing_type.as_deref(),
                None | Some("plugin" | "skill")
            )
            || self
                .release_notes
                .as_deref()
                .is_some_and(|s| s.trim().is_empty() || s.chars().count() > 2000)
        {
            return Err(invalid("Invalid submission metadata"));
        }
        if self.private_first_install && (self.allow_copy || !self.targets.is_empty()) {
            return Err(invalid("First private install cannot grant access"));
        }
        if self.allow_copy || !self.targets.is_empty() || self.private_first_install {
            return Err(FastApiError::detail(
                StatusCode::NOT_IMPLEMENTED,
                "Additional personal installation settings are unavailable",
            ));
        }
        Ok(())
    }
}
async fn identity<T: MysqlTransaction>(
    tx: &mut T,
    owner: i64,
    input: &Init,
) -> Result<PluginRow, FastApiError> {
    let namespace = format!("personal/{owner}");
    let listing = input.listing_type.as_deref().unwrap_or("plugin");
    let existing: Option<Identity> = tx
        .fetch_optional(
            "SELECT plugins.id AS plugins_id FROM plugins WHERE plugins.catalog_namespace \
             = ? AND plugins.slug = ? LIMIT 1",
            (namespace.as_str(), input.slug.as_str()),
        )
        .await
        .map_err(db_error)?;
    if existing.map(|r| r.plugins_id).is_none() {
        let name = if input.display_name.trim().is_empty() {
            input.slug.as_str()
        } else {
            input.display_name.trim()
        };
        let now = chrono::Local::now().naive_local();
        tx.execute(
            "INSERT INTO plugins (catalog_namespace, slug, name, display_name, summary, \
             description_md, listing_type, source_type, source_provider, owner_user_id, \
             origin_plugin_id, category, keywords_json, interface_json, visibility, \
             allow_copy, status, latest_release_id, featured_rank, created_at, updated_at, \
             published_at) VALUES (?, ?, ?, ?, '', '', ?, 'submission', 'user', ?, 0, '', \
             '[]', '{}', 'personal', 0, 'draft', 0, 0, ?, ?, '1970-01-01 00:00:00') ON \
             DUPLICATE KEY UPDATE id=plugins.id",
            (
                namespace.as_str(),
                input.slug.as_str(),
                input.slug.as_str(),
                name,
                listing,
                owner,
                now,
                now,
            ),
        )
        .await
        .map_err(db_error)?;
    }
    let p: PluginRow = tx
        .fetch_one(
            format!(
                "SELECT {PLUGIN_COLUMNS} FROM plugins WHERE plugins.catalog_namespace = ? AND \
             plugins.slug = ? FOR UPDATE"
            ),
            (namespace.as_str(), input.slug.as_str()),
        )
        .await
        .map_err(db_error)?;
    if p.owner_user_id != owner {
        return Err(conflict("Plugin slug is already owned"));
    }
    if p.listing_type != listing {
        return Err(conflict("Plugin listing type cannot be changed"));
    }
    if p.visibility != "personal" {
        if p.status == "published" {
            return Err(conflict(
                "Published marketplace plugins cannot become personal shares",
            ));
        }
        tx.execute(
            "UPDATE plugins SET visibility='personal', updated_at=? WHERE plugins.id = ?",
            (chrono::Local::now().naive_local(), p.id),
        )
        .await
        .map_err(db_error)?;
    }
    Ok(p)
}
async fn create<T: MysqlTransaction>(
    tx: &mut T,
    owner: i64,
    input: &Init,
) -> Result<Ticket, FastApiError> {
    let plugin = identity(tx, owner, input).await?;
    let duplicate: Option<PluginReleaseRow> = tx
        .fetch_optional(
            format!(
                "SELECT {RELEASE_COLUMNS} FROM plugin_releases WHERE plugin_releases.plugin_id \
             = ? AND plugin_releases.version = ? LIMIT 1 FOR UPDATE"
            ),
            (plugin.id, input.version.as_str()),
        )
        .await
        .map_err(db_error)?;
    if duplicate.is_some() {
        return Err(conflict("Plugin version already exists"));
    }
    let sha = input.sha256.to_ascii_lowercase();
    let report = serde_json::json!({"filename":input.filename,"requestedVisibility":"personal"});
    let release = tx
        .execute(
            "INSERT INTO plugin_releases (plugin_id, version, manifest_json, \
             interface_json, release_notes, storage_key, sha256, size_bytes, status, \
             scan_status, scan_report_json, created_by_user_id, publication_revision_id, \
             source_commit_sha, created_at, published_at) VALUES (?, ?, '{}', '{}', ?, \
             'pending', ?, ?, 'processing', 'pending', ?, ?, 0, '', ?, '1970-01-01 \
             00:00:00')",
            (
                plugin.id,
                input.version.as_str(),
                input.release_notes.as_deref().unwrap_or("").trim(),
                sha.as_str(),
                input.size_bytes,
                Json(report),
                owner,
                chrono::Local::now().naive_local(),
            ),
        )
        .await
        .map_err(db_error)?
        .last_insert_id as i64;
    let key = format!("plugins/staging/{release}/{sha}.zip");
    tx.execute(
        "UPDATE plugin_releases SET storage_key=? WHERE plugin_releases.id = ?",
        (key, release),
    )
    .await
    .map_err(db_error)?;
    let submission = tx
        .execute(
            "INSERT INTO plugin_submissions (plugin_id, release_id, submitter_user_id, \
             purpose, status, reviewer_user_id, review_note, submitted_at, reviewed_at) \
             VALUES (?, ?, ?, 'restricted_share', 'uploading', 0, '', ?, '1970-01-01 \
             00:00:00')",
            (
                plugin.id,
                release,
                owner,
                chrono::Local::now().naive_local(),
            ),
        )
        .await
        .map_err(db_error)?
        .last_insert_id as i64;
    let (upload_url, expires_at) = super::issue_upload(submission, owner).await?;
    Ok(Ticket {
        submission_id: submission,
        plugin_id: plugin.id,
        release_id: release,
        upload_url,
        expires_at,
    })
}
#[brz_http_server::post("/api/plugins/submissions/init")]
async fn init_plugin_submission(
    #[inject(state)] state: &CatalogState,
    #[auth] user: SessionUser,
    body: &[u8],
) -> Result<HttpResponse<Ticket>, FastApiError> {
    let input: Init =
        serde_json::from_slice(body).map_err(|_| invalid("Invalid submission metadata"))?;
    input.validate()?;
    let t = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            create(tx, user.id.into(), &input)
                .await
                .map(Completion::Commit)
        },
        FastApiError::internal,
    )
    .await?;
    // SQLAlchemy expires the three mapped rows on commit and refreshes their
    // identities in response field order.
    let cols = super::SUBMISSION_COLUMNS;
    let submitted: Submitted = state
        .mysql
        .fetch_one(
            format!("SELECT {cols} FROM plugin_submissions WHERE plugin_submissions.id = ?"),
            (t.submission_id,),
        )
        .await
        .map_err(db_error)?;
    let plugin = UserRepository::find_plugin_by_id(&state.mysql, t.plugin_id)
        .await
        .map_err(db_error)?
        .ok_or_else(FastApiError::internal)?;
    let release = UserRepository::find_release_by_id(&state.mysql, t.release_id)
        .await
        .map_err(db_error)?
        .ok_or_else(FastApiError::internal)?;
    Ok(HttpResponse::new(Ticket {
        submission_id: submitted.plugin_submissions_id,
        plugin_id: plugin.id,
        release_id: release.id,
        ..t
    })
    .status(StatusCode::CREATED))
}
#[test]
fn accepts_personal_semver_and_checks_digest_before_writes() {
    let mut i:Init=serde_json::from_value(serde_json::json!({"slug":"my-plugin","displayName":"My plugin","version":"1.2.0-rc.1","filename":"test.zip","sha256":"a".repeat(64),"sizeBytes":123})).unwrap();
    assert!(i.validate().is_ok());
    i.sha256.push('b');
    assert!(i.validate().is_err());
    i.sha256.pop();
    i.version = "01.0.0".into();
    assert!(i.validate().is_err());
}
