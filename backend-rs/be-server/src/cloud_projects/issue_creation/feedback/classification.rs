// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Never carry user-supplied strings into the destination. Multiple or unknown
//! classifications are left for triage on the source board.

use super::Input;
use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use wegent_protocol::feedback::{CANDIDATE_TAG, Profile, Signal, Source};

#[derive(Debug, PartialEq)]
pub(super) struct Classification(Signal);

impl Classification {
    pub(super) fn from_keys(area: &str, symptom: &str, evidence: &str) -> Option<Self> {
        Signal::from_keys(area, symptom, evidence).map(Self)
    }

    // A classifier may fill a completely absent classification. It cannot
    // repair, override or reinterpret even one reserved label.
    pub(super) fn unclassified(tags: &Value) -> bool {
        tags.as_array().is_some_and(|items| {
            items.iter().all(|tag| {
                tag.as_str().is_some_and(|tag| {
                    !matches!(tag.trim(), "automation" | CANDIDATE_TAG)
                        && !tag.trim().starts_with("feedback:")
                })
            })
        })
    }

    pub(super) fn from_tags(tags: &Value) -> Option<Self> {
        let (mut area, mut symptom, mut evidence) = (None, None, None);
        for tag in tags.as_array()? {
            let tag = tag.as_str()?;
            if matches!(tag, "automation" | CANDIDATE_TAG) {
                return None;
            }
            let Some(token) = tag.strip_prefix("feedback:") else {
                continue;
            };
            let (field, value) = token.split_once(':')?;
            let slot = match field {
                "area" => &mut area,
                "symptom" => &mut symptom,
                "evidence" => &mut evidence,
                _ => return None,
            };
            if slot.replace(value).is_some() {
                return None;
            }
        }
        Self::from_keys(area?, symptom?, evidence?)
    }

    pub(super) fn issue(&self, profile: Profile, rule: &str) -> Option<Input> {
        let mut item = profile.candidate(self.0, Source::Feedback)?;
        item["automation_rule_id"] = Value::String(rule.to_owned());
        Input::decode(item).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_candidate_uses_only_fixed_labels_and_never_claims_reproduction() {
        let tags = json!([
            "用户张三",
            "https://example.invalid/secret",
            "feedback:area:assistant",
            "feedback:symptom:failed",
            "feedback:evidence:steps"
        ]);
        let candidate = Classification::from_tags(&tags)
            .unwrap()
            .issue(Profile::default(), "rule")
            .unwrap();
        assert_eq!(candidate.title, "反馈候选 · 个人助理 · 操作失败");
        assert_eq!(
            candidate.description,
            "反馈涉及个人助理，现象为操作失败。上报的证据类型为操作步骤。当前尚未核实，请独立复现、查重并评估影响。"
        );
        assert_eq!(candidate.tags, ["feedback-candidate"]);
        assert!(candidate.assignee_user_id.is_none());
        assert!(candidate.execution_config.is_none());
        assert!(!candidate.notify_assignee);
    }

    #[test]
    fn missing_unknown_ambiguous_or_generated_feedback_stays_local() {
        let base = json!(["feedback:area:assistant", "feedback:symptom:slow"]);
        assert!(Classification::from_tags(&base).is_none());
        for extra in [
            "feedback:evidence:张三",
            "feedback:evidence:steps",
            "feedback:area:agent",
            "feedback:symptom:incorrect",
            "feedback:area:assistant",
            "automation",
            "feedback-candidate",
        ] {
            let mut tags = base.clone();
            tags.as_array_mut()
                .unwrap()
                .extend([json!("feedback:evidence:log"), json!(extra)]);
            assert!(Classification::from_tags(&tags).is_none(), "{extra}");
        }
    }
}
