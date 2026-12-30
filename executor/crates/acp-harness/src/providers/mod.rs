// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

mod antigravity;
pub(crate) use antigravity::authenticate_gemini;

use crate::models::Models;
use crate::modes::SessionModes;
use serde_json::Value;

pub use antigravity::{
    antigravity_model_matches_planner, antigravity_orchestrator_planner_key,
    is_antigravity_orchestrator_model_id, retain_available_antigravity_models, AntigravityLogin,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalMode {
    Default,
    WorkspaceEdits,
    AutoReview,
    Plan,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalMetadata {
    pub decision: Option<String>,
    pub mode: Option<String>,
    pub trigger_type: Option<String>,
    pub trigger_detail: Option<String>,
}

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

    pub(crate) fn supports_auto_review(self, capabilities: &Value, modes: &SessionModes) -> bool {
        match self {
            Self::Standard => false,
            Self::Antigravity => antigravity::supports_auto_review(capabilities, modes),
        }
    }

    pub(crate) fn approval_mode_id(
        self,
        requested: ApprovalMode,
        capabilities: &Value,
        modes: &SessionModes,
    ) -> Option<&'static str> {
        match self {
            Self::Standard => None,
            Self::Antigravity => Some(antigravity::approval_mode_id(
                requested,
                capabilities,
                modes,
            )),
        }
    }

    pub(crate) fn approval_metadata(self, params: &Value) -> Option<ApprovalMetadata> {
        match self {
            Self::Standard => None,
            Self::Antigravity => antigravity::approval_metadata(params),
        }
    }
}
