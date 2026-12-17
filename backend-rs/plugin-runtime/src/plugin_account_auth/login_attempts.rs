//! Immutable acceptance receipts fence older attempts across later logins and logout.
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::connections::AuthFailure;

/// Called under the installation lease, in the same transaction as the login.
/// A last-attempt pointer alone cannot distinguish a new attempt from an older replay.
pub(super) async fn reserve(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &str,
    slug: &str,
    principal: &Value,
    attempt: &str,
) -> Result<(), AuthFailure> {
    let identity = serde_json::to_vec(&json!([source, slug, principal, attempt]))
        .map_err(|_| AuthFailure::Internal)?;
    let name = format!("{:x}", Sha256::digest(identity));
    let existing: Option<(i64,)> = tx.fetch_optional(
        "SELECT id FROM kinds WHERE user_id=? AND kind='ConnectorAuthorizationAttempt' AND namespace='plugin-auth' AND name=? LIMIT 1",
        (user, name.as_str()),
    ).await.map_err(|_| AuthFailure::Internal)?;
    if existing.is_some() {
        return Err(AuthFailure::Refusal("plugin_auth_migration_expired"));
    }
    tx.execute(
        "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (?,'ConnectorAuthorizationAttempt','plugin-auth',?,?,1,NOW(),NOW())",
        (user, name, json!({"spec":{"attempt_id":attempt}})),
    ).await.map_err(|_| AuthFailure::Internal)?;
    Ok(())
}
