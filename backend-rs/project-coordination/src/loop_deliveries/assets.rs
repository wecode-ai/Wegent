// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError, FlexibleUser, ProjectState, internal_error, require_loop_item_access};
use crate::{auth::SessionUser, delivery_storage};
use brz_http_server::HttpResponse;
use brz_mysql::{FromMysqlRow, Mysql};

#[derive(FromMysqlRow)]
struct Asset {
    loop_item_id: String,
    object_key: String,
    filename: String,
    content_type: Option<String>,
}

async fn delivered_asset(mysql: &impl Mysql, id: &str, user: i32) -> Result<Asset, FastApiError> {
    let asset:Asset=mysql.fetch_optional(
        "SELECT d.loop_item_id,a.object_key,COALESCE(NULLIF(a.display_name,''),a.relative_path) AS filename,a.content_type
         FROM loop_items a JOIN loop_items d ON d.id=a.delivery_id
         WHERE a.id=? AND a.resource_type='delivery_asset' AND d.resource_type='delivery' AND d.status='delivered'",
        (id,)
    ).await.map_err(internal_error)?.ok_or_else(||FastApiError::not_found("Delivery asset not found"))?;
    require_loop_item_access(mysql, &asset.loop_item_id, user).await?;
    Ok(asset)
}

#[brz_http_server::get("/api/v1/delivery-assets/:asset_id/access",group=project_coordination)]
async fn access_delivery_asset(
    #[inject(state)] state: &ProjectState,
    asset_id: &str,
    #[auth] user: FlexibleUser,
) -> Result<serde_json::Value, FastApiError> {
    let asset = delivered_asset(&state.mysql, asset_id, user.id).await?;
    let url = delivery_storage::download_url(&state.attachment_http, &asset.object_key)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(
        serde_json::json!({"url":url,"expires_in_seconds":delivery_storage::DOWNLOAD_URL_EXPIRES_SECONDS}),
    )
}

#[brz_http_server::get("/api/v1/delivery-assets/:asset_id/content",group=project_coordination)]
async fn read_delivery_asset(
    #[inject(state)] state: &ProjectState,
    asset_id: &str,
    #[auth] user: SessionUser,
) -> Result<HttpResponse<delivery_storage::DownloadStream>, FastApiError> {
    let asset = delivered_asset(&state.mysql, asset_id, user.id).await?;
    delivery_storage::inline_content(
        &state.attachment_http,
        &asset.object_key,
        &asset.filename,
        asset.content_type.as_deref(),
    )
    .await
}

#[test]
fn delivery_asset_routes_registered() {
    for path in [
        "/api/v1/delivery-assets/:asset_id/access",
        "/api/v1/delivery-assets/:asset_id/content",
    ] {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(p, m)| *p == path && m & 2 != 0),
            "{path}"
        );
    }
}
