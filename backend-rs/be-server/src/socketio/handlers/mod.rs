// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Business exports for `app/api/ws`.
//!
//! Namespace admission retains authentication. Migrated event bodies delegate
//! to their business modules. Transport, packets, rooms and ACKs belong to the
//! framework.

use std::sync::Arc;

use brz_socket_io::Server;

use crate::socketio::runtime::SocketRuntime;
use crate::{AppState, BoxError};

mod admission;
mod chat;
mod device;
mod runtime;
pub(crate) use runtime::WorkbenchEvents;
mod terminal;

use admission::AuthenticatedUser;
pub(super) use admission::stalled_cleanup;

#[cfg(test)]
pub(crate) async fn build_test_server() -> Result<brz_socket_io::Server, BoxError> {
    let server = Server::builder().build().await?;
    let state = crate::app_test_support::app(
        brz_mysql::MysqlService::connect_lazy("mysql://root@127.0.0.1:1/test").unwrap(),
    );
    register(&server, &state, SocketRuntime::new().0).await?;
    Ok(server)
}

async fn register(
    server: &Server,
    state: &AppState,
    socket_runtime: Arc<SocketRuntime>,
) -> Result<(), BoxError> {
    let mutations = state.completion_hooks().mutations.clone();
    brz_socket_io::handlers!(
        server.io(),
        mysql = state.mysql.clone(),
        redis = state.redis.clone(),
        resolvers = state.entity_resolvers.clone(),
        auth_config = state.auth.clone(),
        task_store = state.task_store.clone(),
        attachment_http = state.attachment_http.clone(),
        shutdown = state.shutdown.clone(),
        socketio_rpc = state.socketio_rpc.clone(),
        socketio_redis = state.socketio_redis.clone(),
        issue_im_recipient = state.issue_im_recipient.clone(),
        task_views = mutations.views.clone(),
        task_mutations = mutations,
        erp = state.erp.clone(),
        dispatch = state.dispatch_resources().clone(),
        execution_queue = state.execution_queue().clone(),
        runtime = socket_runtime
    )
    .await?;
    Ok(())
}

/// Register every public namespace on the shared HTTP service.
pub async fn build(state: &AppState) -> Result<Server, BoxError> {
    let server = Server::builder().build().await?;
    let (socket_runtime, workers) = SocketRuntime::new();
    register(&server, state, socket_runtime.clone()).await?;
    // Namespaces now exist, so the outgoing event handles can be built and the
    // registration follow-up workers started; no handler runs before this.
    socket_runtime.install(state, &server, workers)?;
    Ok(server)
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn duplicate_history_registration_releases_namespace_dependencies()
    -> Result<(), crate::BoxError> {
        let state = crate::app_test_support::app(brz_mysql::MysqlService::connect_lazy(
            "mysql://root@127.0.0.1:1/test",
        )?);
        let dispatch = std::sync::Arc::downgrade(state.dispatch_resources());
        let (sender, _receiver) = tokio::sync::mpsc::channel(1);
        state.builtin_history.install(sender)?;
        let Err(error) = super::build(&state).await else {
            panic!("duplicate history queue registration was accepted");
        };
        assert!(
            matches!(
                error.downcast_ref::<brz_mysql::MysqlError>(),
                Some(brz_mysql::MysqlError::InvalidQuery { reason }) if reason == "plugin_write_unavailable"
            ),
            "{error}"
        );
        drop(state);
        assert!(dispatch.upgrade().is_none());
        Ok(())
    }

    #[test]
    fn namespace_inventory_covers_the_source_mounts() {
        let mut namespaces = brz_socket_io::__private::inventory::iter::<
            crate::__socket_registry_socket_apis::Namespace,
        >
            .into_iter()
            .map(|entry| entry.0.namespace)
            .collect::<Vec<_>>();
        namespaces.sort_unstable();
        assert_eq!(
            namespaces,
            [
                "/chat",
                "/local-executor",
                "/terminal",
                "/wework-runtime",
                "/wework-runtime-read",
                "/wework-worker"
            ]
        );
    }

    #[test]
    fn source_event_groups_and_dynamic_executor_entry_are_exported() {
        let mut explicit = std::collections::BTreeMap::new();
        let mut fallbacks = Vec::new();
        for entry in
            brz_socket_io::__private::inventory::iter::<crate::__socket_registry_socket_apis::Event>
        {
            if entry.0.event.is_some() {
                *explicit.entry(entry.0.namespace).or_insert(0) += 1;
            } else {
                fallbacks.push(entry.0.namespace);
            }
        }
        assert_eq!(
            explicit,
            std::collections::BTreeMap::from([
                ("/chat", 10),
                ("/local-executor", 30),
                ("/terminal", 5),
                ("/wework-runtime", 10),
                ("/wework-runtime-read", 1),
                ("/wework-worker", 3),
            ])
        );
        assert_eq!(fallbacks, ["/local-executor"]);
    }
}
