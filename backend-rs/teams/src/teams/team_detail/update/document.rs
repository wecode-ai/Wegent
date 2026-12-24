// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The Team CRD in Python model_dump order. An omitted patch field is
//! distinct from an explicit null, including for the two localized prompts.
use super::{bad, conversion::ModeSpec};
use crate::http_compat::FastApiError;
use crate::teams::team_conversion::{Placeholder, normalize_context_passing};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

#[derive(Deserialize, Serialize, Clone)]
pub(super) struct KnowledgeRerankModelRef {
    pub(super) name: String,
    #[serde(default = "default_scope")]
    pub(super) namespace: String,
}

fn default_knowledge_rerank_mode() -> String {
    "inherit".into()
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct KnowledgeRerank {
    #[serde(default = "default_knowledge_rerank_mode")]
    pub(super) mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) model_ref: Option<KnowledgeRerankModelRef>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct Update {
    pub name: Option<String>,
    #[serde(deserialize_with = "present")]
    pub namespace: Option<Option<String>>,
    #[serde(rename = "displayName", deserialize_with = "present")]
    display_name: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    description: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    collaboration_category: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    pub bots: Option<Option<Vec<Bot>>>,
    #[serde(deserialize_with = "present")]
    workflow: Option<Option<Workflow>>,
    #[serde(deserialize_with = "present")]
    bind_mode: Option<Option<Vec<String>>>,
    #[serde(deserialize_with = "present")]
    mode_spec: Option<Option<ModeSpec>>,
    #[serde(deserialize_with = "present")]
    icon: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    display_config: Option<Option<Display>>,
    #[serde(rename = "inputPlaceholder", deserialize_with = "present")]
    input_placeholder: Option<Option<Placeholder>>,
    #[serde(deserialize_with = "present")]
    requires_workspace: Option<Option<bool>>,
    #[serde(deserialize_with = "present")]
    quick_phrases: Option<Option<Vec<String>>>,
    #[serde(deserialize_with = "present")]
    pub(super) knowledge_rerank: Option<Option<KnowledgeRerank>>,
}

#[derive(Deserialize)]
struct Workflow {
    mode: Option<String>,
}
#[derive(Deserialize)]
pub(super) struct Bot {
    pub bot_id: i64,
    bot_prompt: Option<String>,
    role: Option<String>,
    #[serde(rename = "requireConfirmation")]
    require_confirmation: Option<bool>,
    #[serde(rename = "contextPassing")]
    context_passing: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    #[serde(default = "api_version")]
    api_version: String,
    #[serde(default = "kind")]
    kind: String,
    pub metadata: Metadata,
    pub spec: Spec,
    status: Option<Status>,
}
fn api_version() -> String {
    "agent.wecode.io/v1".into()
}
fn kind() -> String {
    "Team".into()
}
fn default_scope() -> String {
    "default".into()
}
fn available() -> String {
    "Available".into()
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Metadata {
    pub name: String,
    #[serde(default = "default_scope")]
    pub namespace: String,
    display_name: Option<String>,
    labels: Option<Map<String, Value>>,
}
#[derive(Deserialize, Serialize)]
struct Status {
    #[serde(default = "available")]
    state: String,
    message: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Spec {
    #[serde(default, rename = "quick_phrases")]
    quick_phrases: Vec<String>,
    pub members: Vec<Member>,
    pub collaboration_model: String,
    #[serde(rename = "bind_mode")]
    bind_mode: Option<Vec<String>>,
    mode_spec: Option<ModeSpec>,
    description: Option<String>,
    icon: Option<String>,
    #[serde(default)]
    display_config: Display,
    requires_workspace: Option<bool>,
    capability: Option<Map<String, Value>>,
    input_placeholder: Option<Placeholder>,
    #[serde(skip_serializing_if = "Option::is_none")]
    knowledge_rerank: Option<KnowledgeRerank>,
}
#[derive(Deserialize, Serialize, Default)]
struct Display {
    #[serde(skip_serializing_if = "Option::is_none")]
    show_final_answer_only: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Member {
    pub bot_ref: Reference,
    prompt: Option<String>,
    role: Option<String>,
    #[serde(default = "no_confirmation")]
    require_confirmation: Option<bool>,
    #[serde(default = "no_context")]
    context_passing: Option<String>,
}
fn no_confirmation() -> Option<bool> {
    Some(false)
}
fn no_context() -> Option<String> {
    Some("none".into())
}
#[derive(Deserialize, Serialize)]
pub(crate) struct Reference {
    pub name: String,
    #[serde(default = "default_scope")]
    pub namespace: String,
}

impl Bot {
    pub fn member(self, name: String, namespace: String) -> Member {
        Member {
            bot_ref: Reference { name, namespace },
            prompt: Some(self.bot_prompt.unwrap_or_default()),
            role: Some(self.role.unwrap_or_default()),
            require_confirmation: Some(self.require_confirmation.unwrap_or_default()),
            context_passing: Some(
                normalize_context_passing(self.context_passing.as_deref()).into(),
            ),
        }
    }
}

impl Document {
    /// `team_crd.metadata.labels["share_status"] = "1"` (`share_team`). The
    /// source creates an empty dict only when labels is null; an existing dict
    /// keeps its insertion order, and an existing key updates in place.
    pub(crate) fn mark_shared(&mut self) {
        let labels = self.metadata.labels.get_or_insert_with(Map::new);
        labels.insert("share_status".to_owned(), Value::String("1".to_owned()));
    }

    pub(super) fn apply(&mut self, update: Update) -> Result<(), FastApiError> {
        if let Some(name) = update.name {
            self.metadata.name = name;
        }
        if let Some(scope) = update.namespace {
            self.metadata.namespace = scope.unwrap_or_default();
        }
        if let Some(display) = update.display_name {
            self.metadata.display_name = display;
        }
        if let Some(category) = update.collaboration_category {
            let mut labels = self.metadata.labels.take().unwrap_or_default();
            if let Some(category) = category.filter(|s| !s.is_empty()) {
                labels.insert("collaboration_category".into(), Value::String(category));
            } else {
                labels.shift_remove("collaboration_category");
            }
            self.metadata.labels = (!labels.is_empty()).then_some(labels);
        }
        let spec = &mut self.spec;
        if let Some(workflow) = update.workflow {
            spec.collaboration_model = workflow
                .and_then(|w| w.mode)
                .unwrap_or_else(|| "pipeline".into());
        }
        if let Some(bind) = update.bind_mode {
            spec.bind_mode = bind;
        }
        if let Some(mode) = update.mode_spec {
            spec.mode_spec = mode;
        }
        if let Some(description) = update.description {
            spec.description = description;
        }
        if let Some(icon) = update.icon {
            spec.icon = icon;
        }
        if let Some(display) = update.display_config {
            spec.display_config = display.unwrap_or_default();
        }
        if let Some(required) = update.requires_workspace {
            spec.requires_workspace = required;
        }
        if let Some(placeholder) = update.input_placeholder {
            spec.input_placeholder = placeholder;
        }
        if let Some(phrases) = update.quick_phrases {
            spec.quick_phrases = phrases.unwrap_or_default();
        }
        if let Some(policy) = update.knowledge_rerank {
            spec.knowledge_rerank = policy.map(|mut value| {
                if value.mode != "override" {
                    value.model_ref = None;
                }
                value
            });
        }
        spec.quick_phrases = spec
            .quick_phrases
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        if spec.quick_phrases.len() > 6
            || spec.quick_phrases.iter().any(|s| s.chars().count() > 120)
        {
            return Err(bad("Invalid quick phrases"));
        }
        Ok(())
    }
}

impl Document {
    pub(super) fn new_team(
        name: String,
        namespace: String,
        update: Update,
    ) -> Result<Self, FastApiError> {
        let mut doc = Self {
            api_version: api_version(),
            kind: kind(),
            metadata: Metadata {
                name,
                namespace,
                display_name: None,
                labels: None,
            },
            spec: Spec {
                quick_phrases: vec![],
                members: vec![],
                collaboration_model: "pipeline".into(),
                bind_mode: None,
                mode_spec: None,
                description: None,
                icon: None,
                display_config: Display::default(),
                requires_workspace: None,
                capability: None,
                input_placeholder: None,
                knowledge_rerank: None,
            },
            status: None,
        };
        doc.apply(update)?;
        Ok(doc)
    }

    /// Creation stores the sparse CRD assembled by the service before
    /// Pydantic fills defaults on subsequent edits.
    pub(super) fn create_document(&self) -> Result<Value, FastApiError> {
        let mut spec = serde_json::json!({"members":self.spec.members,"collaborationModel":self.spec.collaboration_model});
        let fields = serde_json::to_value(&self.spec).map_err(super::internal)?;
        for key in [
            "bind_mode",
            "modeSpec",
            "description",
            "icon",
            "displayConfig",
            "requiresWorkspace",
            "quick_phrases",
            "inputPlaceholder",
        ] {
            let mut field = fields[key].clone();
            if let Some(map) = field.as_object_mut() {
                map.retain(|_, v| !v.is_null());
            }
            if !field.is_null() && !(key == "displayConfig" && field == serde_json::json!({})) {
                spec[key] = field;
            }
        }
        if let Some(policy) = &self.spec.knowledge_rerank {
            spec["knowledgeRerank"] = serde_json::to_value(policy).map_err(super::internal)?;
        }
        let mut metadata =
            serde_json::json!({"name":self.metadata.name,"namespace":self.metadata.namespace});
        if let Some(labels) = &self.metadata.labels {
            metadata["labels"] = Value::Object(labels.clone());
        }
        if let Some(display) = &self.metadata.display_name {
            metadata["displayName"] = display.clone().into();
        }
        Ok(
            serde_json::json!({"kind":self.kind,"spec":spec,"status":{"state":available()},"metadata":metadata,"apiVersion":self.api_version}),
        )
    }
}
