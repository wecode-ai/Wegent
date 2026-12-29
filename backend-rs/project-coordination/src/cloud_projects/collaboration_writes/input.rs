// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Request models and document merging for project-owned collaboration groups.
use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{CollaborationGroupItem, FastApiError};

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub(super) struct Member {
    pub kind: String,
    #[serde(deserialize_with = "snowflake")]
    pub id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    responsibility: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_override: Option<Value>,
}

fn snowflake<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    let v = Value::deserialize(de)?;
    Ok(wegent_python_compat::json_compat::python_str(&v))
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub(super) struct Stage {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    pub assignee: Option<Member>,
}

#[derive(Serialize, Deserialize, Default, Debug)]
struct Requirements {
    #[serde(default)]
    required_tags: Vec<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
struct TemplateIdentity {
    name: String,
    version: String,
}

impl TemplateIdentity {
    fn valid(&self) -> bool {
        // Use the collaboration template displayName and version limits.
        !self.name.trim().is_empty()
            && self.name.chars().count() <= 200
            && self.version.len() <= 100
            && self
                .version
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && self
                .version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    }
}

#[derive(Deserialize, Debug)]
pub(super) struct Input {
    pub name: Option<String>,
    description: Option<String>,
    instructions: Option<String>,
    leader: Option<Member>,
    members: Option<Vec<Member>>,
    coordination_mode: Option<String>,
    stages: Option<Vec<Stage>>,
    execution_requirements: Option<Requirements>,
    template_source: Option<TemplateIdentity>,
}

pub(super) struct Document {
    pub name: String,
    pub payload: Value,
    pub validate_roster: bool,
    pub leader: Member,
    pub members: Vec<Member>,
    pub stages: Vec<Stage>,
    template_source: Option<TemplateIdentity>,
}

impl Document {
    /// Snapshot validated bindings only. The leader also appears in the member list.
    pub(super) fn capture_template_source(&mut self) {
        let Some(source) = self.template_source.take() else {
            return;
        };
        let mut responsibilities = serde_json::Map::new();
        for member in std::iter::once(&self.leader).chain(&self.members) {
            if member.kind == "agent" {
                responsibilities
                    .entry(&member.id)
                    .or_insert_with(|| json!(member.responsibility));
            }
        }
        self.payload["metadata"]["templateSource"] = json!({
            "name":source.name, "version":source.version, "responsibilities": responsibilities
        });
    }
}

fn invalid(body: &Value, field: Option<&str>, kind: &str, message: &str) -> FastApiError {
    let loc = field.map_or_else(|| json!(["body"]), |field| json!(["body", field]));
    let input = field.and_then(|f| body.get(f)).unwrap_or(body);
    FastApiError::request_validation(json!([{"type":kind,"loc":loc,"msg":message,"input":input}]))
}

fn check_member(m: &Member) -> bool {
    matches!(m.kind.as_str(), "agent" | "human")
        && m.name.chars().count() <= 200
        && m.responsibility.chars().count() <= 2000
}

impl Input {
    pub(super) fn parse(body: Value, update: bool) -> Result<(Self, i64), FastApiError> {
        if !body.is_object() {
            return Err(invalid(
                &body,
                None,
                "model_attributes_type",
                "Input should be a valid dictionary or object to extract fields from",
            ));
        }
        let fields = if update {
            &["version"][..]
        } else {
            &["name", "leader", "members"][..]
        };
        let missing:Vec<_>=fields.iter().filter(|field|body.get(**field).is_none())
            .map(|field|json!({"type":"missing","loc":["body",field],"msg":"Field required","input":body})).collect();
        if !missing.is_empty() {
            return Err(FastApiError::request_validation(missing));
        }
        let version = if update {
            let v = &body["version"];
            let value = v
                .as_i64()
                .or_else(|| v.as_str()?.trim().parse().ok())
                .or_else(|| v.as_bool().map(i64::from))
                .or_else(|| {
                    let f = v.as_f64()?;
                    (f.fract() == 0.0 && f.abs() < i64::MAX as f64).then_some(f as i64)
                })
                .ok_or_else(|| {
                    invalid(
                        &body,
                        Some("version"),
                        "int_parsing",
                        "Input should be a valid integer, unable to parse string as an integer",
                    )
                })?;
            if value < 1 {
                return Err(invalid(
                    &body,
                    Some("version"),
                    "greater_than_equal",
                    "Input should be greater than or equal to 1",
                ));
            }
            value
        } else {
            0
        };
        if !update {
            for f in [
                "name",
                "leader",
                "members",
                "description",
                "instructions",
                "stages",
                "coordination_mode",
                "execution_requirements",
            ] {
                if body.get(f).is_some_and(Value::is_null) {
                    return Err(invalid(
                        &body,
                        Some(f),
                        "value_error",
                        "Input cannot be null",
                    ));
                }
            }
        }
        let mut input: Self = Self::deserialize(&body)
            .map_err(|e| invalid(&body, None, "value_error", &e.to_string()))?;
        if let Some(source) = body.get("template_source")
            && (update
                || !source.is_object()
                || !input
                    .template_source
                    .as_ref()
                    .is_some_and(TemplateIdentity::valid))
        {
            return Err(invalid(
                &body,
                Some("template_source"),
                "value_error",
                "A valid template name and version can only be supplied on creation",
            ));
        }
        if update
            && input.name.is_none()
            && input.description.is_none()
            && input.instructions.is_none()
            && input.leader.is_none()
            && input.members.is_none()
            && input.coordination_mode.is_none()
            && input.stages.is_none()
            && input.execution_requirements.is_none()
        {
            return Err(invalid(
                &body,
                None,
                "value_error",
                "Value error, Collaboration group update must change at least one field",
            ));
        }
        for (field, text, limit) in [
            ("name", &input.name, 100),
            ("description", &input.description, 20_000),
            ("instructions", &input.instructions, 50_000),
        ] {
            if text.as_ref().is_some_and(|v| v.chars().count() > limit) {
                return Err(invalid(
                    &body,
                    Some(field),
                    "string_too_long",
                    &format!("String should have at most {limit} characters"),
                ));
            }
        }
        if input.name.as_deref() == Some("") {
            return Err(invalid(
                &body,
                Some("name"),
                "string_too_short",
                "String should have at least 1 character",
            ));
        }
        if input
            .coordination_mode
            .as_deref()
            .is_some_and(|mode| mode != "manager")
        {
            return Err(invalid(
                &body,
                Some("coordination_mode"),
                "literal_error",
                "Input should be 'manager'",
            ));
        }
        if input.members.as_ref().is_some_and(Vec::is_empty) {
            return Err(invalid(
                &body,
                Some("members"),
                "too_short",
                "List should have at least 1 item after validation, not 0",
            ));
        }
        if input
            .leader
            .iter()
            .chain(input.members.iter().flatten())
            .any(|m| !check_member(m))
        {
            return Err(invalid(
                &body,
                Some("members"),
                "value_error",
                "Invalid collaboration group member",
            ));
        }
        if input.stages.as_ref().is_some_and(|s| {
            s.len() > 50
                || s.iter().any(|stage| {
                    !(1..=100).contains(&stage.id.chars().count())
                        || !(1..=100).contains(&stage.name.chars().count())
                        || stage.description.chars().count() > 20_000
                        || stage
                            .assignee
                            .as_ref()
                            .is_some_and(|m| !check_member(m) || m.model_override.is_some())
                })
        }) {
            return Err(invalid(
                &body,
                Some("stages"),
                "value_error",
                "Invalid collaboration group stages",
            ));
        }
        if input
            .execution_requirements
            .as_ref()
            .is_some_and(|v| v.required_tags.len() > 50)
        {
            return Err(invalid(
                &body,
                Some("execution_requirements"),
                "too_long",
                "List should have at most 50 items after validation",
            ));
        }
        for member in input.members.iter_mut().flatten() {
            if let Some(model) = &mut member.model_override {
                super::super::runner_selection::model_identity(
                    model,
                    &["body", "members", "model_override"],
                )?;
            }
        }
        Ok((input, version))
    }

    pub(super) fn merge(
        self,
        current: Option<&CollaborationGroupItem>,
        previous: &Value,
        version: i64,
    ) -> Result<Document, FastApiError> {
        let name = self
            .name
            .or_else(|| current.map(|c| c.name.clone()))
            .ok_or_else(FastApiError::internal)?;
        let managed = current.is_some_and(|c| c.personal_team_managed);
        let stage_change = self.stages.is_some();
        let leader = match self.leader {
            Some(m) => m,
            None => Member::deserialize(&current.ok_or_else(FastApiError::internal)?.leader)
                .map_err(|_| FastApiError::internal())?,
        };
        let members = match self.members {
            Some(m) => m,
            None => old_members(current.ok_or_else(FastApiError::internal)?)?,
        };
        if leader.model_override.is_some()
            || members.iter().any(|m| {
                m.model_override.is_some()
                    && (m.kind != "agent" || super::identity(m) == super::identity(&leader))
            })
        {
            return Err(super::invalid(
                "Only agent collaborators can select a model",
            ));
        }
        let stages = match (self.stages, current) {
            (Some(s), _) => s,
            (None, Some(old)) => old_stages(old)?,
            (None, None) => vec![],
        };
        let requirements = match (self.execution_requirements, current) {
            (Some(r), _) => r,
            (None, Some(old)) => Requirements::deserialize(&old.execution_requirements)
                .map_err(|_| FastApiError::internal())?,
            (None, None) => Requirements::default(),
        };
        let mut metadata = json!({"name":name});
        if let Some(source) = previous["metadata"].get("templateSource") {
            metadata["templateSource"] = source.clone();
        }
        let next_version = version.checked_add(1).ok_or_else(FastApiError::internal)?;
        let mut status = json!({"state":"active","version":next_version});
        let mut validate_roster = true;
        if let Some(old) = current.filter(|_| managed) {
            if name != old.name
                || leader
                    != Member::deserialize(&old.leader).map_err(|_| FastApiError::internal())?
                || members != old_members(old)?
            {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Update the personal team or its project Agent bindings to change the roster",
                ));
            }
            validate_roster = stage_change && stages != old_stages(old)?;
            metadata["personalTeamSource"] = previous["metadata"]["personalTeamSource"].clone();
            status = previous["status"].clone();
            status["version"] = json!(next_version);
        }
        let description = self
            .description
            .or_else(|| current.map(|c| c.description.clone()))
            .unwrap_or_default();
        let instructions = self
            .instructions
            .or_else(|| current.map(|c| c.instructions.clone()))
            .unwrap_or_default();
        let payload = json!({"apiVersion":"agent.wecode.io/v1","kind":"CollaborationGroup","metadata":metadata,
            "spec":{"description":description,"instructions":instructions,"leader":leader,"members":members,
                    "coordinationMode":"manager","stages":stages,"executionRequirements":requirements},"status":status});
        Ok(Document {
            name,
            payload,
            validate_roster,
            leader,
            members,
            stages,
            template_source: self.template_source,
        })
    }
}

fn old_members(old: &CollaborationGroupItem) -> Result<Vec<Member>, FastApiError> {
    old.members
        .iter()
        .map(|m| Member::deserialize(m).map_err(|_| FastApiError::internal()))
        .collect()
}

fn old_stages(old: &CollaborationGroupItem) -> Result<Vec<Stage>, FastApiError> {
    old.stages
        .iter()
        .map(|s| Stage::deserialize(s).map_err(|_| FastApiError::internal()))
        .collect()
}
