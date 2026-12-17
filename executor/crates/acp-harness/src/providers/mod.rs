// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

mod antigravity;

use crate::models::Models;
use serde_json::Value;

pub use antigravity::{
    antigravity_model_matches_planner, antigravity_orchestrator_planner_key,
    is_antigravity_orchestrator_model_id, retain_available_antigravity_models, AntigravityLogin,
};

#[derive(Clone, Copy)]
pub(crate) enum SessionProfile {
    Standard,
    Antigravity,
}

impl SessionProfile {
    pub(crate) fn models(self, metadata: &Value) -> Models {
        match self {
            Self::Standard => Models::from_metadata(metadata),
            Self::Antigravity => antigravity::models(metadata),
        }
    }

    pub(crate) fn reports_prompt_progress(self) -> bool {
        matches!(self, Self::Antigravity)
    }
}
