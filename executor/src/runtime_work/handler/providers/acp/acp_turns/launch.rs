// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) enum Target {
    Configured(Launch),
    Protected(protected::ProtectedTurn),
}

pub(super) struct Resolved {
    pub target: Target,
    pub app_generation: Option<String>,
    pub sign_in: Option<(String, String)>,
    pub active_lease: Option<AcpSessionLease<ParkedSession>>,
    pub billing: Option<app_key::turn::Billing>,
}

impl RuntimeWorkRpcHandler {
    pub(super) fn resolve_turn_launch(
        &self,
        (instance, revision): (&str, &str),
        model: Option<&str>,
        workspace: PathBuf,
        protected: Option<protected::ProtectedTurn>,
        managed: bool,
        follow_billing: bool,
    ) -> Result<Resolved, AppIpcError> {
        let resolved = if managed {
            self.managed_antigravity_provider()
                .map(|provider| (provider, None, None))
        } else if follow_billing {
            app_key::turn::resolve(instance, revision)
                .map(|(provider, generation, billing)| (provider, Some(generation), Some(billing)))
        } else {
            self.resolve_acp_provider_with_generation(instance, model)
                .map(|(provider, generation)| (provider, Some(generation), None))
        };
        if resolved.as_ref().is_err_and(|error| {
            matches!(
                error.code.as_str(),
                "provider_unavailable" | "provider_binding_changed"
            )
        }) {
            self.live_acp_sessions.invalidate(instance, revision);
        }
        let (provider, generation, billing) = resolved?;
        if !managed && billing.is_none() && revision != provider.revision() {
            self.live_acp_sessions.invalidate(instance, revision);
            return Err(AppIpcError::new(
                "provider_binding_changed",
                "The execution tool configuration changed. Start a new conversation.",
            ));
        }
        let active_revision = billing
            .as_ref()
            .map_or(revision, |selected| selected.revision.as_str());
        // A change to either the task's original account or the current
        // credentials must revoke the process. Billing-only edits do neither.
        let active_lease = billing
            .as_ref()
            .filter(|selected| selected.switched())
            .map(|_| {
                self.live_acp_sessions
                    .acquire(&provider.id, active_revision)
            });
        let (app_generation, sign_in) = match provider.id.as_str() {
            app_key::ID => (generation, None),
            antigravity::ANTIGRAVITY_ID => (
                None,
                generation.map(|value| (active_revision.to_owned(), value)),
            ),
            _ => (None, None),
        };
        Ok(Resolved {
            // A protected turn shares the binding checks, never the configured command.
            target: match protected {
                Some(turn) => Target::Protected(turn),
                None => Target::Configured(provider.launch(workspace)?),
            },
            app_generation,
            sign_in,
            active_lease,
            billing,
        })
    }
}
