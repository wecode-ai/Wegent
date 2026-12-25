// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Event subscriptions expose a webhook secret only to project maintainers.
mod catalog;
mod input;
mod write;
use super::{
    ApiResult, FastApiError, SessionUser, StatusCode, datetime_is_unset, internal_error, invalid,
    parse_project_id, text,
};
use crate::project_store::LIVE;
use brz_http_server::Query;
use brz_mysql::{FromMysqlRow, Json, Mysql, RequestMysql};
use chrono::NaiveDateTime;
use serde::Deserialize;
use serde_json::{Value, json};

const COLUMNS: &str = "id, public_id, name, status, source, created_by_user_id, metadata, due_at, version, created_at, updated_at";

#[derive(FromMysqlRow)]
struct Hook {
    created_by_user_id: Option<i64>,
    id: String,
    public_id: Option<String>,
    name: Option<String>,
    status: Option<String>,
    source: Option<String>,
    metadata: Option<Json<Value>>,
    due_at: Option<NaiveDateTime>,
    version: i64,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
}

async fn maintainer(mysql: &impl Mysql, project: i64, user: i32) -> ApiResult<()> {
    let row: Option<(Option<i64>, Option<i64>)> = mysql
        .fetch_optional(
            crate::cloud_projects::project_permission_statement(user, project),
            (),
        )
        .await
        .map_err(internal_error)?;
    let role = row
        .and_then(|(_, p)| p)
        .and_then(crate::cloud_projects::role_for_priority)
        .ok_or_else(super::cloud_project_not_found)?;
    if !super::has_permission(role, "Maintainer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(())
}

fn origin(host: Option<&str>, scheme: Option<&str>) -> String {
    let scheme = if scheme == Some("https") {
        "https"
    } else {
        "http"
    };
    format!("{scheme}://{}", host.unwrap_or("localhost"))
}

impl Hook {
    fn view(self, project: &str, base: &str) -> Value {
        let meta = self.metadata.map(|v| v.0).unwrap_or_default();
        let source = text(&meta["source_type"])
            .or(self.source.as_deref())
            .unwrap_or("")
            .trim();
        let def = catalog::SOURCES
            .iter()
            .find(|d| d.source_type == source)
            .unwrap_or_else(|| catalog::SOURCES.last().unwrap());
        let mode = text(&meta["collection_mode"])
            .map(str::trim)
            .filter(|mode| matches!(*mode, "poll" | "internal" | "hybrid"))
            .unwrap_or("webhook");
        let r = &meta["resource"];
        let url = self
            .public_id
            .filter(|id| !id.is_empty() && matches!(mode, "webhook" | "hybrid"))
            .map(|id| format!("{base}/api/v1/incoming-hooks/{id}"));
        json!({
            "id":self.id,"projectId":project,"name":self.name.unwrap_or_default(),"status":self.status.as_deref().filter(|s|!s.is_empty()).unwrap_or("disabled"),
            "sourceType":def.source_type,"collectionMode":mode,
            "resource":{"resourceType":text(&r["resource_type"]).unwrap_or(def.resource_types[0]),"instanceUrl":r["instance_url"],"externalId":r["external_id"],"path":r["path"],"url":r["url"],"displayName":r["display_name"]},
            "webhookUrl":url,"pollIntervalSeconds":meta["poll"]["interval_seconds"].as_i64(),
            "credentialRef":text(&meta["credential_ref"]),"health":meta["health"].as_object().cloned().unwrap_or_default(),
            "lastEventAt":text(&meta["last_event_at"]).filter(|s|crate::project_store::parse_iso_datetime(s).is_some()),
            "nextPollAt":self.due_at.filter(|t|!datetime_is_unset(*t)),"version":self.version,
            "createdAt":self.created_at,"updatedAt":self.updated_at
        })
    }
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id/incoming-hooks", group = project_coordination)]
async fn list(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[header("host")] host: Option<&str>,
    #[header("x-forwarded-proto")] scheme: Option<&str>,
    #[auth] user: SessionUser,
) -> ApiResult<Vec<Value>> {
    maintainer(&mysql, parse_project_id(project_id)?, user.id).await?;
    let base = origin(host, scheme);
    let rows:Vec<Hook>=mysql.fetch_all(format!("SELECT {COLUMNS} FROM loop_items WHERE cloud_project_id=? AND resource_type='incoming_hook' AND {LIVE} ORDER BY created_at ASC"),(project_id,)).await.map_err(internal_error)?;
    Ok(rows
        .into_iter()
        .map(|row| row.view(project_id, &base))
        .collect())
}

#[derive(Deserialize)]
struct EventQuery {
    limit: Option<i64>,
}

#[derive(FromMysqlRow)]
struct Event {
    id: String,
    source: Option<String>,
    status: Option<String>,
    description: Option<String>,
    metadata: Option<Json<Value>>,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
}
impl Event {
    fn view(self, hook: &str) -> Value {
        let meta = self.metadata.map(|v| v.0).unwrap_or_default();
        let status = match self.status.as_deref() {
            Some("queued") => "received",
            Some("dispatching") => "processing",
            Some("retrying" | "") | None => "failed",
            Some(s) => s,
        };
        let normalized: Vec<_> = meta["normalized_events"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| v.is_object())
            .collect();
        let runs: Vec<_> = meta["matched_runs"]
            .as_array()
            .into_iter()
            .flatten()
            .map(wegent_python_compat::json_compat::python_str)
            .collect();
        json!({"id":self.id,"subscriptionId":hook,"sourceType":self.source.as_deref().filter(|v|!v.is_empty()).unwrap_or("unknown"),
            "collectionMode":text(&meta["collection_mode"]).unwrap_or("unknown"),"status":status,"normalizedEvents":normalized,"matchedRuns":runs,
            "reason":text(&meta["reason"]).or(self.description.as_deref().filter(|v|!v.is_empty())),
            "attemptCount":meta["attempt_count"].as_i64().unwrap_or_default(),"createdAt":self.created_at,"updatedAt":self.updated_at})
    }
}

fn missing() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Event subscription not found")
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id/incoming-hooks/:hook_id/events", group = project_coordination)]
async fn events(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    hook_id: &str,
    query: Query<EventQuery>,
    #[auth] user: SessionUser,
) -> ApiResult<Vec<Value>> {
    let limit = query.0.limit.unwrap_or(50);
    if !(1..=200).contains(&limit) {
        return Err(invalid("limit must be between 1 and 200"));
    }
    maintainer(&mysql, parse_project_id(project_id)?, user.id).await?;
    let _:brz_mysql::MysqlRow=mysql.fetch_optional(format!("SELECT id FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='incoming_hook' AND {LIVE}"),(hook_id,project_id)).await.map_err(internal_error)?.ok_or_else(missing)?;
    let sql = format!(
        "SELECT id, source, status, description, created_at, updated_at,
         JSON_OBJECT('collection_mode',metadata->'$.collection_mode',
                     'normalized_events',metadata->'$.normalized_events',
                     'matched_runs',metadata->'$.matched_runs',
                     'reason',metadata->'$.reason',
                     'attempt_count',metadata->'$.attempt_count') AS metadata
         FROM loop_items WHERE parent_id=? AND resource_type='incoming_event' AND {LIVE}
         ORDER BY created_at DESC LIMIT {limit}"
    );
    let rows: Vec<Event> = mysql
        .fetch_all(sql, (hook_id,))
        .await
        .map_err(internal_error)?;
    Ok(rows.into_iter().map(|row| row.view(hook_id)).collect())
}

#[test]
fn subscription_routes_registered() {
    let routes = crate::registered_routes();
    for (path, method) in [
        ("/api/v1/cloud-projects/event-sources/catalog", 2),
        ("/api/v1/cloud-projects/:project_id/incoming-hooks", 34),
        (
            "/api/v1/cloud-projects/:project_id/incoming-hooks/:hook_id",
            17,
        ),
        (
            "/api/v1/cloud-projects/:project_id/incoming-hooks/:hook_id/rotate",
            32,
        ),
        (
            "/api/v1/cloud-projects/:project_id/incoming-hooks/:hook_id/events",
            2,
        ),
    ] {
        let actual = routes
            .iter()
            .filter(|(p, _)| *p == path)
            .fold(0, |mask, (_, m)| mask | m);
        assert_eq!(actual & method, method, "{path}");
    }
}
