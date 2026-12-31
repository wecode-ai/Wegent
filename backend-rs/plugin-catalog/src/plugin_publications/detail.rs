// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Submitter-only publication timeline and revision review.
use super::{
    sql::*,
    summary::{PluginPublicationRequestSummary, iso_datetime},
};
use crate::{CatalogState, http_compat::FastApiError};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlExecutor, MysqlRow, MysqlTransaction};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wegent_identity::flexible_auth::FlexibleUser;
pub(super) mod review;
use review::{Revision, revision};
pub(super) use review::{safe_manifest, trim};

#[derive(Deserialize)]
struct Selection {
    revision: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Detail {
    #[serde(flatten)]
    summary: PluginPublicationRequestSummary,
    enterprise_plugin_id: Option<i64>,
    revision: Revision,
    revisions: Vec<Revision>,
    checks: Vec<Check>,
    events: Vec<Event>,
    gitlab: Option<Gitlab>,
    action_eligibility: Actions,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Gitlab {
    project_url: Option<String>,
    source_branch: Option<String>,
    merge_request_iid: Option<i64>,
    merge_request_url: Option<String>,
    merge_request_status: Option<String>,
    pipeline_id: Option<i64>,
    pipeline_url: Option<String>,
    pipeline_status: Option<String>,
    commit_sha: Option<String>,
}
fn text(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_owned())
}
fn gitlab(r: &RevisionRow) -> Option<Gitlab> {
    (!r.gitlab_project_id.is_empty() || r.merge_request_iid != 0).then(|| Gitlab {
        project_url: text(&r.gitlab_project_url),
        source_branch: text(&r.source_branch),
        merge_request_iid: nonzero(r.merge_request_iid),
        merge_request_url: text(&r.merge_request_url),
        merge_request_status: text(&r.merge_request_status),
        pipeline_id: nonzero(r.pipeline_id),
        pipeline_url: text(&r.pipeline_url),
        pipeline_status: text(&r.pipeline_status),
        commit_sha: text(&r.commit_sha),
    })
}
fn nonzero(x: i64) -> Option<i64> {
    (x != 0).then_some(x)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Actions {
    can_withdraw: bool,
    can_create_revision: bool,
    can_view_enterprise_plugin: bool,
    can_return: bool,
    can_accept: bool,
    can_reconcile: bool,
    blocked_reasons: Vec<String>,
}
pub(super) fn can_withdraw(status: &str) -> bool {
    matches!(
        status,
        "uploading"
            | "submitted"
            | "automatic_checking"
            | "automatic_check_failed"
            | "awaiting_admin"
            | "admin_review"
            | "changes_requested"
            | "admin_accepted"
            | "draft_mr_open"
            | "ci_running"
            | "code_changes_requested"
            | "merge_ready"
    )
}

pub(super) fn can_create_revision(status: &str) -> bool {
    matches!(
        status,
        "changes_requested"
            | "automatic_check_failed"
            | "code_changes_requested"
            | "publish_failed"
            | "withdrawn"
            | "closed"
    )
}

fn actions(status: &str, target: i64, checks: &[CheckRow]) -> Actions {
    Actions {
        can_withdraw: can_withdraw(status),
        can_create_revision: can_create_revision(status),
        can_view_enterprise_plugin: status == "published" && target != 0,
        can_return: false,
        can_accept: false,
        can_reconcile: false,
        blocked_reasons: checks
            .iter()
            .filter(|c| {
                c.severity == "blocker" && matches!(c.status.as_str(), "blocked" | "failed")
            })
            .map(|c| c.check_code.clone())
            .collect(),
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    id: i64,
    check_code: String,
    title: String,
    severity: String,
    status: String,
    summary: Option<String>,
    evidence: Vec<String>,
    job_url: Option<String>,
    acknowledgement_required: bool,
    acknowledged: bool,
}
impl From<CheckRow> for Check {
    fn from(c: CheckRow) -> Self {
        Self {
            id: c.id,
            check_code: c.check_code,
            title: c.title,
            severity: c.severity,
            status: c.status,
            summary: text(&c.summary),
            evidence: c.evidence_json.0.project().unwrap_or_default(),
            job_url: text(&c.job_url),
            acknowledgement_required: c.acknowledgement_required,
            acknowledged: c.acknowledged,
        }
    }
}
#[derive(FromMysqlRow)]
struct EventRow {
    id: i64,
    event_type: String,
    actor_type: String,
    actor_name: String,
    message: String,
    payload_json: Json<Value>,
    created_at: NaiveDateTime,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Failure {
    job_name: String,
    stage: Option<String>,
    status: String,
    reason: Option<String>,
    job_url: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    id: i64,
    event_type: String,
    actor_type: String,
    actor_name: Option<String>,
    message: String,
    required_changes: Vec<String>,
    failure_details: Vec<Failure>,
    created_at: String,
}
impl From<EventRow> for Event {
    fn from(e: EventRow) -> Self {
        let required_changes = e.payload_json.0["requiredChanges"]
            .as_array()
            .into_iter()
            .flatten()
            .take(100)
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(500).collect())
            .collect();
        let failure_details = e.payload_json.0["failureDetails"]
            .as_array()
            .into_iter()
            .flatten()
            .take(50)
            .filter_map(|v| serde_json::from_value(v.clone()).ok())
            .collect();
        Self {
            id: e.id,
            event_type: e.event_type,
            actor_type: e.actor_type,
            actor_name: text(&e.actor_name),
            message: e.message,
            required_changes,
            failure_details,
            created_at: iso_datetime(e.created_at),
        }
    }
}
fn db_error(e: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%e,"publication detail read failed");
    FastApiError::internal()
}
fn missing() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Publication revision not found")
}

#[brz_http_server::get("/api/plugins/publication-requests/:request_id")]
async fn get_publication_request(
    #[inject(state)] state: &CatalogState,
    #[auth] user: FlexibleUser,
    request_id: i64,
    query: Query<Selection>,
) -> Result<Detail, FastApiError> {
    if query.revision.is_some_and(|v| v < 1) {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Input should be greater than or equal to 1",
        ));
    }
    load(&state.mysql, user.id.into(), request_id, query.revision).await
}
pub(super) async fn completed(
    tx: &mut impl MysqlTransaction,
    user_id: i64,
    id: i64,
) -> Result<Value, FastApiError> {
    let item = load(tx, user_id, id, None).await?;
    serde_json::to_value(item).map_err(db_error)
}

async fn load(
    mut db: impl MysqlExecutor,
    user_id: i64,
    id: i64,
    number: Option<i64>,
) -> Result<Detail, FastApiError> {
    let (r, labels) = header(&mut db, user_id, id).await?;
    let all: Vec<RevisionRow> = db
        .fetch_all(
            format!(
                "SELECT {REVISION_COLUMNS} FROM plugin_publication_revisions WHERE \
             plugin_publication_revisions.request_id = ? ORDER BY \
             plugin_publication_revisions.revision ASC"
            ),
            (id,),
        )
        .await
        .map_err(db_error)?;
    let current_index = all
        .binary_search_by_key(&r.current_revision, |row| row.revision)
        .ok()
        .filter(|&index| all[index].id == r.current_revision_id)
        .ok_or_else(missing)?;
    let selected_index = match number {
        Some(n) => all
            .binary_search_by_key(&n, |row| row.revision)
            .map_err(|_| missing())?,
        None => current_index,
    };
    let current = &all[current_index];
    let selected = &all[selected_index];
    let mut groups = checks(&mut db, id).await?;
    let active = groups.get(&current.id).map_or(&[][..], Vec::as_slice);
    let end = if super::TERMINAL_PUBLICATION_STATUSES.contains(&r.aggregate_status.as_str()) {
        r.updated_at
    } else {
        chrono::Utc::now().naive_utc()
    };
    let summary = super::summary::project(&r, labels, Some(current), active, end);
    let action_eligibility = actions(&r.aggregate_status, r.target_plugin_id, active);
    let revisions: Vec<_> = all
        .iter()
        .map(|row| revision(row, groups.get(&row.id).map_or(&[][..], Vec::as_slice)))
        .collect();
    let checks = groups.remove(&selected.id).unwrap_or_default();
    let events: Vec<EventRow> = db
        .fetch_all(
            "SELECT id,event_type,actor_type,actor_name,message,payload_json,created_at \
            FROM plugin_publication_events WHERE revision_id=? ORDER BY created_at,id",
            (selected.id,),
        )
        .await
        .map_err(db_error)?;
    Ok(Detail {
        summary,
        enterprise_plugin_id: nonzero(r.target_plugin_id),
        revision: revisions[selected_index].clone(),
        revisions,
        checks: checks.into_iter().map(Check::from).collect(),
        events: events.into_iter().map(Event::from).collect(),
        gitlab: gitlab(selected),
        action_eligibility,
    })
}

async fn header(
    db: &mut impl MysqlExecutor,
    user_id: i64,
    id: i64,
) -> Result<(RequestRow, super::summary::Labels), FastApiError> {
    let request: MysqlRow = db.fetch_optional(
        format!("SELECT {REQUEST_COLUMNS},plugins.display_name,plugins.name,plugins.slug,users.user_name,users.email \
            FROM plugin_publication_requests \
            LEFT JOIN plugins ON plugins.id=plugin_publication_requests.source_plugin_id \
            LEFT JOIN users ON users.id=plugin_publication_requests.submitter_user_id \
            WHERE plugin_publication_requests.id=? AND plugin_publication_requests.submitter_user_id=?"),
        (id,user_id),
    ).await.map_err(db_error)?.ok_or_else(||FastApiError::not_found("Publication request not found"))?;
    let labels = super::summary::Labels {
        plugin_name: request
            .get::<String>("display_name")
            .map_err(db_error)?
            .filter(|value| !value.is_empty())
            .or(request.get("name").map_err(db_error)?)
            .unwrap_or_default(),
        plugin_slug: request.get("slug").map_err(db_error)?.unwrap_or_default(),
        user_name: request
            .get("user_name")
            .map_err(db_error)?
            .unwrap_or_default(),
        email: request.get("email").map_err(db_error)?,
    };
    let r = RequestRow::from_mysql_row(request).map_err(db_error)?;
    Ok((r, labels))
}

async fn checks(
    db: &mut impl MysqlExecutor,
    id: i64,
) -> Result<std::collections::HashMap<i64, Vec<CheckRow>>, FastApiError> {
    // The detail includes every revision. Read all checks in one indexed join,
    // preserving check order within each revision.
    let rows: Vec<CheckRow> = db
        .fetch_all(
            format!(
                "SELECT {CHECK_COLUMNS} FROM plugin_publication_checks \
            JOIN plugin_publication_revisions r ON r.id=plugin_publication_checks.revision_id \
            WHERE r.request_id=? ORDER BY plugin_publication_checks.id"
            ),
            (id,),
        )
        .await
        .map_err(db_error)?;
    let mut groups = std::collections::HashMap::<i64, Vec<CheckRow>>::new();
    for check in rows {
        groups.entry(check.revision_id).or_default().push(check);
    }
    Ok(groups)
}

#[test]
fn submitter_actions_never_grant_administration() {
    let a = actions("awaiting_admin", 0, &[]);
    assert!(a.can_withdraw);
    assert!(!a.can_accept && !a.can_reconcile && !a.can_return);
    assert!(actions("closed", 0, &[]).can_create_revision);
    assert!(actions("published", 1, &[]).can_view_enterprise_plugin);
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(p, m)| *p == "/api/plugins/publication-requests/:request_id" && m & 2 != 0)
    );
}
