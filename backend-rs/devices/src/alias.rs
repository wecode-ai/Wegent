// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::{DevicesState, auth::SessionUser, device_upgrade::owned_active_device};
use serde_json::{Value, json};
use wegent_http_compat::{
    FastApiError,
    validation::{Issue, Rule, required, validate},
};

fn alias(body: &mut Value) -> Result<&str, FastApiError> {
    let rule = Rule::After(&Rule::Short(100), |value| {
        if value.as_str() == Some("") {
            return Err(Issue::new(
                "string_too_short",
                "String should have at least 1 character",
            )
            .context(json!({"min_length":1})));
        }
        Ok(())
    });
    validate(body, &[required("alias", rule)])?;
    body["alias"].as_str().ok_or_else(FastApiError::internal)
}

#[brz_http_server::put("/api/devices/:device_id/alias")]
async fn update_alias(
    #[inject(state)] state: &DevicesState,
    #[auth] user: SessionUser,
    device_id: String,
    body: Value,
) -> Result<Value, FastApiError> {
    let mut body = body;
    let alias = alias(&mut body)?;
    let owner = i64::from(user.id);
    let missing = || FastApiError::not_found(format!("Device '{device_id}' not found"));
    let device = owned_active_device(&state.mysql, owner, &device_id)
        .await?
        .ok_or_else(missing)?;
    // Patch both objects on the writer to preserve concurrent device heartbeats.
    let sql = "UPDATE kinds SET json=JSON_SET(JSON_INSERT(json,'$.spec',JSON_OBJECT(),'$.metadata',JSON_OBJECT()),\
        '$.spec.displayName',?,'$.metadata.displayName',?), updated_at=NOW() \
        WHERE id=? AND user_id=? AND kind='Device' AND namespace='default' AND is_active=1";
    let updated = state
        .mysql
        .execute(sql, (alias, alias, device.id, owner))
        .await
        .map_err(|error| {
            tracing::error!(%error,"device alias update failed");
            FastApiError::unhandled()
        })?;
    // MySQL can report zero changed rows for an identical alias within one second.
    if updated.rows_affected == 0
        && (device.json["spec"]["displayName"] != alias
            || device.json["metadata"]["displayName"] != alias)
    {
        return Err(missing());
    }
    Ok(json!({"message":format!("Device alias updated to '{alias}'"),"alias":alias}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn alias_length_counts_unicode_characters_and_preserves_spaces() {
        assert!(crate::registered_routes().contains(&("/api/devices/:device_id/alias", 64)));
        for mut invalid in [
            json!({}),
            json!({"alias":""}),
            json!({"alias":2}),
            json!({"alias":"名".repeat(101)}),
        ] {
            assert!(alias(&mut invalid).is_err());
        }
        let name = format!(" {}", "名".repeat(99));
        assert_eq!(alias(&mut json!({"alias":name})).unwrap(), name);
    }
}
