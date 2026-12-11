//! Portable inputs for the private, account-owned assistant definition.

use serde::{Deserialize, Serialize};
use wegent_protocol::StandInChannelTaskPolicy;

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DefinitionSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preferences: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    goal_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    self_learning_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    collaboration_policy: Option<HandlingPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    calendar_policy: Option<HandlingPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_task_policy: Option<StandInChannelTaskPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<ModelReference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_options: Option<ModelOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    review_model: Option<ModelSelection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    self_learning_model: Option<ModelSelection>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HandlingPolicy {
    automatic: bool,
    ask_before_act: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    immediate: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_strategy: Option<SessionStrategy>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum SessionStrategy {
    Independent,
    Reuse,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelSelection {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<ModelReference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_options: Option<ModelOptions>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ModelOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ModelReference {
    runtime: ModelRuntime,
    provider: String,
    model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<ModelSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cloud_model: Option<CloudModelReference>,
}

#[derive(PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ModelRuntime {
    Codex,
    ClaudeCode,
    Acp,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ModelSource {
    Native,
    Cloud,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CloudModelReference {
    name: String,
    r#type: CloudModelType,
    namespace: String,
    resource_user_id: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum CloudModelType {
    Public,
    User,
    Group,
}

impl DefinitionSettings {
    pub(super) fn valid(&self) -> bool {
        self.preferences().len() <= 256 * 1024
            && valid_model_selection(self.model.as_ref(), self.model_options.as_ref())
            && self
                .review_model
                .as_ref()
                .is_none_or(|selection| selection.valid_background_model(false))
            && self
                .self_learning_model
                .as_ref()
                .is_none_or(|selection| selection.valid_background_model(true))
    }

    pub(super) fn preferences(&self) -> &str {
        self.preferences.as_deref().unwrap_or_default()
    }
}

impl ModelSelection {
    fn valid_background_model(&self, allow_cloud: bool) -> bool {
        valid_model_selection(self.model.as_ref(), self.model_options.as_ref())
            && self.model.as_ref().is_none_or(|model| {
                model.runtime == ModelRuntime::Codex
                    || (allow_cloud && matches!(model.source, Some(ModelSource::Cloud)))
            })
    }
}

fn valid_model_selection(model: Option<&ModelReference>, options: Option<&ModelOptions>) -> bool {
    model.is_none_or(ModelReference::valid)
        && options.is_none_or(|options| {
            [&options.reasoning, &options.speed]
                .into_iter()
                .flatten()
                .all(|value| {
                    !value.is_empty()
                        && value.len() <= 64
                        && value
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
                })
        })
}

impl ModelReference {
    fn valid(&self) -> bool {
        let reference = |value: &str| {
            !value.trim().is_empty() && value.len() <= 255 && !value.chars().any(char::is_control)
        };
        reference(&self.provider)
            && reference(&self.model_id)
            && (self.runtime != ModelRuntime::Acp
                || !matches!(self.source, Some(ModelSource::Cloud)))
            && self.cloud_model.is_some() == matches!(self.source, Some(ModelSource::Cloud))
            && self.cloud_model.as_ref().is_none_or(|model| {
                reference(&model.name) && reference(&model.namespace) && model.resource_user_id >= 0
            })
    }
}
