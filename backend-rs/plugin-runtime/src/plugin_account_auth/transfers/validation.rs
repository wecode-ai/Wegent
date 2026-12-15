//! Validate durable escrow receipts independently of newer pending login intents.
use super::super::{local_lifecycle, recovery};
use super::*;

/// `PluginAuthTransferService._validated` (without `allow_aborted`).
pub(in crate::plugin_account_auth) async fn validated<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
    device_id: &str,
    spec: &Value,
) -> Result<(DeviceKindRow, Value), AuthFailure> {
    validate_binding_and_plugin(transaction, user_id, device_id, spec, false).await
}

pub(super) async fn validate_binding_and_plugin<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
    device_id: &str,
    spec: &Value,
    allow_aborted: bool,
) -> Result<(DeviceKindRow, Value), AuthFailure> {
    recovery::validate_intent(transaction, user_id, spec).await?;
    // A transfer has already consumed its validated authorization intent when
    // escrow was staged. A newer pending login must not invalidate that receipt.
    let binding = route::device_binding_on(transaction, user_id, device_id)
        .await
        .map_err(binding_failure)?;
    if spec["device_id"] != binding.logical_device_id
        || Some(&binding.document) != spec.get("binding")
    {
        return Err(AuthFailure::Refusal(
            "plugin_auth_migration_device_mismatch",
        ));
    }
    if !allow_aborted && spec["state"] == "aborted" {
        return Err(AuthFailure::Refusal("plugin_auth_source_changed"));
    }
    let plugin_id = spec
        .get("installed_plugin_id")
        .and_then(Value::as_i64)
        .ok_or(AuthFailure::Internal)?;
    let connector_slug = spec
        .get("connector_slug")
        .and_then(Value::as_str)
        .ok_or(AuthFailure::Internal)?;
    if spec["automatic"] == true
        && !local_lifecycle::local_sync_enabled(
            transaction,
            user_id,
            spec["source_identity"]
                .as_str()
                .ok_or(AuthFailure::Internal)?,
            connector_slug,
        )
        .await
        .map_err(|_| AuthFailure::Internal)?
    {
        return Err(AuthFailure::Refusal("plugin_auth_sync_disabled"));
    }
    let (plugin, definition) =
        connections::plugin(transaction, user_id, plugin_id, connector_slug).await?;
    let source = plugin
        .json
        .get("spec")
        .and_then(|spec| spec.get("source"))
        .ok_or(AuthFailure::Internal)?;
    if Value::String(connections::source_identity(source))
        != *spec.get("source_identity").unwrap_or(&Value::Null)
        || definition != *spec.get("auth_definition").unwrap_or(&Value::Null)
    {
        return Err(AuthFailure::Refusal("plugin_auth_plugin_mismatch"));
    }
    Ok((plugin, definition))
}
