// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{ApiError, ApiResult, Deserialize, StatusCode};
use brz_http_server::Binary;
use brz_mysql::MysqlService;

#[derive(Deserialize)]
struct AttachmentRead {
    context_id: i64,
    owner_id: i64,
    storage_key: String,
}

// The knowledge service checks document policy before calling. Re-read the
// same owner's row and never dereference a storage key supplied by the caller.
#[brz_http_server::post("/uds/attachments/content", group = ipc, access = public)]
async fn content(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    input: AttachmentRead,
) -> ApiResult<Binary> {
    let missing = || ApiError::new(StatusCode::NOT_FOUND, "attachment unavailable");
    let context = crate::get_context_optional_with_user(mysql, input.context_id, input.owner_id)
        .await
        .map_err(super::db_error)?
        .filter(|row| row.context_type == "attachment" && row.storage_key() == input.storage_key)
        .ok_or_else(missing)?;
    let minio = crate::MinioConfig::from_env();
    crate::get_attachment_binary_data(mysql, attachment_http, minio.as_ref(), &context)
        .await
        .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "attachment read failed"))?
        .map(Binary::new)
        .ok_or_else(missing)
}
