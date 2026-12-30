// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(in crate::runtime_work::handler) struct Resolved {
    pub(in crate::runtime_work::handler) launch: Launch,
    pub(in crate::runtime_work::handler) app_generation: Option<String>,
    pub(in crate::runtime_work::handler) sign_in: Option<(String, String)>,
    pub(in crate::runtime_work::handler) active_lease: Option<AcpSessionLease<ParkedSession>>,
    pub(in crate::runtime_work::handler) billing: Option<app_key::turn::Billing>,
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn resolve_turn_launch(
        &self,
        instance: &str,
        revision: &str,
        workspace: PathBuf,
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
            self.resolve_acp_provider_with_generation(instance)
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
            launch: provider.launch(workspace),
            app_generation,
            sign_in,
            active_lease,
            billing,
        })
    }
}
