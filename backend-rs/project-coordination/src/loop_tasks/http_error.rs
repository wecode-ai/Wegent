// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! HTTP error mapping for the loop-item tasks API.
//!
//! Mirrors the source FastAPI `HTTPException` responses: JSON body
//! `{"detail": ...}` with the mapped status code.
use crate::http_compat::FastApiError;
use brz_http_server::{EphemeralBytesArena, IntoHttpError, Response, StatusCode};

/// A mapped HTTP error carrying the source-compatible status and detail.
#[derive(Debug)]
pub struct HttpError(Box<FastApiError>);

impl HttpError {
    /// A mapped error with an explicit status and detail.
    pub fn new(status: StatusCode, detail: impl Into<String>) -> Self {
        Self(Box::new(FastApiError::detail(status, detail.into())))
    }

    /// `404 "Cloud context not found"` (`find_cloud_context`).
    pub fn cloud_context_not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "Cloud context not found")
    }

    /// `404 "TODO not found"` (loop item and shadow paths).
    pub fn todo_not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "TODO not found")
    }

    /// `404 "Cloud project not found"` (`require_cloud_project_role`).
    pub fn cloud_project_not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "Cloud project not found")
    }

    /// `403 "Invalid cloud project role"` (unknown membership role).
    pub fn invalid_cloud_project_role() -> Self {
        Self::new(StatusCode::FORBIDDEN, "Invalid cloud project role")
    }

    /// `403 "Insufficient permission"` (`has_permission` failure).
    pub fn insufficient_permission() -> Self {
        Self::new(StatusCode::FORBIDDEN, "Insufficient permission")
    }

    /// `404 "Linked TODO not found"` (`find_for_runtime_task`).
    pub fn linked_todo_not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "Linked TODO not found")
    }

    /// `500 Internal Server Error` (dependency or unexpected failure).
    pub fn internal(error: brz_mysql::MysqlError) -> Self {
        tracing::error!(%error, "loop-items database dependency failure");
        Self::internal_detail()
    }

    /// `500 Internal Server Error` for an unexpected source failure that does
    /// not carry a database error.
    pub fn internal_detail() -> Self {
        Self(Box::new(FastApiError::unhandled()))
    }

    /// Convert to the shared FastAPI-compatible error, for callers outside the
    /// loop-tasks route that reuse the same projection.
    pub fn into_fastapi(self) -> crate::http_compat::FastApiError {
        *self.0
    }
}

impl IntoHttpError for HttpError {
    fn into_http_error(self, arena: &EphemeralBytesArena) -> Response {
        self.into_fastapi().into_http_error(arena)
    }
}

impl From<HttpError> for crate::http_compat::FastApiError {
    fn from(error: HttpError) -> Self {
        error.into_fastapi()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn database_errors_use_the_global_handler_only_for_unhandled_failures() {
        let error: FastApiError = HttpError::internal(brz_mysql::MysqlError::RowNotFound).into();
        assert_eq!(
            error.body_json(),
            serde_json::json!({"error_code":500,"detail":"Internal server error"})
        );
        let explicit = HttpError::new(StatusCode::INTERNAL_SERVER_ERROR, "explicit");
        assert_eq!(
            explicit.into_fastapi().body_json(),
            serde_json::json!({"detail":"explicit"})
        );
    }
}
