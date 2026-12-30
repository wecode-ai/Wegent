// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The same bundled vocabulary governs the tool schema and the receiving API.
//! Only catalog entries may be rendered. A project can select a profile but
//! cannot supply replacement strings, prompts, or a destination through a signal.

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

pub const CANDIDATE_TAG: &str = "feedback-candidate";
pub const FIELDS: [&str; 3] = ["area", "symptom", "evidence"];
type Translations = BTreeMap<String, String>;

#[derive(Deserialize)]
struct Catalog {
    profiles: BTreeMap<String, BTreeSet<String>>,
    labels: BTreeMap<String, BTreeMap<String, Translations>>,
    messages: BTreeMap<String, BTreeMap<String, Translations>>,
}

static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("feedback.json")).expect("feedback catalog")
});

pub fn profile_ids() -> Vec<&'static str> {
    CATALOG.profiles.keys().map(String::as_str).collect()
}

pub fn locale_ids() -> Vec<&'static str> {
    CATALOG.messages["review"]["title"]
        .keys()
        .map(String::as_str)
        .collect()
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Profile {
    id: &'static str,
    locale: &'static str,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            id: "general",
            locale: "zh-CN",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Signal([&'static str; 3]);

impl Signal {
    /// Validate the wire values first. The trusted receiving rule then narrows
    /// the selection to the profile it authorized at creation.
    pub fn from_keys(area: &str, symptom: &str, evidence: &str) -> Option<Self> {
        let key = |field: &str, value: &str| {
            CATALOG
                .labels
                .get(field)?
                .get_key_value(value)
                .map(|(k, _)| k.as_str())
        };
        Some(Self([
            key("area", area)?,
            key("symptom", symptom)?,
            key("evidence", evidence)?,
        ]))
    }
}

#[derive(Clone, Copy)]
pub enum Source {
    Feedback,
    Review,
}

impl Profile {
    pub fn id(self) -> &'static str {
        self.id
    }

    pub fn locale(self) -> &'static str {
        self.locale
    }

    pub fn select(id: Option<&str>, locale: Option<&str>) -> Option<Self> {
        let default = Self::default();
        let (key, _) = CATALOG.profiles.get_key_value(id.unwrap_or(default.id))?;
        let (locale, _) =
            CATALOG.messages["review"]["title"].get_key_value(locale.unwrap_or(default.locale))?;
        Some(Self {
            id: key.as_str(),
            locale: locale.as_str(),
        })
    }

    pub fn schema(self) -> Value {
        let mut properties = json!({});
        for field in FIELDS {
            let choices: Vec<_> = CATALOG.labels[field]
                .keys()
                .filter(|key| field != "area" || CATALOG.profiles[self.id].contains(*key))
                .collect();
            properties[field] = json!({"type":"string","enum":choices});
        }
        json!({"type":"object","properties":properties,"required":FIELDS,"additionalProperties":false})
    }

    pub fn parse(self, args: &Value) -> Option<Signal> {
        if args.as_object()?.len() != FIELDS.len() {
            return None;
        }
        let signal = Signal::from_keys(
            args["area"].as_str()?,
            args["symptom"].as_str()?,
            args["evidence"].as_str()?,
        )?;
        self.accepts(signal).then_some(signal)
    }

    fn accepts(self, signal: Signal) -> bool {
        CATALOG.profiles[self.id].contains(signal.0[0])
    }

    pub fn candidate(self, signal: Signal, source: Source) -> Option<Value> {
        if !self.accepts(signal) {
            return None;
        }
        let copy = &CATALOG.messages[match source {
            Source::Feedback => "feedback",
            Source::Review => "review",
        }];
        let render = |part: &str| {
            let mut text = copy[part][self.locale].clone();
            for (field, key) in FIELDS.into_iter().zip(signal.0) {
                text = text.replace(
                    &format!("{{{field}}}"),
                    &CATALOG.labels[field][key][self.locale],
                );
            }
            text
        };
        Some(
            json!({"title":render("title"),"description":render("description"),
            "tags":[CANDIDATE_TAG],"notify_assignee":false,"require_native_project":true}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selectable_profiles_only_render_known_localized_signals() {
        for id in profile_ids() {
            for locale in locale_ids() {
                let profile = Profile::select(Some(id), Some(locale)).unwrap();
                let schema = profile.schema();
                for area in &CATALOG.profiles[id] {
                    let input = json!({"area":area,"symptom":"lost","evidence":"steps"});
                    let signal = profile.parse(&input).unwrap();
                    assert!(schema["properties"]["area"]["enum"]
                        .as_array()
                        .unwrap()
                        .contains(&input["area"]));
                    for source in [Source::Review, Source::Feedback] {
                        let issue = profile.candidate(signal, source).unwrap();
                        assert!(!issue["description"].as_str().unwrap().contains('{'));
                        assert!(issue["title"].as_str().unwrap().chars().count() <= 255);
                    }
                }
            }
        }
        let signal = Signal::from_keys("billing", "lost", "steps").unwrap();
        let profile = Profile::select(Some("wework"), Some("en")).unwrap();
        assert!(profile.candidate(signal, Source::Feedback).is_none());
        assert!(Profile::select(Some("private"), None).is_none());
        assert!(Profile::select(None, Some("private")).is_none());
    }
}
