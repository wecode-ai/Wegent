// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

mod login;
mod model_families;

use std::path::PathBuf;

use serde_json::Value;

use super::{ApprovalMetadata, ApprovalMode, SessionProfile};
use crate::models::{select_config, Choices, Models};
use crate::modes::SessionModes;
use crate::{complete_request, transport::Transport, AcpError, Launch};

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

    pub fn uses_gemini_proxy(&self) -> bool {
        self.gemini_proxy
    }

    /// Only a per-turn loopback URL and a placeholder reach agy and its children.
    pub fn use_gemini_proxy(&mut self, url: &str) {
        self.gemini_proxy = true;
        self.env
            .insert("GEMINI_API_KEY".into(), "local-proxy".into());
        self.env.insert("GOOGLE_GEMINI_BASE_URL".into(), url.into());
    }
}

pub(crate) async fn authenticate_gemini(
    transport: &mut Transport,
    initialization: &Value,
) -> Result<(), AcpError> {
    const METHOD: &str = "gemini-api-key";
    if !initialization["authMethods"]
        .as_array()
        .is_some_and(|methods| methods.iter().any(|method| method["id"] == METHOD))
    {
        return Err(AcpError::InvalidResponse(
            "Gemini API key authentication is unavailable",
        ));
    }
    complete_request(
        transport,
        "authenticate",
        serde_json::json!({"methodId": METHOD}),
        |_| {},
    )
    .await?;
    Ok(())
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

pub(super) fn supports_auto_review(capabilities: &Value, modes: &SessionModes) -> bool {
    if modes.has_advertised_modes() {
        return modes.has_mode("auto");
    }
    capabilities
        .pointer("/_meta/antigravity/autoReview")
        .and_then(Value::as_bool)
        == Some(true)
}

pub(super) fn approval_mode_id(
    requested: ApprovalMode,
    capabilities: &Value,
    modes: &SessionModes,
) -> &'static str {
    match requested {
        ApprovalMode::Default => "default",
        ApprovalMode::WorkspaceEdits => "accept-edits",
        ApprovalMode::Plan => {
            if !modes.has_advertised_modes() || modes.has_mode("plan") {
                "plan"
            } else {
                "default"
            }
        }
        ApprovalMode::AutoReview => {
            if supports_auto_review(capabilities, modes) {
                "auto"
            } else {
                "accept-edits"
            }
        }
    }
}

pub(super) fn approval_metadata(params: &Value) -> Option<ApprovalMetadata> {
    let review = params
        .pointer("/_meta/antigravity/autoReview")?
        .as_object()?;
    let trigger = review.get("trigger").and_then(Value::as_object);
    Some(ApprovalMetadata {
        decision: review
            .get("decision")
            .and_then(Value::as_str)
            .map(str::to_owned),
        mode: review
            .get("mode")
            .and_then(Value::as_str)
            .map(str::to_owned),
        trigger_type: trigger
            .and_then(|value| value.get("type"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        trigger_detail: trigger
            .and_then(|value| value.get("detail"))
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}
