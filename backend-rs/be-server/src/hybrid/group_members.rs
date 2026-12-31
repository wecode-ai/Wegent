// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Keep unported member removals ahead of the generic group DELETE.

use super::{BoxError, Gateway, HybridConfig, OriginService, RouteTable, RustApi};
use crate::GatewayResponse;
use http::Request;
use hyper::body::Incoming;
use std::{net::SocketAddr, sync::Arc};

#[derive(Clone)]
struct GroupRoutes<S> {
    api: S,
    python: Option<Arc<Gateway<OriginService>>>,
}

impl<S: RustApi> RustApi for GroupRoutes<S> {
    async fn call(&self, request: Request<Incoming>, peer: SocketAddr) -> GatewayResponse {
        if let Some(python) = &self.python
            && super::legacy_group_delete(request.method(), request.uri().path())
        {
            return python.handle(request, peer).await;
        }
        self.api.call(request, peer).await
    }
}

pub(super) fn preserve_member_routes<S: RustApi>(
    config: &HybridConfig,
    api: S,
    fallback: Option<&Gateway<OriginService>>,
) -> Result<impl RustApi + use<S>, BoxError> {
    let python = if config.python_fallback {
        Some(Arc::new(match fallback {
            Some(gateway) => gateway.clone(),
            None => Gateway::new(
                RouteTable::empty(),
                OriginService::from_admission(),
                &config.python_upstream,
            )?,
        }))
    } else {
        None
    };
    Ok(GroupRoutes { api, python })
}
