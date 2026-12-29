// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/users/quick-launch` (source
//! `app.api.endpoints.users.get_user_quick_launch`): homepage launchers split
//! into system functions (from the `quick_launch_functions` system config)
//! and user favorite agents (from `preferences.quick_access.teams`).

pub mod handler;
pub mod repository;

/// Only enabled functions with a live Team may supply attachment templates.
pub async fn preset_attachment_ids(
    mysql: &brz_mysql::MysqlService,
    function_id: &str,
    preset_id: &str,
) -> Result<Vec<i64>, wegent_http_compat::FastApiError> {
    use wegent_http_compat::FastApiError;
    let cfg = repository::quick_launch_system_config(mysql)
        .await
        .map_err(|_| FastApiError::internal())?
        .map(|r| r.system_configs_config_value.0.to_value())
        .unwrap_or_default();
    let function = cfg["functions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(wegent_quick_launch::function_config_from_value)
        .find(|f| f.id == function_id && f.enabled)
        .ok_or_else(|| FastApiError::not_found("Quick launch function not found"))?;
    if repository::team_kind_by_id(mysql, function.team_id)
        .await
        .map_err(|_| FastApiError::internal())?
        .is_none()
    {
        return Err(FastApiError::not_found(
            "Quick launch target team not found",
        ));
    }
    function
        .input_presets
        .into_iter()
        .find(|p| p.id == preset_id)
        .map(|p| p.source_attachment_ids)
        .ok_or_else(|| FastApiError::not_found("Quick launch preset not found"))
}
