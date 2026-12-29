// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Daily visit reports for a site accessible to the authenticated user.
use std::collections::BTreeMap;

use brz_http_server::{HttpResponse, Query, StatusCode};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    application_types::render_datetime,
    environment::quote,
    upstream::{SitesClient, SitesError},
};
use crate::{auth::SessionUser, http_compat::FastApiError};

type Parameters = BTreeMap<String, Vec<String>>;

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    start_date: NaiveDate,
    end_date: NaiveDate,
    project_id: String,
    timezone: String,
    totals: Counts,
    daily: Vec<Day>,
    queried_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    pv: u64,
    uv: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Day {
    pv: u64,
    uv: u64,
    date: NaiveDate,
}

fn validation(message: &str) -> FastApiError {
    FastApiError::json_body(
        StatusCode::BAD_REQUEST,
        json!({
            "detail":{"code":"VALIDATION_ERROR","message":message}
        }),
    )
}

fn dates(params: &Parameters, today: NaiveDate) -> Result<(NaiveDate, NaiveDate), FastApiError> {
    let missing: Vec<_> = ["start_date", "end_date"]
        .into_iter()
        .filter(|key| !params.contains_key(*key))
        .map(
            |key| json!({"type":"missing","loc":["query",key],"msg":"Field required","input":null}),
        )
        .collect();
    if !missing.is_empty() {
        return Err(FastApiError::request_validation(Value::Array(missing)));
    }
    if params.len() != 2 || params.values().any(|values| values.len() != 1) {
        return Err(validation("Only start_date and end_date are accepted"));
    }
    let invalid = || validation("请选择有效日期，最多查询 31 天且不能选择未来日期");
    let parse = |key: &str| {
        let raw = &params[key][0];
        raw.parse::<NaiveDate>()
            .ok()
            .filter(|d| raw.len() == 10 && d.to_string() == *raw && !raw.starts_with("0000"))
            .ok_or_else(invalid)
    };
    let start = parse("start_date")?;
    let end = parse("end_date")?;
    if !(0..31).contains(&(end - start).num_days()) || end > today {
        return Err(invalid());
    }
    Ok((start, end))
}

fn report(payload: Value, siteid: &str, start: NaiveDate, end: NaiveDate) -> Option<Report> {
    let mut report: Report = serde_json::from_value(payload).ok()?;
    let totals = &report.totals;
    if report.project_id != siteid
        || report.start_date != start
        || report.end_date != end
        || report.timezone != "Asia/Shanghai"
        || report.daily.len() as i64 != (end - start).num_days() + 1
        || totals.pv > 9_007_199_254_740_991
        || totals.uv > totals.pv
    {
        return None;
    }
    let mut pv = 0;
    let mut uv = 0;
    for (i, day) in report.daily.iter().enumerate() {
        if day.date != start + Duration::days(i as i64)
            || day.pv > totals.pv
            || day.uv > day.pv
            || day.uv > totals.uv
        {
            return None;
        }
        pv += day.pv;
        uv += day.uv;
    }
    if pv != totals.pv || uv < totals.uv {
        return None;
    }
    DateTime::parse_from_rfc3339(&report.queried_at).ok()?;
    report.queried_at = render_datetime(&Value::String(report.queried_at))?;
    Some(report)
}

#[brz_http_server::get("/api/sites/:siteid/analytics")]
async fn get_site_analytics(
    #[inject(sites)] client: &SitesClient,
    #[auth] current_user: SessionUser,
    siteid: &str,
    query: Query<Parameters>,
) -> Result<HttpResponse<Report>, FastApiError> {
    let today = (Utc::now() + Duration::hours(8)).date_naive();
    let (start, end) = dates(&query, today)?;
    let path = format!("/api/v1/projects/{}/analytics", quote(siteid));
    let payload = client
        .get_json(
            "http://sites/api/v1/projects/analytics",
            &path,
            &[
                ("start_date", start.to_string()),
                ("end_date", end.to_string()),
            ],
            &current_user.user_name,
        )
        .await
        .map_err(SitesError::into_fastapi_error)?;
    let body = payload
        .and_then(|v| report(v, siteid, start, end))
        .ok_or_else(|| SitesError::UpstreamUnavailable.into_fastapi_error())?;
    HttpResponse::new(body)
        .header("cache-control", "no-store")
        .map_err(|_| FastApiError::unhandled())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_one_to_31_days_and_rejects_duplicate_or_unknown_keys() {
        let valid = |q| {
            let params = brz_http_server::__private::query_object::<Parameters>(Some(q)).unwrap();
            dates(&params, "2026-03-31".parse().unwrap()).is_ok()
        };
        assert!(valid("start_date=2026-03-01&end_date=2026-03-31"));
        assert!(valid("start_date=2026-03-01&end_date=2026-03-01"));
        for q in [
            "start_date=2026-02-28&end_date=2026-03-31",
            "start_date=2026-03-24&end_date=2026-04-01",
            "start_date=2026-03-01&end_date=2026-03-31&extra=1",
            "start_date=2026-03-01&end_date=2026-03-31&end_date=2026-03-31",
            "start_date=2026-03-01",
            "start_date=2026-03-02&end_date=2026-03-01",
        ] {
            assert!(!valid(q));
        }
    }

    #[test]
    fn checks_identity_daily_coverage_distinct_visits_and_aware_timestamp() {
        let input = json!({"project_id":"example","start_date":"2026-03-01","end_date":"2026-03-02",
            "timezone":"Asia/Shanghai","totals":{"pv":6,"uv":3},
            "daily":[{"pv":4,"uv":3,"date":"2026-03-01"},{"pv":2,"uv":1,"date":"2026-03-02"}],
            "queried_at":"2026-03-03T12:00:00.125Z"});
        let parse = |v| {
            report(
                v,
                "example",
                "2026-03-01".parse().unwrap(),
                "2026-03-02".parse().unwrap(),
            )
        };
        assert_eq!(
            parse(input.clone()).unwrap().queried_at,
            "2026-03-03T12:00:00.125000Z"
        );
        for (path, bad) in [
            ("/project_id", json!("other")),
            ("/totals/pv", json!(7)),
            ("/totals/uv", json!(2)),
            ("/totals/uv", json!(5)),
            ("/daily/1/date", json!("2026-03-01")),
            ("/daily/1/uv", json!("1")),
            ("/queried_at", json!("2026-03-03T12:00:00")),
        ] {
            let mut v = input.clone();
            *v.pointer_mut(path).unwrap() = bad;
            assert!(parse(v).is_none());
        }
    }
}
