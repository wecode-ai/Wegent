//! Retire an unstaged authorization intent before replacing its local source.
use super::*;

pub(in crate::plugin_account_auth) async fn abort_unstaged_on<T: MysqlTransaction>(
    transaction: &mut T,
    lease: &PluginWriteLease<'_, brz_redis::RedisService>,
    user_id: i64,
    device_id: &str,
    request: &Value,
) -> Result<Value, AuthFailure> {
    connections::coordinate_owner(transaction, lease, user_id).await?;
    let id = request["migration_id"]
        .as_str()
        .ok_or(AuthFailure::Internal)?;
    if find_on(transaction, user_id, id).await?.is_some() {
        return Err(AuthFailure::Refusal("plugin_auth_source_busy"));
    }
    let row: DeviceKindRow = transaction.fetch_optional(
        format!("SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=? AND namespace='{CONNECTION_NAMESPACE}' AND kind='ConnectorMigration' AND name=? LIMIT 1"),
        (user_id, id),
    ).await.map_err(|_| AuthFailure::Internal)?
        .ok_or(AuthFailure::Refusal("plugin_auth_migration_expired"))?;
    let mut document = row.json.clone();
    let spec = &mut document["spec"];
    if spec["operation"] != "export"
        || spec["authorization_attempt_id"] != request["authorization_attempt_id"]
    {
        return Err(AuthFailure::Refusal("plugin_auth_migration_expired"));
    }
    if spec["state"] == "aborted" {
        validate_binding_and_plugin(transaction, user_id, device_id, spec, true).await?;
        return Ok(json!({"success":true,"state":"aborted"}));
    }
    migrations::validated_on(transaction, user_id, device_id, id).await?;
    spec["state"] = json!("aborted");
    lease
        .verify_owned()
        .await
        .map_err(|_| AuthFailure::Internal)?;
    transaction
        .execute(
            "UPDATE kinds SET json=?,is_active=false,updated_at=now() WHERE id=?",
            (python_json_value(&document), row.id),
        )
        .await
        .map_err(|_| AuthFailure::Internal)?;
    Ok(json!({"success":true,"state":"aborted"}))
}
