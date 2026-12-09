//! Persist the owned executor that can hold work for an account assistant.
use super::*;
use crate::device_identity::{record_route_id, resolve_device_for_binding_on};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Recorded,
    LocalRole,
    Stopped,
    MissingDevice,
}

pub(crate) async fn record(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    role: &str,
    device: &str,
) -> MysqlResult<Outcome> {
    mysql
        .with_transaction(async |tx| {
            lock_account_owner(tx, user).await?;
            let account: Option<Row> = tx.fetch_optional(
                "SELECT kind,name,json AS document FROM kinds WHERE user_id=? AND namespace=? AND kind=? AND name=? AND is_active=true",
                (user, NAMESPACE, ACCOUNT_KIND, DEFAULT_NAME),
            ).await?;
            let Some(mut account) = account else {
                return Ok(Outcome::LocalRole);
            };
            let spec = &mut account.document.0["spec"];
            if spec["retiredRoleIds"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|id| id == role))
            {
                return Ok(Outcome::Stopped);
            }
            let identities = spec["identities"].as_array_mut().ok_or(MysqlError::RowNotFound)?;
            let Some(identity) = identities.iter_mut().find(|entry| entry["roleId"] == role) else {
                return Ok(Outcome::LocalRole);
            };
            if identity["stopped"] == true {
                return Ok(Outcome::Stopped);
            }
            let Some(executor) = resolve_device_for_binding_on(&mut &mut *tx, user, device).await?
            else {
                return Ok(Outcome::MissingDevice);
            };
            let device = record_route_id(&executor);
            let recorded = identity["executionDeviceHistory"]
                .as_array()
                .is_some_and(|history| history.iter().any(|id| id == &device));
            if recorded {
                return Ok(Outcome::Recorded);
            }
            let history = identity["executionDeviceHistory"].take();
            let mut history = history.as_array().cloned().unwrap_or_default();
            history.push(json!(device));
            identity["executionDeviceHistory"] = json!(history);
            update_document(tx, user, &account.document.0).await?;
            Ok(Outcome::Recorded)
        })
        .await
}
