// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/loop-item-attachments/{attachment_id}/content` — read one
//! attachment's bytes.
//!
//! Mirrors `app.api.endpoints.deliveries.read_loop_item_attachment`:
//! `loop_item_attachment_provider_router.content(db, attachment_id, user_id)`
//! then a Starlette `Response(content, media_type=content_type,
//! headers={"Content-Disposition": f'inline; filename="{filename}"'})`.
//!
//! `LoopItemAttachmentProviderRouter.content` routes on the id prefix:
//! - `gitlab-`: the external provider's unified-storage object
//!   (`external_loop_item_provider.attachment_content`);
//! - otherwise `loop_item_service.attachment_content` — the local
//!   `LoopItemAttachment` row (`db.get`), the owning item's view access
//!   (`self.get`), then `delivery_storage.get_bytes(object_key)`.
use brz_http_server::{Binary, HttpResponse, StatusCode};
use sha2::{Digest, Sha256};

use crate::ProjectState;
use crate::delivery_storage;
use crate::loop_tasks::auth::FlexibleUser;
use crate::loop_tasks::http_error::HttpError;
use wegent_http_compat::content_type::content_type_value;

use super::external;
use super::handler::authorize_read;
use super::repository::{get_attachment, get_task_item};

/// `attachment.content_type or "application/octet-stream"`.
const DEFAULT_CONTENT_TYPE: &str = "application/octet-stream";

/// FastAPI resolves the flexible and optional session dependencies separately.
pub(super) struct Reader {
    pub(super) user: FlexibleUser,
    pub(super) session: bool,
}

impl brz_http_server::Authenticator<Reader> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<Reader, brz_http_server::AuthFailure> {
        let user: FlexibleUser =
            brz_http_server::Authenticator::<FlexibleUser>::authenticate(self, request).await?;
        let optional: Result<crate::auth::OptionalSessionUser, _> =
            brz_http_server::Authenticator::<crate::auth::OptionalSessionUser>::authenticate(
                self, request,
            )
            .await;
        Ok(Reader {
            session: optional.is_ok_and(|s| s.id == user.id),
            user,
        })
    }

    fn api_log_id<'a>(&'a self, reader: &'a Reader) -> Option<&'a dyn std::fmt::Display> {
        Some(&reader.user.user_name)
    }
}

#[brz_http_server::get("/api/v1/loop-item-attachments/:attachment_id/content", group = project_coordination)]
async fn read_loop_item_attachment(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: brz_mysql::RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    attachment_id: &str,
    #[auth] reader: Reader,
) -> Result<HttpResponse<Binary>, HttpError> {
    let (content, content_type, filename) = if attachment_id.starts_with("gitlab-") {
        // The external access check reads ORM entities (the grant provenance
        // rows and the caller's role), so replay must see their full
        // projections.
        external::attachment_content(state, &http, attachment_id, &reader.user).await?
    } else {
        local_attachment_content(&mysql, &http, attachment_id, &reader).await?
    };

    // `Response(media_type=content_type)`: Starlette appends `; charset=utf-8`
    // to a `text/` media type without an existing charset.
    let media_type = content_type_value(&content_type);
    let mut response = HttpResponse::new(Binary::new(content));
    response = response
        .header("content-type", media_type.as_ref())
        .map_err(header_error)?;
    // `headers={"Content-Disposition": f'inline; filename="{filename}"'}`.
    response = response
        .header("content-disposition", &content_disposition(&filename))
        .map_err(header_error)?;
    Ok(response)
}

async fn local_attachment_content(
    mysql: &impl brz_mysql::Mysql,
    http: &brz_http::RequestHttp<'_>,
    attachment_id: &str,
    reader: &Reader,
) -> Result<(Vec<u8>, String, String), HttpError> {
    let attachment = authorized_attachment(mysql, attachment_id, reader, false).await?;
    // `delivery_storage.get_bytes(attachment.object_key)`.
    let object_key = attachment
        .object_key
        .as_deref()
        .filter(|key| !key.is_empty())
        .ok_or_else(internal_error)?;
    // Use a bounded identifier without exposing the filename or object key.
    delivery_storage::bucket_init_checkpoint(|| {
        format!("loop-items/attachments/{:x}", Sha256::digest(attachment_id))
    })
    .await;
    let content = delivery_storage::read_object(http, object_key)
        .await
        .map_err(|_| internal_error())?;

    let content_type = attachment
        .content_type
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_CONTENT_TYPE.to_string());
    // The source interpolates the raw column value into the header, so a
    // `None` display name renders as the literal `None`.
    let filename = attachment
        .display_name
        .unwrap_or_else(|| "None".to_string());
    Ok((content, content_type, filename))
}

pub(crate) fn content_disposition(filename: &str) -> String {
    if filename.bytes().all(|c| (32..=126).contains(&c)) {
        let escaped = filename.replace('\\', "\\\\").replace('"', "\\\"");
        format!("inline; filename=\"{escaped}\"")
    } else {
        format!(
            "inline; filename*=UTF-8''{}",
            wegent_storage::s3_presign::uri_encode(filename, true)
        )
    }
}

/// 404 `{"detail": "TODO attachment not found"}` (`_get_attachment`).
fn attachment_not_found() -> HttpError {
    HttpError::new(StatusCode::NOT_FOUND, "TODO attachment not found")
}

/// The source's unhandled storage failure (`DeliveryObjectNotFoundError` /
/// `DeliveryStorageUnavailableError`) renders as a 500.
fn internal_error() -> HttpError {
    HttpError::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
}

/// A rejected header value is the source's unhandled 500.
fn header_error(error: brz_http_server::HeaderBlockError) -> HttpError {
    HttpError::new(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_disposition_matches_the_source_f_string() {
        assert_eq!(
            content_disposition("image.png"),
            "inline; filename=\"image.png\""
        );
    }
}

async fn authorized_attachment(
    mysql: &impl brz_mysql::Mysql,
    attachment_id: &str,
    reader: &Reader,
    edit: bool,
) -> Result<super::repository::AttachmentContentRow, HttpError> {
    // `_get_attachment`: `db.get(LoopItemAttachment, attachment_id)`.
    let attachment = get_attachment(mysql, attachment_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(attachment_not_found)?;

    // `self.get(db, attachment.loop_item_id, user_id)`. A null/orphan
    // `loop_item_id` matches no item row and is the source's 404.
    let item_id = attachment
        .loop_item_id
        .as_deref()
        .ok_or_else(HttpError::todo_not_found)?;
    let item = get_task_item(mysql, item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    if edit && item.project().is_some() {
        super::upload::require_edit(mysql, &item, reader.user.id).await?;
    } else {
        authorize_read(mysql, &item, reader).await?;
    }
    Ok(attachment)
}

#[brz_http_server::get("/api/v1/loop-item-attachments/:attachment_id/access", group = project_coordination)]
async fn access_loop_item_attachment(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: brz_mysql::RequestMysql<'_>,
    attachment_id: &str,
    #[auth] user: crate::auth::SessionUser,
) -> Result<serde_json::Value, HttpError> {
    if attachment_id.starts_with("gitlab-") {
        let (item_id, _) = external::decode_attachment_id(attachment_id)?;
        external::require_external_access(state, &item_id, &user).await?;
    } else {
        let reader = Reader {
            user: FlexibleUser(user.0),
            session: true,
        };
        authorized_attachment(&mysql, attachment_id, &reader, false).await?;
    }
    Ok(
        serde_json::json!({"url": format!("wegent://attachments/{attachment_id}"), "expires_in_seconds": 0}),
    )
}

#[brz_http_server::delete("/api/v1/loop-item-attachments/:attachment_id", group = project_coordination)]
async fn delete_loop_item_attachment(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: brz_mysql::RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    attachment_id: &str,
    #[auth] reader: Reader,
) -> Result<brz_http_server::Response, crate::http_compat::FastApiError> {
    use brz_mysql::Mysql;
    if attachment_id.starts_with("gitlab-") {
        external::feedback::delete_by_id(
            &state.external_issue_reads(&http),
            None,
            reader.user.id,
            attachment_id,
        )
        .await?;
    } else {
        let row = authorized_attachment(&mysql, attachment_id, &reader, true).await?;
        if let Some(key) = row.object_key.as_deref().filter(|k| !k.is_empty()) {
            delivery_storage::delete_object(&http, key)
                .await
                .map_err(|_| internal_error())?;
        }
        mysql.execute("DELETE FROM loop_items WHERE id=? AND loop_item_id=? AND resource_type='attachment'",
            (attachment_id, row.loop_item_id.as_deref().ok_or_else(HttpError::todo_not_found)?)).await.map_err(HttpError::internal)?;
    }
    Ok(brz_http_server::Response::empty(StatusCode::NO_CONTENT))
}

#[test]
fn attachment_access_and_removal_registered() {
    let routes = crate::registered_routes();
    for (path, method) in [
        ("/api/v1/loop-item-attachments/:attachment_id/access", 2),
        ("/api/v1/loop-item-attachments/:attachment_id", 1),
    ] {
        assert!(
            routes.iter().any(|(p, m)| *p == path && m & method != 0),
            "{path}"
        );
    }
}
