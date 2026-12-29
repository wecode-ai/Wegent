// SPDX-License-Identifier: Apache-2.0
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_channel_streaming::messager_config::{decrypt_channel_config, dingtalk_credentials};
use wegent_http_compat::FastApiError;
use wegent_identity::auth::AdminUser;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

fn extra_info(spec: &Value) -> Option<Value> {
    let config = decrypt_channel_config(spec).ok()?;
    let (client_id, _) = dingtalk_credentials(&config)?;
    let prefix = client_id.chars().take(8).collect::<String>();
    Some(json!({"client_id":format!("{prefix}..."),
            "use_ai_card":config["use_ai_card"].as_bool().unwrap_or(true),
            "default_team_id":spec["defaultTeamId"].as_i64().unwrap_or(0)}))
}
#[brz_http_server::post("/api/admin/im-channels/:channel_id/restart")]
async fn restart_im_channel(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(dingtalk_channels)] channels: &Arc<std::sync::OnceLock<super::ChannelStatus>>,
    #[auth] _admin: AdminUser,
    channel_id: i64,
) -> Result<Value, FastApiError> {
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {channel_id} \
         AND kinds.kind = 'Messager' AND kinds.user_id = 0 AND kinds.is_active = true LIMIT 1"
    );
    let row: KindRow = mysql
        .fetch_optional(sql, ())
        .await
        .map_err(|_| FastApiError::unhandled())?
        .ok_or_else(|| {
            FastApiError::not_found(format!("IM channel with id {channel_id} not found"))
        })?;
    let spec = &row.json.0["spec"];
    if !spec["isEnabled"].as_bool().unwrap_or(true) {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Cannot restart a disabled channel. Enable it first.",
        ));
    }
    let kind = spec["channelType"].as_str().unwrap_or("dingtalk");
    let mut success = false;
    let mut status = None;
    if kind == "dingtalk"
        && let Some(manager) = channels.get()
    {
        success = manager.restart(channel_id).await.unwrap_or_else(|error| {
            tracing::warn!(channel_id,%error,
            "IM channel restart failed");
            false
        });
        status = manager.connection_status(channel_id);
    }
    let error = (status.is_none() && !success).then_some("Channel not running");
    Ok(json!({"id":row.id,
            "name":row.name,
            "channel_type":kind,
            "is_enabled":true,
            "is_connected":status.is_some_and(|s|s.0),
            "last_error":error,
            "uptime_seconds":status.map(|s|s.1),
            "extra_info":status.and_then(|_|extra_info(spec))}))
}
