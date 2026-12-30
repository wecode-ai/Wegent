// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Apply native tool preferences to the admitted turn, without changing the
//! installed plugins or enabling anything disabled in the user's configuration.
use super::*;

pub(super) const SEARCH_PLUGIN: &str = "wework-web-search-builtin@wework-personal";

#[derive(Debug, Clone, Copy)]
pub(super) enum NativeTool {
    Unavailable,
    Standalone,
    Hosted,
}

impl CodexLaunchConfig {
    pub(super) fn configure_search(
        &mut self,
        request: &ExecutionRequest,
        home: &Value,
        tool: NativeTool,
    ) {
        self.plugins.prefer_native(SEARCH_PLUGIN, tool);
        if matches!(tool, NativeTool::Unavailable) {
            return;
        }
        if let Some(mode) = codex_web_search_mode(&request.model_config) {
            // The task override already travels in the native launch parameters.
            if mode == "disabled" {
                self.plugins.keep_available(SEARCH_PLUGIN);
            }
        } else if request.cwd().is_some()
            && home["projects"]
                .as_object()
                .is_some_and(|projects| !projects.is_empty())
        {
            // Preserve the route while project bindings select their plugins.
            // Only Codex knows which project layers are trusted for this cwd.
            self.project_search_tool = Some(tool);
        } else {
            self.inherit_search_mode(tool, Some(home));
        }
    }

    pub(super) fn inherit_search_mode(&mut self, tool: NativeTool, config: Option<&Value>) {
        let config = config.filter(|value| value.is_object());
        // Hosted search requires an explicit opt-in. Omitting the setting lets
        // Codex advertise its default search tool alongside the bundled plugin.
        let mode = config
            .and_then(codex_web_search_mode)
            .or_else(|| matches!(tool, NativeTool::Hosted).then(|| "disabled".to_owned()));
        if config.is_none() || mode.as_deref() == Some("disabled") {
            self.plugins.keep_available(SEARCH_PLUGIN);
        }
        if let Some(mode) = mode {
            self.thread_config
                .insert("web_search".into(), Value::String(mode));
        }
    }
}

pub(super) enum TurnInput<'a> {
    Items(&'a [Value]),
    Text(&'a str),
}

#[derive(Debug, Clone, Default)]
pub(super) struct PluginSelection {
    alternatives: BTreeMap<&'static str, NativeTool>,
    pub(super) model_supports_hosted_tools: bool,
    inherited: Option<BTreeSet<String>>,
}

impl PluginSelection {
    /// Keep both outcomes so a change of model can release an earlier exclusion.
    pub fn prefer_native(&mut self, plugin: &'static str, tool: NativeTool) {
        self.alternatives.insert(plugin, tool);
    }

    pub fn keep_available(&mut self, plugin: &str) {
        if let Some(tool) = self.alternatives.get_mut(plugin) {
            *tool = NativeTool::Unavailable;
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

    pub fn apply(&self, input: TurnInput<'_>, params: &mut Map<String, Value>) {
        // Empty input resumes an interrupted turn with its original selection.
        if matches!(input, TurnInput::Items([])) || self.alternatives.is_empty() {
            return;
        }
        // Text-only requests need just their references, not a second copy
        // of the body, attachment processing or a scan of installed plugins.
        let mentions;
        let items = match input {
            TurnInput::Items(items) => items,
            TurnInput::Text(text) => {
                mentions = crate::prompt_mentions::prompt_mentions(text)
                    .iter()
                    .filter_map(|reference| {
                        structured_mention_input(reference.name()?, &reference.href)
                    })
                    .collect::<Vec<_>>();
                &mentions
            }
        };
        let selected = items
            .iter()
            .filter_map(selected_plugin)
            .collect::<BTreeSet<_>>();
        let mut disabled = match &self.inherited {
            Some(ids) => std::borrow::Cow::Borrowed(ids),
            // Direct turns have no resume response. Send even an empty list to
            // clear the exclusion left by a previous turn on that thread.
            None => std::borrow::Cow::Owned(BTreeSet::new()),
        };
        for (&id, &tool) in &self.alternatives {
            let name = id.split_once('@').map_or(id, |(name, _)| name);
            let available = match tool {
                NativeTool::Standalone => true,
                NativeTool::Hosted => self.model_supports_hosted_tools,
                NativeTool::Unavailable => false,
            };
            let hide = available && !selected.contains(id) && !selected.contains(name);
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
        let hides_search = |model_config, hosted| {
            let request = ExecutionRequest {
                model_config,
                ..Default::default()
            };
            let mut launch = build_codex_launch_config(&request).unwrap();
            launch.plugins.model_supports_hosted_tools = hosted;
            let params = turn_start_params(
                "thread",
                &request,
                &launch,
                vec![text_input("search".into())],
            );
            params["disabledPluginIds"] == json!([SEARCH_PLUGIN])
        };
        let native = json!({"model_provider":"openai"});
        assert!(hides_search(native.clone(), false));
        fs::write(&config, "web_search = 'disabled'\n").unwrap();
        assert!(!hides_search(native, true));
        assert!(hides_search(
            json!({"model_provider":"openai", "webSearch":"live"}),
            false
        ));
        fs::write(&config, "web_search = 'cached'\n").unwrap();
        for provider in ["gcp", "amazon-bedrock-runtime", "ollama", "lmstudio"] {
            assert!(!hides_search(json!({"model_provider":provider}), true));
        }
        assert!(hides_search(
            json!({"model_provider":"amazon-bedrock"}),
            true
        ));
        let direct = "web_search = 'cached'\n[model_providers.direct]\nname='Direct'\nbase_url='https://example.invalid/v1'\nauth={command='native-credential-helper'}\n";
        fs::write(&config, direct).unwrap();
        assert!(!hides_search(json!({"model_provider":"direct"}), true));
        fs::write(
            &config,
            format!("{direct}capabilities.external_web_access=true\n"),
        )
        .unwrap();
        assert!(hides_search(json!({"model_provider":"direct"}), true));
        let mut custom = json!({"base_url":"https://example.invalid/v1","api_key":"synthetic","upstream_api_format":"openai-responses"});
        assert!(!hides_search(custom.clone(), false));
        assert!(hides_search(custom.clone(), true));
        custom["codex_request_mode"] = json!("standard");
        assert!(!hides_search(custom.clone(), true));
        custom["codex_request_mode"] = json!("auto");
        custom["upstream_api_format"] = json!("openai-chat-completions");
        assert!(!hides_search(custom, true));
    }

    #[test]
    fn hosted_search_uses_the_same_opt_in_for_threads_and_plugins() {
        let request = ExecutionRequest::default();
        for (config, expected, disabled) in [
            (json!({}), "disabled", json!([])),
            (json!({"web_search":"live"}), "live", json!([SEARCH_PLUGIN])),
        ] {
            let mut launch = CodexLaunchConfig::default();
            launch.configure_search(&request, &config, NativeTool::Hosted);
            launch.plugins.model_supports_hosted_tools = true;
            let start = thread_start_params(&request, &launch);
            let resume = thread_resume_params("thread", &request, &launch);
            assert_eq!(start["config"]["web_search"], expected);
            assert_eq!(resume["config"]["web_search"], expected);
            let turn =
                turn_start_params("thread", &request, &launch, vec![text_input("hi".into())]);
            assert_eq!(turn["disabledPluginIds"], disabled);
        }
    }

    #[test]
    fn inherited_search_changes_refresh_the_thread_without_overriding_project_policy() {
        let home = json!({"web_search":"live","projects":{"/project":{"trust_level":"trusted"}}});
        let mut request = ExecutionRequest::default();
        let mut launch = CodexLaunchConfig::default();
        launch.configure_search(&request, &home, NativeTool::Standalone);
        let previous = mcp_reload::thread_context_configuration(&thread_resume_params(
            "thread", &request, &launch,
        ));
        assert_eq!(previous["web_search"], "live");

        request.project_workspace_path = Some("/project".into());
        let mut launch = CodexLaunchConfig::default();
        launch.configure_search(&request, &home, NativeTool::Standalone);
        let tool = launch.project_search_tool.take().unwrap();
        launch.inherit_search_mode(tool, Some(&json!({"web_search":"disabled"})));
        let desired = mcp_reload::thread_context_configuration(&thread_resume_params(
            "thread", &request, &launch,
        ));
        assert_eq!(desired["web_search"], "disabled");
        assert!(mcp_reload::thread_context_reload_required(
            Some(&previous),
            &desired,
            0
        ));
        let turn = turn_start_params(
            "thread",
            &request,
            &launch,
            vec![text_input("search".into())],
        );
        assert_eq!(turn["disabledPluginIds"], json!([]));

        // A project can bind the plugin before Codex resolves its search policy.
        let mut launch = CodexLaunchConfig::default();
        launch.configure_search(&request, &home, NativeTool::Hosted);
        launch.plugins.keep_available(SEARCH_PLUGIN);
        let tool = launch.project_search_tool.take().unwrap();
        launch.inherit_search_mode(tool, Some(&json!({})));
        let resume = thread_resume_params("thread", &request, &launch);
        assert_eq!(resume["config"]["web_search"], "disabled");
    }

    #[test]
    fn explicit_choices_release_only_the_matching_exclusion_on_resume() {
        let mut selection = PluginSelection::default();
        selection.prefer_native(SEARCH_PLUGIN, NativeTool::Standalone);
        selection.inherit(&mut json!({"disabledPluginIds":["other@local", SEARCH_PLUGIN]}));
        let params = |selection: &PluginSelection, input: Vec<Value>| {
            let mut params = Map::new();
            selection.apply(TurnInput::Items(&input), &mut params);
            Value::Object(params)
        };
        let ordinary = vec![text_input(format!("联网搜索 {SEARCH_PLUGIN} SearXNG"))];
        assert_eq!(params(&selection, ordinary.clone()), json!({}));
        assert_eq!(params(&selection, vec![]), json!({}));
        let mentioned = turn_input_with_plugin_skills(
            &json!(format!("[$Search](plugin://{SEARCH_PLUGIN})")),
            &PluginSkillResolver::default(),
        );
        let released = json!({"disabledPluginIds":["other@local"]});
        assert_eq!(params(&selection, mentioned), released);
        selection.keep_available(SEARCH_PLUGIN);
        assert_eq!(params(&selection, ordinary), released);
    }
}
