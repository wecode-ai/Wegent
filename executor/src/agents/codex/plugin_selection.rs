// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Apply native tool preferences to the admitted turn, without changing the
//! installed plugins or enabling anything disabled in the user's configuration.
use super::*;

pub(super) const SEARCH_PLUGIN: &str = "wework-web-search-builtin@wework-personal";

#[derive(Debug, Clone, Default)]
pub(super) struct PluginSelection {
    alternatives: BTreeMap<&'static str, bool>,
    inherited: Option<BTreeSet<String>>,
}

impl PluginSelection {
    /// Keep both outcomes so a change of model can release an earlier exclusion.
    pub fn prefer_native(&mut self, plugin: &'static str, available: bool) {
        self.alternatives.insert(plugin, available);
    }

    pub fn bind(&mut self, plugin: &str) {
        if let Some(prefer_native) = self.alternatives.get_mut(plugin) {
            *prefer_native = false;
        }
    }

    pub fn inherit(&mut self, response: &mut Value) {
        let Some(ids) = response
            .get_mut("disabledPluginIds")
            .and_then(Value::as_array_mut)
        else {
            return;
        };
        self.inherited = Some(
            ids.drain(..)
                .filter_map(|id| match id {
                    Value::String(id) => Some(id),
                    _ => None,
                })
                .collect(),
        );
    }

    pub fn apply(&self, input: &[Value], params: &mut Map<String, Value>) {
        // Empty input resumes an interrupted turn with its original selection.
        if input.is_empty() || self.alternatives.is_empty() {
            return;
        }
        let selected = input
            .iter()
            .filter_map(selected_plugin)
            .collect::<BTreeSet<_>>();
        let mut disabled = match &self.inherited {
            Some(ids) => std::borrow::Cow::Borrowed(ids),
            // Direct turns have no resume response. Send even an empty list to
            // clear the exclusion left by a previous turn on that thread.
            None => std::borrow::Cow::Owned(BTreeSet::new()),
        };
        for (&id, &native) in &self.alternatives {
            let name = id.split_once('@').map_or(id, |(name, _)| name);
            let hide = native && !selected.contains(id) && !selected.contains(name);
            if hide != disabled.contains(id) {
                if hide {
                    disabled.to_mut().insert(id.to_owned());
                } else {
                    disabled.to_mut().remove(id);
                }
            }
        }
        // Omission preserves the selection on unchanged threads.
        if let std::borrow::Cow::Owned(ids) = disabled {
            params.insert(
                "disabledPluginIds".into(),
                Value::Array(ids.into_iter().map(Value::String).collect()),
            );
        }
    }
}

fn selected_plugin(item: &Value) -> Option<&str> {
    match item["type"].as_str()? {
        "mention" => item["path"].as_str()?.strip_prefix("plugin://"),
        "skill" => item["name"].as_str()?.split_once(':').map(|(name, _)| name),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_search_follows_route_and_respects_config_precedence() {
        let _environment = super::super::tests::environment::LaunchEnvironment::new();
        let config = wework_codex_home().join("config.toml");
        let hides_search = |model_config| {
            let request = ExecutionRequest {
                model_config,
                ..Default::default()
            };
            let launch = build_codex_launch_config(&request).unwrap();
            let params = turn_start_params(
                "thread",
                &request,
                &launch,
                vec![text_input("search".into())],
            );
            params["disabledPluginIds"] == json!([SEARCH_PLUGIN])
        };
        let native = json!({"model_provider":"openai"});
        assert!(hides_search(native.clone()));
        fs::write(&config, "web_search = 'disabled'\n").unwrap();
        assert!(!hides_search(native));
        assert!(hides_search(
            json!({"model_provider":"openai", "webSearch":"live"})
        ));
        fs::write(&config, "web_search = 'cached'\n").unwrap();
        let mut custom = json!({"base_url":"https://example.invalid/v1","api_key":"synthetic","upstream_api_format":"openai-responses"});
        assert!(hides_search(custom.clone()));
        custom["codex_request_mode"] = json!("standard");
        assert!(!hides_search(custom.clone()));
        custom["codex_request_mode"] = json!("auto");
        custom["upstream_api_format"] = json!("openai-chat-completions");
        assert!(!hides_search(custom));
    }

    #[test]
    fn explicit_choices_release_only_the_matching_exclusion_on_resume() {
        let mut selection = PluginSelection::default();
        selection.prefer_native(SEARCH_PLUGIN, true);
        selection.inherit(&mut json!({"disabledPluginIds":["other@local", SEARCH_PLUGIN]}));
        let params = |selection: &PluginSelection, input: Vec<Value>| {
            let mut params = Map::new();
            selection.apply(&input, &mut params);
            Value::Object(params)
        };
        let ordinary = vec![text_input("search".into())];
        assert_eq!(params(&selection, ordinary.clone()), json!({}));
        assert_eq!(params(&selection, vec![]), json!({}));
        let mentioned = turn_input_with_plugin_skills(
            &json!(format!("[$Search](plugin://{SEARCH_PLUGIN})")),
            &PluginSkillResolver::default(),
        );
        let released = json!({"disabledPluginIds":["other@local"]});
        assert_eq!(params(&selection, mentioned), released);
        selection.bind(SEARCH_PLUGIN);
        assert_eq!(params(&selection, ordinary), released);
    }
}
