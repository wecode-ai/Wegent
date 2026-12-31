//! Shared execution policy helpers for stand-ins and project coordinators.
use super::stand_in::settings_error;
use super::*;

fn text_interface_required() -> AppIpcError {
    AppIpcError::new("model_unavailable", "A text API model is required")
}

pub(super) struct TextInterface {
    pub upstream: local_model_proxy::LocalModelProxyUpstream,
    registration: Option<(Value, uuid::Uuid)>,
}

impl TextInterface {
    pub(super) fn check_current(&self, handler: &RuntimeWorkRpcHandler) -> Result<(), AppIpcError> {
        if let Some((selection, generation)) = &self.registration {
            handler.check_local_runner_model_generation(selection, *generation)?;
        }
        Ok(())
    }
}

impl RuntimeWorkRpcHandler {
    /// Use ordinary Team routing without opening a workspace or resuming a conversation.
    pub(super) async fn prepare_stand_in_text(
        &self,
        config: &Value,
        prompt: &Value,
    ) -> Result<TextInterface, AppIpcError> {
        let mut identity = config.clone();
        identity["workspace"] = Value::Null;
        let mut prepared = self
            .prepare_stand_in_execution(json!({"message":prompt}), &identity)
            .await?;
        let selection = prepared["runnerRouting"]["model"].take();
        let config = &prepared["executionRequest"]["model_config"];
        if config["wework_model_kind"] == "model-interface" {
            return self.registered_text_interface(&selection);
        }
        // The ordinary turn has already authorized the model. Preserve its
        // gateway protocol, interface headers and output budget.
        if config["wework_model_kind"] != "cloud" || selection["source"] != "cloud" {
            return Err(text_interface_required());
        }
        let upstream = local_model_proxy::upstream_from_model_config(config)
            .map_err(|_| text_interface_required())?
            .ok_or_else(text_interface_required)?;
        Ok(TextInterface {
            upstream,
            registration: None,
        })
    }

    pub(super) fn registered_text_interface(
        &self,
        selection: &Value,
    ) -> Result<TextInterface, AppIpcError> {
        let (config, generation) = self.local_runner_model_registration(selection)?;
        let upstream = self
            .text_generation_upstream(&config, None)?
            .ok_or_else(text_interface_required)?;
        Ok(TextInterface {
            upstream,
            registration: Some((selection.clone(), generation)),
        })
    }

    pub(super) async fn prepare_background_stand_in_execution(
        &self,
        payload: Value,
        config: &Value,
    ) -> Result<Value, AppIpcError> {
        self.prepare_stand_in_execution_mode(payload, config, true)
            .await
    }

    pub(super) async fn prepare_stand_in_review_execution(
        &self,
        payload: Value,
        config: &mut Value,
    ) -> Result<Value, AppIpcError> {
        let review = config["reviewModel"].clone();
        apply_background_model(config, &review);
        self.prepare_background_stand_in_execution(payload, config)
            .await
    }

    pub(super) async fn normalize_stand_in_agent(
        &self,
        agent: Value,
    ) -> Result<Value, AppIpcError> {
        if !matches!(
            agent["runtime"].as_str(),
            Some("codex" | "claude_code" | "acp")
        ) {
            return Err(AppIpcError::new(
                "unsupported_runtime",
                "Choose a supported execution tool for this agent",
            ));
        }
        self.normalize_stand_in_agent_policy(agent).await
    }

    async fn normalize_stand_in_agent_policy(
        &self,
        mut agent: Value,
    ) -> Result<Value, AppIpcError> {
        if !agent["execution_policy"].is_object() || !agent["model_policy"].is_object() {
            return Err(AppIpcError::new(
                "agent_configuration_required",
                "Configure the agent environment and model before enabling Stand-in",
            ));
        }
        if agent["execution_policy"]["mode"] == "fixed"
            && agent["execution_policy"]["environment_id"] != self.device_id
        {
            // Cloud policies identify a Device resource; local routing uses its Executor id.
            let devices = self
                .runtime_http(reqwest::Method::GET, "/devices/online", None)
                .await?;
            let matches = devices["items"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|device| {
                    device["id"].to_string().trim_matches('"')
                        == agent["execution_policy"]["environment_id"]
                            .to_string()
                            .trim_matches('"')
                        && ["device_id", "app_device_id"]
                            .iter()
                            .any(|key| device[key] == self.device_id)
                });
            if !matches {
                return Err(AppIpcError::new(
                    "agent_device_conflict",
                    "The selected agent requires another device",
                ));
            }
            agent["execution_policy"]["environment_id"] = json!(self.device_id);
        }
        Ok(agent)
    }
}

pub(super) fn apply_background_model(config: &mut Value, review: &Value) {
    if review["model"].is_object() {
        config["model"] = review["model"].clone();
    }
    if review["model"].is_object() || review["modelOptions"].is_object() {
        config["modelOptions"] = review["modelOptions"].clone();
    }
}

pub(super) fn apply_stand_in_agent(
    payload: &mut Value,
    agent: &Value,
    catalog: &Value,
    device: &str,
    selected_model: Option<&Value>,
) -> Result<(), AppIpcError> {
    copy_stand_in_team(payload, agent)?;
    resolve_stand_in_routing(payload, agent, catalog, device, selected_model)
}

pub(super) fn copy_stand_in_team(payload: &mut Value, agent: &Value) -> Result<(), AppIpcError> {
    if !agent["id"].as_str().is_some_and(|id| !id.is_empty())
        || !agent["bot"].as_array().is_some_and(|bots| !bots.is_empty())
    {
        return Err(AppIpcError::new(
            "stand_in_team_missing",
            "Bound Team has no executable Bots",
        ));
    }
    payload["projectInstructions"] = json!(crate::task_runtime::runner_routing::lead_instructions(
        agent["system_prompt"].as_str().unwrap_or_default(),
        agent["collaboration_model"].as_str(),
        &agent["bot"],
    ));
    payload["additionalSkills"] = agent["additional_skills"].clone();
    payload["projectPlugins"] = agent["plugins"].clone();
    payload["teamRef"] = agent["id"].clone();
    payload["collaboration_model"] = agent["collaboration_model"].clone();
    payload["bot"] = agent["bot"].clone();
    Ok(())
}

pub(super) fn resolve_stand_in_routing(
    payload: &mut Value,
    agent: &Value,
    catalog: &Value,
    device: &str,
    selected_model: Option<&Value>,
) -> Result<(), AppIpcError> {
    if let Some(model) = selected_model {
        let fixed = &agent["model_policy"];
        if fixed["mode"] == "fixed" && !matches_fixed_model(model, &fixed["model"]) {
            return Err(AppIpcError::new(
                "agent_model_conflict",
                "The selected agent requires its fixed model",
            ));
        }
    }
    let runtime = agent["runtime"].as_str().unwrap_or("codex");
    let default_model = if runtime == "acp" && agent["model_policy"]["mode"] == "fixed" {
        &agent["model_policy"]["model"]
    } else {
        default_stand_in_model(catalog, runtime).unwrap_or(&Value::Null)
    };
    payload["runtime"] = json!(runtime);
    payload["runnerPolicy"] = json!({"runtime":runtime,"execution_policy":agent["execution_policy"],"model_policy":agent["model_policy"]});
    payload["runnerSelection"] = json!({"execution_policy":{"mode":"fixed","environment_id":device},"model":selected_model.unwrap_or(default_model)});
    crate::task_runtime::runner_routing::resolve_pending(payload, Some(catalog), device).map_err(
        |error| match error {
            crate::task_runtime::TaskRuntimeError::Invalid(message)
                if message.starts_with("RUNNER_MODEL_UNAVAILABLE") =>
            {
                AppIpcError::new(
                    "model_unavailable",
                    "Configure an available model for the stand-in's execution tool",
                )
            }
            error => settings_error(error),
        },
    )
}

pub(super) fn matches_fixed_model(selected: &Value, fixed: &Value) -> bool {
    if fixed["source"] == "cloud" {
        // The picker identifies a cloud resource, while a saved policy also
        // records its upstream provider and model name.
        return selected["source"] == "cloud"
            && selected["runtime"] == fixed["runtime"]
            && fixed["cloud_model"].is_object()
            && selected["cloud_model"] == fixed["cloud_model"];
    }
    ["runtime", "provider", "model_id", "cloud_model"]
        .iter()
        .all(|key| selected[*key] == fixed[*key])
}

pub(super) fn default_stand_in_model<'a>(catalog: &'a Value, runtime: &str) -> Option<&'a Value> {
    let mut defaults = catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|model| model["runtime"] == runtime && model["is_default"] == true);
    let selected = defaults.next()?;
    defaults.next().is_none().then_some(selected)
}

/// Match an explicit selection or unique native default to its owning Team.
pub(super) fn background_stand_in_model(
    config: &Value,
    catalog: &Value,
    runtime: &str,
) -> Result<Value, AppIpcError> {
    let selected = config.get("model").filter(|model| !model.is_null());
    let model = selected.or_else(|| default_stand_in_model(catalog, runtime));
    model
        .filter(|model| model["runtime"] == runtime)
        .cloned()
        .ok_or_else(|| {
            AppIpcError::new(
                "model_unavailable",
                "Configure an available model for the stand-in's execution tool",
            )
        })
}

pub(super) fn cloud_agent_profile(row: &Value) -> Result<Value, AppIpcError> {
    let team = row["wegentTeamId"]
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or_else(|| {
            AppIpcError::new(
                "stand_in_team_missing",
                "Project leader has no saved Team binding",
            )
        })?;
    Ok(json!({
        "version":row["version"],
        "id":team.to_string(),"wegentTeamId":team,"name":row["name"],"runtime":row["runtime"],"status":row["status"],"can_use":row["canUse"],
        "execution_policy":row["executionPolicy"],"model_policy":row["modelPolicy"],"system_prompt":row["systemPrompt"],
        "additional_skills":row["additionalSkills"],"plugins":row["plugins"],"mcp_servers":row["mcpServers"]
    }))
}

#[cfg(test)]
mod background_model_tests {
    use super::*;

    #[test]
    fn fixed_cloud_models_match_the_resource_and_runtime() {
        let fixed = json!({"runtime":"codex","provider":"openai","model_id":"upstream",
            "source":"cloud","cloud_model":{"name":"project-model","type":"public",
                "namespace":"default","resource_user_id":0}});
        let mut selected = fixed.clone();
        selected["provider"] = json!("cloud_gateway");
        selected["model_id"] = json!("project-model");
        assert!(matches_fixed_model(&selected, &fixed));

        selected["cloud_model"]["resource_user_id"] = json!(7);
        assert!(!matches_fixed_model(&selected, &fixed));
        selected["cloud_model"] = fixed["cloud_model"].clone();
        selected["runtime"] = json!("claude_code");
        assert!(!matches_fixed_model(&selected, &fixed));
    }

    fn catalog() -> Value {
        json!({"models":[
            {"runtime":"claude_code","provider":"claude","model_id":"claude-default","is_default":true},
            {"runtime":"codex","provider":"native","model_id":"native-default","is_default":true},
            {"runtime":"codex","provider":"native","model_id":"other","is_default":false}
        ]})
    }

    #[test]
    fn background_model_uses_the_current_runtime_default_without_a_responsibility() {
        let config = json!({"enabled":true,"prompt":"","preferences":"","connections":[{"policy":{"automatic":true,"askBeforeAct":true,"immediate":false}}]});
        let before = config.clone();
        let model = background_stand_in_model(&config, &catalog(), "codex").unwrap();
        assert_eq!(model["model_id"], "native-default");
        assert_eq!(model["runtime"], "codex");
        let claude = background_stand_in_model(&config, &catalog(), "claude_code").unwrap();
        assert_eq!(claude["model_id"], "claude-default");
        assert_eq!(claude["runtime"], "claude_code");
        assert_eq!(
            config, before,
            "Resolving the model must not save settings or alter grants"
        );
    }

    #[test]
    fn background_model_preserves_explicit_selection_even_when_it_is_not_the_default() {
        let explicit =
            json!({"runtime":"codex","provider":"deleted-provider","model_id":"deleted-model"});
        assert_eq!(
            background_stand_in_model(&json!({"model":explicit}), &catalog(), "codex").unwrap(),
            explicit
        );
        assert_eq!(
            background_stand_in_model(
                &json!({"model":{"runtime":"claude_code","model_id":"chosen"}}),
                &catalog(),
                "codex"
            )
            .unwrap_err()
            .code,
            "model_unavailable"
        );
        assert_eq!(
            background_stand_in_model(&json!({"model":{}}), &catalog(), "codex")
                .unwrap_err()
                .code,
            "model_unavailable"
        );
    }

    #[test]
    fn background_model_never_picks_an_arbitrary_model_when_default_is_missing_or_ambiguous() {
        for models in [
            json!([]),
            json!([{"runtime":"codex","model_id":"first","is_default":false}]),
            json!([
                {"runtime":"codex","model_id":"first","is_default":true},
                {"runtime":"codex","model_id":"second","is_default":true}
            ]),
        ] {
            assert_eq!(
                background_stand_in_model(&json!({}), &json!({"models":models}), "codex")
                    .unwrap_err()
                    .code,
                "model_unavailable"
            );
        }
    }

    #[test]
    fn native_codex_default_requires_auth_only_for_official_openai_provider() {
        let _lock = crate::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        let codex_home = dir.path().join("codex");
        fs::create_dir_all(&codex_home).unwrap();
        let _codex_home =
            crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
        let _raw_codex_home =
            crate::test_env::ScalarEnv::set("CODEX_HOME", codex_home.to_str().unwrap());
        let _api_key = crate::test_env::ScalarEnv::set("OPENAI_API_KEY", "");

        assert!(super::super::providers::native_codex_default_is_usable(
            &json!({
                "runtime": "codex",
                "provider": "local-gateway",
                "model_id": "custom"
            })
        ));
        assert!(!super::super::providers::native_codex_default_is_usable(
            &json!({
                "runtime": "codex",
                "provider": "openai",
                "model_id": "gpt-5.3-codex"
            })
        ));

        {
            let _key = crate::test_env::ScalarEnv::set("OPENAI_API_KEY", "sk-test");
            assert!(super::super::providers::native_codex_default_is_usable(
                &json!({
                    "runtime": "codex",
                    "provider": "openai",
                    "model_id": "gpt-5.3-codex"
                })
            ));
        }

        fs::write(
            codex_home.join("auth.json"),
            json!({"auth_mode": "chatgpt", "tokens": {"access_token": "tok"}}).to_string(),
        )
        .unwrap();
        assert!(super::super::providers::native_codex_default_is_usable(
            &json!({
                "runtime": "codex",
                "provider": "openai",
                "model_id": "gpt-5.3-codex"
            })
        ));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Isolate CODEX_HOME, OPENAI_API_KEY, and CODEX_BINARY_PATH.
    async fn cloud_device_cold_start_falls_back_to_cloud_codex_model_across_all_execution_paths() {
        use axum::{http::HeaderMap, routing::get, Json, Router};

        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let codex_home = root.path().join("empty-codex-home");
        fs::create_dir_all(&codex_home).unwrap();
        let _codex_home =
            crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
        let _raw_codex_home =
            crate::test_env::ScalarEnv::set("CODEX_HOME", codex_home.to_str().unwrap());
        let _claude_home = crate::test_env::ScalarEnv::set(
            "WEGENT_CLAUDE_HOME",
            root.path().join("empty-claude-home").to_str().unwrap(),
        );
        let _api_key = crate::test_env::ScalarEnv::set("OPENAI_API_KEY", "");

        let router = Router::new().route(
            "/api/models/unified",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer wg-cloud-cold-start");
                Json(json!({"data":[
                    {"name":"cloud-gpt","type":"public","namespace":"default","resourceUserId":0,
                     "config":{"protocol":"openai-responses"},"contextWindow":128000}
                ]}))
            }),
        );
        let router = router
            .route("/api/devices/runtime-owner", get(|| async { Json(json!({"id":7})) }))
            .route("/api/runtime-work/llm-responses-proxy/responses", axum::routing::post(
                |headers: HeaderMap, Json(body):Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer wg-cloud-cold-start");
                    assert_eq!(body["model"], "cloud-gpt");
                    assert!(!body.to_string().contains("private-history"));
                    assert!(body.get("tools").is_none_or(|tools| tools == &json!([])));
                    let reply = json!({"type":"response.completed","response":{"status":"completed",
                        "output":[{"type":"message","content":[{"type":"output_text","text":r#"{"selected":[0]}"#}]}]}});
                    ([("content-type","text/event-stream")], format!("data: {reply}\n\n"))
                }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let connection = Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: url.clone(),
            auth_token: "wg-cloud-cold-start".into(),
            ..Default::default()
        })));

        // Case 1: Codex binary exists on disk, `model/list` returns unauthenticated official
        // `provider: "openai"` default -> MUST fall back to cloud model on background,
        // direct (no reasoning), and direct (with saved reasoning) execution paths.
        let mut handler = RuntimeWorkRpcHandler::new("cloud-device", "unused")
            .with_backend_connection(Arc::clone(&connection));
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        crate::runtime_work::handler::tests::native_history_test_support::install_native_history(
            &mut handler,
            root.path(),
            Vec::new(),
            None,
        );
        for (name, response) in [
            (
                "config_read",
                json!({"config":{"model":"gpt-5.3-codex","model_provider":"openai"}}),
            ),
            (
                "model_list",
                json!({"data":[{"id":"gpt-5.3-codex","model":"gpt-5.3-codex","isDefault":true}]}),
            ),
        ] {
            fs::write(
                root.path().join(format!("{name}.json")),
                response.to_string(),
            )
            .unwrap();
        }
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store
            .materialize_implicit_primary(7, "cloud-device")
            .unwrap();
        let settings = store.personal_stand_in(7, "cloud-device").unwrap();
        let mut config = settings["primary"].clone();
        config["userId"] = json!(7);
        config["model"] = Value::Null;

        let expected_base = format!("{url}/api/runtime-work/llm-responses-proxy");

        // 1a. Background execution (`prepare_background_stand_in_execution`)
        let bg = handler
            .prepare_background_stand_in_execution(
                json!({"taskId":"bg-1","title":"Assess","message":"Check items","origin":{"type":"stand_in_schedule"}}),
                &config,
            )
            .await
            .unwrap();
        assert_eq!(
            bg["executionRequest"]["model_config"]["model_id"],
            "cloud-gpt"
        );
        assert_eq!(
            bg["executionRequest"]["model_config"]["base_url"],
            expected_base
        );
        assert_eq!(
            bg["executionRequest"]["model_config"]["api_key"],
            "wg-cloud-cold-start"
        );
        assert_eq!(
            bg["executionRequest"]["model_config"]["runtime_config"]["codex"]["use_user_config"],
            false
        );

        // 1b. Direct execution (`else` branch: `config["model"] == null`, no reasoning)
        let direct = handler
            .prepare_stand_in_execution(
                json!({"taskId":"direct-1","title":"Work","message":"Handle msg","origin":{"type":"connection_work"}}),
                &config,
            )
            .await
            .unwrap();
        assert_eq!(
            direct["executionRequest"]["model_config"]["model_id"],
            "cloud-gpt"
        );
        assert_eq!(
            direct["executionRequest"]["model_config"]["base_url"],
            expected_base
        );
        assert_eq!(
            direct["executionRequest"]["model_config"]["api_key"],
            "wg-cloud-cold-start"
        );

        // A recipient without a local interface uses the same default as direct execution.
        let reply = handler.a2a_turn(json!({
            "taskId":"assistant-turn","recipient":{"kind":"assistant","name":"Assistant","instructions":""},
            "message":"Review","history":[{"question":"private-history","answer":"private-history"}],
            "references":[{"title":"Shared"}],"peers":[],"replies":[],"finalize":false
        }), Arc::new(|| true)).await.unwrap();
        assert_eq!(reply, json!({"taskId":"assistant-turn","selected":[0]}));

        // 1c. Direct execution (`if` branch: `config["model"] == null`, WITH saved reasoning)
        let mut config_with_reasoning = config.clone();
        config_with_reasoning["modelOptions"] = json!({"reasoning": "high"});
        let direct_reasoning = handler
            .prepare_stand_in_execution(
                json!({"taskId":"direct-2","title":"Work","message":"Handle msg","origin":{"type":"connection_work"}}),
                &config_with_reasoning,
            )
            .await
            .unwrap();
        assert_eq!(
            direct_reasoning["executionRequest"]["model_config"]["model_id"],
            "cloud-gpt"
        );
        assert_eq!(
            direct_reasoning["executionRequest"]["model_config"]["base_url"],
            expected_base
        );
        assert_eq!(
            direct_reasoning["executionRequest"]["model_config"]["reasoning"]["effort"],
            "high"
        );

        // Case 2: Codex binary exists on disk, but `list_codex_models` fails completely ->
        // `runner_catalog` still emits `"codex"` in `runtimes`, so cloud model validates & runs.
        let failing_codex = root.path().join("failing-codex.exe");
        crate::test_env::install_codex_script(&failing_codex, "#!/bin/sh\nexit 1\n");
        let _codex_bin =
            crate::test_env::ScalarEnv::set("CODEX_BINARY_PATH", failing_codex.to_str().unwrap());
        let mut failing_handler =
            RuntimeWorkRpcHandler::new("cloud-device", failing_codex.to_str().unwrap())
                .with_backend_connection(connection);
        failing_handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        let bg_when_catalog_fails = failing_handler
            .prepare_background_stand_in_execution(
                json!({"taskId":"bg-2","title":"Assess","message":"Check items","origin":{"type":"stand_in_schedule"}}),
                &config,
            )
            .await
            .unwrap();
        assert_eq!(
            bg_when_catalog_fails["executionRequest"]["model_config"]["model_id"],
            "cloud-gpt"
        );
        assert_eq!(
            bg_when_catalog_fails["executionRequest"]["model_config"]["base_url"],
            expected_base
        );

        server.abort();
    }
}
