// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Release timestamps and MySQL text literals for SQLAlchemy-compatible writes.
use crate::http_compat::FastApiError;

pub(super) fn literal(value: &str) -> String {
    wegent_backend_persistence::sql_support::quote_sql_literal(value)
        .replace('"', "\\\"")
        .replace('\x1a', "\\Z")
}

pub(super) fn document(value: &serde_json::Value) -> String {
    literal(&crate::json_compat::python_json_value(value))
}
pub(super) async fn local_stamp(_site: &str) -> Result<String, FastApiError> {
    let now = chrono::Local::now().naive_local().and_utc();
    Ok(super::sql_datetime(now.naive_utc()))
}

pub(super) async fn stamp(_site: &str) -> Result<String, FastApiError> {
    let now = chrono::Utc::now();
    Ok(super::sql_datetime(now.naive_utc()))
}
