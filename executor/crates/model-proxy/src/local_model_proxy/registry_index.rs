// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{log_executor_event, GatewayCredentials, RegisteredUpstream, REGISTRY_IDLE_TTL};
use std::{
    collections::{BTreeSet, HashMap},
    time::Instant,
};

#[derive(Default)]
pub(super) struct LocalModelProxyRegistry {
    pub(super) routes: HashMap<String, RegisteredUpstream>,
    pub(super) tokens_by_scope: HashMap<String, String>,
    pub(super) harness_tokens_by_scope: HashMap<String, String>,
    scopes_by_token: HashMap<String, String>,
    idle: BTreeSet<(Instant, String)>,
}

impl RegisteredUpstream {
    pub(super) fn expired(&self) -> bool {
        self.active_references == 0 && self.last_used.elapsed() >= REGISTRY_IDLE_TTL
    }

    fn scoped(&self) -> bool {
        self.gateway_credentials
            .as_ref()
            .is_some_and(GatewayCredentials::is_execution)
    }
}

impl LocalModelProxyRegistry {
    pub(super) fn expire_scope(&mut self, scope: &str) {
        if let Some(token) = self
            .tokens_by_scope
            .get(scope)
            .filter(|t| self.routes.get(*t).is_some_and(RegisteredUpstream::expired))
            .cloned()
        {
            self.activate(&token);
            self.remove_expired(&token);
        }
    }

    fn remove_expired(&mut self, token: &str) {
        // Ordinary sessions retain their stable token across idle expiration.
        if self.routes.remove(token).is_some_and(|route| {
            route.scoped()
                || self
                    .scopes_by_token
                    .get(token)
                    .is_some_and(|s| s.starts_with("fork:"))
        }) {
            if let Some(scope) = self.scopes_by_token.remove(token) {
                self.tokens_by_scope.remove(&scope);
            }
        }
    }

    pub(super) fn reserved(&self, token: &str) -> bool {
        self.scopes_by_token.contains_key(token)
    }

    pub(super) fn bind_scope(&mut self, scope: &str, token: &str) {
        if let Some(previous) = self
            .scopes_by_token
            .insert(token.to_owned(), scope.to_owned())
        {
            self.tokens_by_scope.remove(&previous);
        }
        let Some(old) = self
            .tokens_by_scope
            .insert(scope.to_owned(), token.to_owned())
        else {
            return;
        };
        self.scopes_by_token.remove(&old);
        // Allow concurrent users to finish without rebinding their proof.
        if let Some(route) = self.routes.get_mut(&old).filter(|route| route.scoped()) {
            route.retired = true;
            if route.active_references == 0 {
                self.activate(&old);
                self.routes.remove(&old);
            }
        }
    }

    pub(super) fn activate(&mut self, token: &str) {
        if let Some(time) = self.routes.get_mut(token).and_then(|r| r.idle_since.take()) {
            self.idle.remove(&(time, token.to_owned()));
        }
    }

    pub(super) fn release(&mut self, token: &str, now: Instant) -> (bool, usize) {
        let Some(route) = self.routes.get_mut(token) else {
            return (false, 0);
        };
        route.active_references = route.active_references.saturating_sub(1);
        route.last_used = now;
        if route.active_references != 0 {
            return (false, route.active_references);
        }
        // Never keep member credentials or tool results in an idle leader route.
        route.member_routes = Default::default();
        // A signed execution route ends with its last native user. In particular
        // an idle parent must never lend a completed turn to a prediction fork.
        if route.retired || route.scoped() {
            self.remove_expired(token);
            return (false, 0);
        }
        if let Some(time) = route.idle_since.replace(now) {
            self.idle.remove(&(time, token.to_owned()));
        }
        self.idle.insert((now, token.to_owned()));
        (true, 0)
    }
}

pub(super) fn prune_registry(registry: &mut LocalModelProxyRegistry) {
    let before = registry.routes.len();
    // Bound the global lock even when many sessions expire simultaneously.
    // Lookups enforce expiry independently of this incremental cleanup.
    for _ in 0..8 {
        if !registry
            .idle
            .first()
            .is_some_and(|(time, _)| time.elapsed() >= REGISTRY_IDLE_TTL)
        {
            break;
        }
        let (_, token) = registry.idle.pop_first().expect("checked idle entry");
        let Some(route) = registry.routes.get_mut(&token) else {
            continue;
        };
        route.idle_since = None;
        if route.active_references > 0 {
            continue;
        }
        if route.last_used.elapsed() < REGISTRY_IDLE_TTL {
            route.idle_since = Some(route.last_used);
            registry.idle.insert((route.last_used, token));
            continue;
        }
        registry.remove_expired(&token);
    }
    let removed = before - registry.routes.len();
    if removed > 0 {
        log_executor_event(
            "local model proxy registrations expired",
            &[
                ("removed", removed.to_string()),
                ("active_registrations", registry.routes.len().to_string()),
            ],
        );
    }
}
