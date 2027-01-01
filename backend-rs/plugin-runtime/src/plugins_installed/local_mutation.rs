// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Route validation and operation lookup for account and local plugin changes.
#[path = "account_mutation.rs"]
mod account;
use super::*;
use crate::plugins_installed::{local_sync, marketplace_broadcast};

#[derive(Clone)]
struct Mutation {
    target: i64,
    source: Option<String>,
    device: Option<String>,
    mode: Option<String>,
    instance: Option<String>,
    operation: Option<String>,
    order: Option<i64>,
    update: Option<Value>,
}

#[brz_http_server::put("/api/plugins/installed/:installed_id")]
#[allow(clippy::too_many_arguments)]
async fn update_installed_plugin(
    #[inject(state)] state: &PluginState,
    #[auth] user: auth::InstalledPluginsUser,
    installed_id: i64,
    source_device_id: Option<String>,
    device_id: Option<String>,
    delivery_mode: Option<String>,
    local_instance_id: Option<String>,
    operation_id: Option<String>,
    local_intent_order: Option<i64>,
    body: Value,
) -> Result<HttpResponse<Value>, FastApiError> {
    let request = Mutation {
        target: installed_id,
        source: source_device_id,
        device: device_id,
        mode: delivery_mode,
        instance: local_instance_id,
        operation: operation_id,
        order: local_intent_order,
        update: Some(account::validate(body)?),
    };
    let result = request
        .resolve(state, user.id)
        .await?
        .ok_or_else(FastApiError::unhandled)?;
    Ok(request.reply(result))
}

#[brz_http_server::delete("/api/plugins/installed/:installed_id")]
#[allow(clippy::too_many_arguments)]
async fn uninstall_installed_plugin(
    #[inject(state)] state: &PluginState,
    #[auth] user: auth::InstalledPluginsUser,
    installed_id: i64,
    source_device_id: Option<String>,
    device_id: Option<String>,
    delivery_mode: Option<String>,
    local_instance_id: Option<String>,
    operation_id: Option<String>,
    local_intent_order: Option<i64>,
) -> Result<HttpResponse<StatusCode>, FastApiError> {
    let request = Mutation {
        target: installed_id,
        source: source_device_id,
        device: device_id,
        mode: delivery_mode,
        instance: local_instance_id,
        operation: operation_id,
        order: local_intent_order,
        update: None,
    };
    request.resolve(state, user.id).await?;
    Ok(request.reply(StatusCode::NO_CONTENT))
}

fn mutation_hash(target: i64, order: i64, update: Option<Value>) -> String {
    let action = if update.is_some() {
        "update"
    } else {
        "uninstall"
    };
    operation_hash(action, target, order, update)
}

pub(super) fn operation_hash(
    action: &str,
    target: impl serde::Serialize,
    order: i64,
    update: Option<Value>,
) -> String {
    let mut value = json!({"action":action,"intentOrder":order,"payload":update,"target":target});
    value.sort_all_objects();
    // Python json.dumps uses compact separators and ensure_ascii=True.
    let mut encoded = String::new();
    for c in value.to_string().chars() {
        if c.is_ascii() && c != '\u{7f}' {
            encoded.push(c)
        } else {
            for unit in c.encode_utf16(&mut [0; 2]) {
                use std::fmt::Write;
                write!(&mut encoded, "\\u{unit:04x}").expect("string writes cannot fail");
            }
        }
    }
    format!("{:x}", Sha256::digest(encoded.as_bytes()))
}

impl Mutation {
    fn reply<T>(&self, body: T) -> HttpResponse<T> {
        let response = HttpResponse::new(body);
        if self.mode.is_none() {
            return response;
        }
        response
            .header(HEADER_DELIVERY_MODE, LOCAL_DELIVERY_MODE)
            .expect("static header")
            .header(
                HEADER_OPERATION_ID,
                self.operation.as_deref().expect("validated operation"),
            )
            .expect("validated identifier")
            .header(
                HEADER_INTENT_ORDER,
                &self.order.expect("validated order").to_string(),
            )
            .expect("decimal order")
    }

    async fn resolve(&self, state: &PluginState, user: i64) -> Result<Option<Value>, FastApiError> {
        if !validate_local_request(
            self.mode.as_deref(),
            self.instance.as_deref(),
            self.operation.as_deref(),
        )? {
            return account::apply(state, user, self, None).await;
        }
        let instance = self.instance.as_deref().expect("validated instance");
        let operation = self.operation.as_deref().expect("validated operation");
        let name = format!("@operation:{instance}:{operation}");
        let order = self.order.filter(|o| *o > 0).ok_or_else(|| {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "INVALID_LOCAL_INTENT_ORDER",
            )
        })?;
        let hash = mutation_hash(self.target, order, self.update.clone());
        let intent = LocalIntentRequest {
            user,
            name: &name,
            instance,
            operation,
            hash: &hash,
            target: self.target,
            order,
        };
        let result = if !valid_source_device(self.source.as_deref()) {
            Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "INVALID_SOURCE_DEVICE_ID",
            ))
        } else if local_sync::enabled() {
            account::apply(state, user, self, Some(&intent)).await
        } else {
            self.disabled(state, &intent).await
        };
        match result {
            Err(failure) => Err(intent.rejection(state, failure).await),
            success => success,
        }
    }

    async fn disabled(
        &self,
        state: &PluginState,
        intent: &LocalIntentRequest<'_>,
    ) -> Result<Option<Value>, FastApiError> {
        let user = intent.user;
        let lease = PluginWriteLease::acquire_names(
            state.redis.as_ref(),
            user,
            vec![intent.name.to_owned()],
        )
        .await
        .map_err(http_error)?;
        let result = state
            .mysql
            .with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |tx| {
                    let mut query = &mut *tx;
                    intent.lookup(&mut query, Some(&lease)).await
                },
            )
            .await
            .map_err(map_local_error);
        lease.release().await;
        let result = result?;
        if result.is_some() {
            marketplace_broadcast::schedule_id(state, user, self.target, self.source.clone());
        } else {
            account::removal::schedule(state, user, self.target, None, true);
        }
        Ok(result)
    }
}

pub(super) struct LocalIntentRequest<'a, T = i64> {
    pub(super) user: i64,
    pub(super) name: &'a str,
    pub(super) instance: &'a str,
    pub(super) operation: &'a str,
    pub(super) hash: &'a str,
    pub(super) target: T,
    pub(super) order: i64,
}

impl LocalIntentRequest<'_> {
    pub(super) async fn lookup<Q: MysqlExecutor>(
        &self,
        query: &mut Q,
        lease: Option<&dyn wegent_plugin_store::LeaseCheck>,
    ) -> MysqlResult<Option<Value>> {
        match resolve_operation(
            query,
            self.user,
            self.name,
            lease,
            self.instance,
            self.operation,
            self.hash,
        )
        .await?
        {
            LocalResolution::Replayed(result) => Ok(result),
            LocalResolution::Fresh(_) => {
                // The previous watermark takes precedence over the feature switch.
                guard_intent_order(query, self.user, self.instance, self.target, self.order)
                    .await?;
                Err(coordination_error("LOCAL_SYNC_DISABLED"))
            }
        }
    }
}

impl<T: std::fmt::Display + Sync> LocalIntentRequest<'_, T> {
    fn unaccepted(&self, state: &Value, only_target: bool) -> MysqlResult<bool> {
        let conflict = || coordination_error("plugin_write_conflict");
        let accepted = lookup_operation(state, self.instance, self.operation)?.is_some();
        let Some(orders) = state["spec"]["localIntentOrders"].get(self.instance) else {
            return Ok(!accepted);
        };
        let orders = orders.as_object().ok_or_else(conflict)?;
        let mut watermark = 0;
        for (id, order) in orders {
            let value = order.as_i64().ok_or_else(conflict)?;
            if !only_target || id == &self.target.to_string() {
                watermark = watermark.max(value)
            }
        }
        Ok(!accepted && self.order > watermark)
    }

    /// Never acknowledge a timeout or a potentially committed operation as rejected.
    pub(super) async fn rejection(
        &self,
        state: &PluginState,
        failure: FastApiError,
    ) -> FastApiError {
        let superseded = failure.detail_message() == Some("INTENT_SUPERSEDED");
        let changed = failure.detail_message() == Some("PLUGIN_UPDATE_RELEASE_CHANGED");
        if !matches!(
            failure.status(),
            StatusCode::BAD_REQUEST
                | StatusCode::FORBIDDEN
                | StatusCode::NOT_FOUND
                | StatusCode::UNPROCESSABLE_ENTITY
        ) && !superseded
            && !changed
        {
            return failure;
        }
        let lease = match PluginWriteLease::acquire_names(
            state.redis.as_ref(),
            self.user,
            vec![self.name.to_owned()],
        )
        .await
        {
            Ok(lease) => lease,
            Err(e) => return http_error(e),
        };
        let proof = state
            .mysql
            .with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |tx| {
                    lease.install_revisions(tx).await?;
                    lease.verify_owned().await?;
                    let sync = lock_plugin_sync_state(&mut &mut *tx, self.user).await?;
                    self.unaccepted(&sync.json, changed)
                },
            )
            .await;
        lease.release().await;
        match proof {
            Err(e) => map_local_error(e),
            Ok(false) if !superseded => failure,
            Ok(_) => failure
                .with_header(HEADER_DELIVERY_MODE, LOCAL_DELIVERY_MODE)
                .with_header(HEADER_OPERATION_ID, self.operation)
                .with_header(HEADER_INTENT_ORDER, self.order.to_string())
                .with_header(
                    "X-Plugin-Operation-State",
                    if superseded { "superseded" } else { "rejected" },
                ),
        }
    }
}

#[test]
fn rejection_requires_an_uncompacted_operation() {
    let op = LocalIntentRequest {
        user: 9,
        target: 8,
        name: "lock",
        instance: "i",
        operation: "o",
        hash: "hash",
        order: 7,
    };
    let mut state = json!({"spec":{"localIntentOrders":{"i":{"8":3,"9":9}}}});
    assert!(!op.unaccepted(&state, false).unwrap());
    assert!(op.unaccepted(&state, true).unwrap());
    state["spec"]["localIntents"] = json!({"i":{"8":{"operationId":"o","installedId":8,"installedRevision":4,"action":"update","requestHash":"hash"}}});
    assert!(!op.unaccepted(&state, true).unwrap());
}
