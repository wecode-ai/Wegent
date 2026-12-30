// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{handlers::AuthorizedRequest, *};

pub const MEMBER_MODEL_PREFIX: &str = "wegent-coordinate-member-";

#[derive(Debug, Clone)]
struct MemberRoute {
    upstream: LocalModelProxyUpstream,
    history: std::sync::Arc<history::CodexToolHistory>,
}

#[derive(Debug, Clone, Default)]
pub struct MemberRoutes(HashMap<String, MemberRoute>);

impl MemberRoutes {
    pub fn insert(&mut self, name: &str, mut upstream: LocalModelProxyUpstream) -> String {
        let alias = format!("{MEMBER_MODEL_PREFIX}{name}");
        upstream.routing_model_id = Some(alias.clone());
        apply_wework_headers(&mut upstream.default_headers);
        self.0.insert(
            alias.clone(),
            MemberRoute {
                upstream,
                history: Default::default(),
            },
        );
        alias
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl RegisteredUpstream {
    pub(super) fn member_request(
        &self,
        identity: Option<&RequestThreadIdentity>,
    ) -> Result<Option<AuthorizedRequest>, HttpError> {
        let Some(identity) = identity else {
            return Ok(None);
        };
        let Some(model) = &identity.member_model else {
            return Ok(None);
        };
        let member = self
            .member_routes
            .0
            .get(model)
            .filter(|_| {
                identity.parent_thread_id.as_ref().is_some_and(|parent| {
                    parent != &identity.thread_id && self.thread_ids.contains(parent)
                }) && !self
                    .gateway_credentials
                    .as_ref()
                    .is_some_and(GatewayCredentials::is_execution)
            })
            .ok_or_else(|| HttpError {
                status: StatusCode::FORBIDDEN,
                detail: "No authorized Codex member route for this thread".to_owned(),
            })?;
        // The leader's credentials, sidecar, history and model switch are private to it.
        Ok(Some(AuthorizedRequest {
            upstream: member.upstream.clone(),
            member: true,
            gateway_credentials: None,
            vision_sidecar: None,
            history: member.history.clone(),
            foreign_history_keys: Default::default(),
            model_routing: Default::default(),
            text_only: self.text_only,
            require_text_only: self.require_text_only,
        }))
    }
}
