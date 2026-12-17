// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

mod login;
mod model_families;

use std::path::PathBuf;

use serde_json::Value;

use super::SessionProfile;
use crate::models::{select_config, Choices, Models};
use crate::Launch;

pub use login::AntigravityLogin;
pub use model_families::{
    antigravity_model_matches_planner, antigravity_orchestrator_planner_key,
    is_antigravity_orchestrator_model_id, retain_available_antigravity_models,
};

impl Launch {
    /// Antigravity's ACP mode uses the installed CLI and its native sign-in.
    pub fn antigravity(program: String, cwd: PathBuf) -> Self {
        Self {
            profile: SessionProfile::Antigravity,
            ..Self::stdio(program, vec!["acp".to_owned()], cwd)
        }
    }

    pub fn is_antigravity(&self) -> bool {
        matches!(self.profile, SessionProfile::Antigravity)
    }
}

pub(super) fn models(metadata: &Value) -> Models {
    let mut configured = select_config(metadata, "model").map(Choices::from_config);
    if let Some(choices) = configured.as_mut() {
        choices.retain_entries(|entries| {
            retain_available_antigravity_models(entries, |model| &model.id, |model| &model.name);
        });
    }
    let mut legacy = Choices::from_legacy(metadata);
    legacy.retain_entries(|entries| {
        retain_available_antigravity_models(entries, |model| &model.id, |model| &model.name);
    });
    if legacy.entries.is_empty() {
        return Models::from_choices(configured, legacy);
    }

    // The legacy list contains selectable variants. Keep the configured families
    // as valid selections for sessions that already saved their IDs.
    if let Some((families, thoughts)) = configured
        .as_ref()
        .zip(select_config(metadata, "thought_level").map(Choices::from_config))
    {
        model_families::project_families(&mut legacy, families, &thoughts);
    }
    Models {
        advertised: legacy,
        saved_config_choices: configured,
    }
}

impl crate::AcpSession {
    /// Let Antigravity enforce workspace boundaries and keep explicit requests interactive.
    pub async fn configure_antigravity_edits(
        &mut self,
        enabled: bool,
    ) -> Result<(), crate::AcpError> {
        if !matches!(self.profile, SessionProfile::Antigravity) {
            return Ok(());
        }
        let mode = if enabled { "accept-edits" } else { "default" };
        if self.metadata["modes"]["currentModeId"] == mode {
            return Ok(());
        }
        let params = serde_json::json!({"sessionId":self.session_id,"modeId":mode});
        if let Err(error) =
            crate::complete_request(&mut self.transport, "session/set_mode", params, |_| {}).await
        {
            self.close();
            return Err(error);
        }
        self.metadata["modes"]["currentModeId"] = serde_json::json!(mode);
        Ok(())
    }
}
