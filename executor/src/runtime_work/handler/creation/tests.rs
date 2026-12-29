use super::*;

struct EnvGuard(Option<std::ffi::OsString>);
impl EnvGuard {
    fn home(path: &Path) -> Self {
        let previous = std::env::var_os("WEGENT_EXECUTOR_HOME");
        std::env::set_var("WEGENT_EXECUTOR_HOME", path);
        Self(previous)
    }
}
impl Drop for EnvGuard {
    fn drop(&mut self) {
        match self.0.take() {
            Some(value) => std::env::set_var("WEGENT_EXECUTOR_HOME", value),
            None => std::env::remove_var("WEGENT_EXECUTOR_HOME"),
        }
    }
}

fn profile(runtime: &str, name: &str) -> Value {
    json!({"runtime":runtime,"modelName":name,"label":name,"modelConfig":{
        "model_id":format!("upstream-{name}"),"api_key":format!("secret-{runtime}-{name}"),
        "base_url":"https://model.invalid","reasoning":{"effort":"medium"}
    }})
}

fn supervisor_profile(name: &str) -> Value {
    let mut model = profile("text", name);
    model["modelConfig"]["wework_model_kind"] = json!("model-interface");
    model["modelConfig"]["upstream_api_format"] = json!("openai-responses");
    model
}

fn intent() -> Value {
    json!({"schemaVersion":2,"deviceId":"creation-device","taskId":"new-task",
        "runtime":"codex","message":"Implement the requested change","workspacePath":"/tmp/project",
        "modelSelection":{"modelName":"model-a","modelType":"runtime","options":{}},
        "executionRequest":{"model_config":{"model_id":"unrelated","api_key":"wrong-source-secret"}}
    })
}

#[test]
fn persistent_effort_is_explicit_and_codex_only() {
    let mut input = intent();
    input["modelSelection"]["options"] = json!({"reasoning": "persistent"});
    input["modelOptions"] = normalized_selection(&input).unwrap().unwrap()["options"].clone();
    let mut request = ExecutionRequest {
        model_config: json!({"reasoning": {"effort": "medium"}}),
        ..Default::default()
    };
    input["runtime"] = json!("claude_code");
    assert!(apply_creation_options(&mut request, &input).is_err());
    assert_eq!(request.model_config["reasoning"]["effort"], "medium");

    input["runtime"] = json!("codex");
    apply_creation_options(&mut request, &input).unwrap();
    assert_eq!(request.model_config["reasoning"]["effort"], "persistent");
    assert_eq!(request.extra["reasoning_config"]["effort"], "persistent");
}

#[test]
fn creation_compiles_all_composer_fields_without_using_source_model_credentials() {
    let _guard = crate::test_env::lock();
    crate::test_env::runtime()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path());
            let handler = RuntimeWorkRpcHandler::new("creation-device", "/bin/false");
            handler
                .sync_creation_model_profiles(
                    json!({"profiles":[profile("codex","model-a"),supervisor_profile("model-b")]}),
                )
                .unwrap();
            let mut input = intent();
            input["executionRequest"]["fork_runtime"] = json!({"thread_id":"old-fork"});
            input["executionRequest"]["inherited_sessions"] = json!([{"thread_id":"old-session"}]);
            input["modelOptions"] = json!({"reasoning":"high","summary":"detailed","permissionMode":"workspace-write","speed":"fast","collaboration_mode":"plan"});
            input["runtimePermissionMode"] = json!("acceptEdits");
            input["projectInstructions"] = json!("Follow project rules");
            input["projectPlugins"] = json!([{"id":"plugin-a@market"}]);
            input["additionalSkills"] = json!([{"name":"skill-a","namespace":"team"}]);
            input["attachments"] =
                json!([{"file_path":"/tmp/requirements.md","filename":"requirements.md"}]);
            input["execution"] = json!({"workspace":{"source":"git_worktree","branch":"feature/creation"}});
            input["initialGoal"] = json!({"objective":"Complete the work","tokenBudget":12345});
            input["initialSupervisor"] = json!({"mode":"suggest","instructions":"Review progress","intervalSeconds":60,
                "modelSelection":{"modelName":"model-b","modelType":"runtime","options":{}}});
            input["additionalContext"] =
                json!({"selectedCode":{"kind":"untrusted","value":"selected code"}});
            let output = handler.compile_creation_intent(input).await.unwrap();
            let request = execution_request(&output).unwrap();
            assert_eq!(request.model_config["api_key"], "secret-codex-model-a");
            assert_eq!(request.model_config["reasoning"]["effort"], "high");
            assert_eq!(request.model_config["service_tier"], "fast");
            assert_eq!(request.model_config["reasoning"]["summary"], "detailed");
            assert_eq!(
                request.extra["runtime_permission_profile"],
                CODEX_WORKSPACE_PERMISSION_PROFILE
            );
            assert_eq!(request.extra["claude_permission_mode"], "acceptEdits");
            assert_eq!(request.extra["collaborationMode"], "plan");
            assert_eq!(
                request.extra["project_plugin_ids"],
                json!(["plugin-a@market"])
            );
            assert_eq!(request.extra["preload_skills"], json!(["skill-a"]));
            assert_eq!(
                request.extra["attachments"][0]["file_path"],
                "/tmp/requirements.md"
            );
            assert_eq!(
                request.extra["additionalContext"]["selectedCode"]["kind"],
                "untrusted"
            );
            assert_eq!(request.system_prompt, "Follow project rules");
            assert_eq!(request.workspace_source.as_deref(), Some("git_worktree"));
            assert_eq!(
                output["execution"]["workspace"]["branch"],
                "feature/creation"
            );
            assert_eq!(output["initialGoal"]["tokenBudget"], 12345);
            assert_eq!(
                output["initialSupervisor"]["modelConfig"]["api_key"],
                "secret-text-model-b"
            );
            assert!(request.new_session);
            assert!(request.fork_runtime.is_none());
            assert!(request.inherited_sessions.is_empty());
            assert!(!output.to_string().contains("wrong-source-secret"));
            assert!(!json!(handler.creation_profile_catalog())
                .to_string()
                .contains("secret-"));
        });
}

#[test]
fn creation_compiles_independent_supervisor_on_claude_code() {
    let _guard = crate::test_env::lock();
    crate::test_env::runtime().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path());
        let handler = RuntimeWorkRpcHandler::new("creation-device", "/missing/codex");
        let model = "local-model:review";
        handler
            .sync_creation_model_profiles(json!({
                "profiles":[profile("claude_code","model-a"),supervisor_profile(model)]
            }))
            .unwrap();
        let mut input = intent();
        input["runtime"] = json!("claude_code");
        input["workspacePath"] = json!(root.path());
        input["runtimePermissionMode"] = json!("plan");
        input["initialSupervisor"] = json!({
            "mode":"v2_suggest",
            "triggerMode":"manual",
            "intervalSeconds":30,
            "modelSelection":{"modelName":model,"modelType":"runtime"},
            "modelConfig":{"api_key":"untrusted","base_url":"https://untrusted.invalid"}
        });
        let output = handler.compile_creation_intent(input).await.unwrap();
        let request = execution_request(&output).unwrap();
        assert_eq!(output["runtime"], "claude_code");
        assert_eq!(request.extra["claude_permission_mode"], "plan");
        assert_eq!(
            request.model_config["api_key"],
            "secret-claude_code-model-a"
        );
        assert_eq!(
            output["initialSupervisor"]["modelSelection"]["modelName"],
            model
        );
        assert_eq!(
            output["initialSupervisor"]["modelConfig"]["api_key"],
            "secret-text-local-model:review"
        );
        assert!(handler
            .creation_profile_catalog()
            .iter()
            .all(|profile| profile["runtime"] != "text"));
        handler.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(0);
        let created = handler
            .dispatch_method("runtime.tasks.create", output)
            .await
            .unwrap();
        assert_eq!(created["status"], "queued");
        let review = handler
            .store
            .get_task("new-task")
            .unwrap()
            .supervisor
            .unwrap();
        assert_eq!(review.mode, "suggest");
        assert_eq!(review.trigger_mode, "manual");
        assert!(handler.scan_due_supervised_task_ids(now_ms()).is_empty());
    });
}

#[test]
fn creation_runtime_switch_and_profile_refresh_have_exact_identity() {
    let _guard = crate::test_env::lock();
    crate::test_env::runtime().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path());
        let handler = RuntimeWorkRpcHandler::new("creation-device", "/bin/false");
        handler
            .sync_creation_model_profiles(
                json!({"profiles":[profile("codex","shared"),profile("claude_code","shared")]}),
            )
            .unwrap();
        let mut input = intent();
        input["runtime"] = json!("claude_code");
        input["modelSelection"]["modelName"] = json!("shared");
        input["runtimePermissionMode"] = json!("plan");
        input["additionalContext"] =
            json!({"quote":{"kind":"untrusted","value":"External quotation"}});
        let output = handler
            .compile_creation_intent(input.clone())
            .await
            .unwrap();
        assert_eq!(
            output["executionRequest"]["model_config"]["api_key"],
            "secret-claude_code-shared"
        );
        assert!(output["executionRequest"]["prompt"]
            .as_str()
            .unwrap()
            .contains("[untrusted:quote]"));
        let mut updated = profile("claude_code", "shared");
        updated["modelConfig"]["api_key"] = json!("updated-secret");
        handler
            .sync_creation_model_profiles(json!({"profiles":[updated]}))
            .unwrap();
        assert_eq!(
            handler
                .compile_creation_intent(input.clone())
                .await
                .unwrap()["executionRequest"]["model_config"]["api_key"],
            "updated-secret"
        );
        input["deviceId"] = json!("other-device");
        assert!(handler.compile_creation_intent(input).await.is_err());
    });
}

#[test]
fn creation_preserves_backend_proxy_policy_for_primary_and_supervisor() {
    let _guard = crate::test_env::lock();
    crate::test_env::runtime()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path());
            let handler = RuntimeWorkRpcHandler::new("creation-device", "/bin/false");
            let mut model = profile("codex", "model-a");
            model["modelConfig"]["wework_model_kind"] = json!("codex-official");
            model["modelConfig"]["proxy"] = json!({"url":"http://source-device.invalid"});
            model["modelConfig"]["vision_sidecar"] =
                json!({"enabled":true,"proxy":{"url":"http://source-sidecar.invalid"}});
            handler
                .sync_creation_model_profiles(json!({"profiles":[model]}))
                .unwrap();
            let mut input = intent();
            let policy = json!({"proxy":{"url":"http://account-proxy.invalid"},"runtime_config":{"codex":{"proxy_configured":true,"use_proxy":true}}});
            input["creationProxyPolicy"] = json!({"url":"http://account-proxy.invalid"});
            input["executionRequest"]["model_config"] = policy.clone();
            input["initialSupervisor"] = json!({"mode":"suggest","instructions":"Review","intervalSeconds":30,
                "modelSelection":{"modelName":"model-a","modelType":"runtime","options":{"reasoningEffort":"low"}},"modelConfig":policy});
            let output = handler.compile_creation_intent(input).await.unwrap();
            for config in [
                &output["executionRequest"]["model_config"],
                &output["initialSupervisor"]["modelConfig"],
            ] {
                assert_eq!(config["proxy"]["url"], "http://account-proxy.invalid");
                assert_eq!(config["runtime_config"]["codex"]["use_proxy"], true);
                assert_eq!(
                    config["vision_sidecar"]["proxy"]["url"],
                    "http://account-proxy.invalid"
                );
            }
            assert_eq!(
                output["initialSupervisor"]["modelConfig"]["reasoning"]["effort"],
                "low"
            );
        });
}

// Keep the workspace alive until the isolated provider has released the task.
async fn wait_for_task_release(handler: &RuntimeWorkRpcHandler, task_id: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while handler
            .turn_scheduler
            .lock()
            .unwrap()
            .active_task_ids
            .contains_key(task_id)
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Prepared task did not settle");
}

#[test]
fn task_creation_rechecks_the_selected_project_even_when_another_shares_its_path() {
    use crate::runtime_work::handler::tests::{
        initialize_test_repository, isolated_runtime_work_handler_for_device,
    };

    crate::test_env::run_with_executor_home(async {
        let home = tempfile::tempdir().unwrap();
        let handler = isolated_runtime_work_handler_for_device(home.path(), "creation-device");
        let root = home.path().canonicalize().unwrap().join("source");
        initialize_test_repository(&root);
        let moved = root.with_file_name("moved");
        fs::create_dir(&moved).unwrap();
        let mut input = intent();
        input["workspacePath"] = json!(root);
        input["runtimeProjectKey"] = json!("selected");
        input["runtimeWorkspaceRoots"] = json!([root]);
        input["executionRequest"]["project_workspace_path"] = json!(root);
        input["executionRequest"]["runtime_project_key"] = json!("selected");
        input["executionRequest"]["runtime_workspace_roots"] = json!([root]);

        let save = |key: &str, roots: Value| {
            handler.dispatch_method(
                "runtime.projects.upsert_local",
                json!({"projectKey":key,"name":key,"roots":roots}),
            )
        };
        save("selected", json!([root])).await.unwrap();
        save("other", json!([root])).await.unwrap();
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(home.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();
        let mut worktree = input.clone();
        worktree["executionRequest"]["workspace_source"] = json!("git_worktree");
        worktree["execution"] = json!({"workspace":{"source":"git_worktree"}});
        let mut planning = handler.dispatch_method("runtime.tasks.create", worktree);
        assert!(futures_util::poll!(planning.as_mut()).is_pending());
        save("selected", json!([moved])).await.unwrap();
        assert_eq!(planning.await.unwrap_err().code, "invalid_creation_options");
        assert!(handler.store.task_overview("new-task").is_none());
        save("selected", json!([root])).await.unwrap();

        let mut conflicting = input.clone();
        conflicting["executionRequest"]["runtime_project_key"] = json!("other");
        let error = handler
            .dispatch_method("runtime.tasks.create", conflicting)
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_creation_options");
        assert!(handler.store.task_overview("new-task").is_none());

        for roots in [json!([root, moved]), json!([moved]), Value::Null] {
            if roots.is_null() {
                handler
                    .dispatch_method(
                        "runtime.workspaces.remove",
                        json!({"projectKey":"selected","workspacePath":moved}),
                    )
                    .await
                    .unwrap();
            } else {
                save("selected", roots.clone()).await.unwrap();
            }
            let error = handler
                .dispatch_method("runtime.tasks.create", input.clone())
                .await
                .unwrap_err();
            assert_eq!(error.code, "invalid_creation_options", "{error:?}");
            assert!(handler.store.task_overview("new-task").is_none());
            let index = CodexGlobalProjectIndex::load_shared();
            let saved = index
                .project_for_key("selected")
                .map(|project| &project.roots);
            assert_eq!(json!(saved), roots);
        }
        save("selected", json!([root])).await.unwrap();
        let created = handler
            .dispatch_method("runtime.tasks.create", input)
            .await
            .unwrap();
        assert_eq!(created["accepted"], true);
        wait_for_task_release(&handler, "new-task").await;
        let link = handler.store.task_overview("new-task").unwrap();
        assert_eq!(link.runtime_project_key.as_deref(), Some("selected"));
        assert_eq!(link.runtime_workspace_roots, [root.to_str().unwrap()]);
    });
}

#[test]
fn supervisor_tracks_commits_from_the_prepared_workspace() {
    use crate::runtime_work::{
        handler::tests::{
            initialize_test_repository, isolated_runtime_work_handler_for_device, run_test_git,
        },
        supervisor_review::{
            diff_collector::collect_bounded_diff, ReviewTargets, FAST_DIFF_BUDGET_BYTES,
        },
    };
    crate::test_env::run_with_executor_home(async {
        let home = tempfile::tempdir().unwrap();
        let repo = home.path().join("source");
        initialize_test_repository(&repo);
        run_test_git(&repo, &["branch", "review-start"]);
        fs::write(repo.join("tracked.txt"), "unrelated-branch-only\n").unwrap();
        run_test_git(&repo, &["commit", "-am", "other changes"]);
        let mut handler = isolated_runtime_work_handler_for_device(home.path(), "creation-device");
        let open = || {
            RuntimeWorkStore::open_device(
                home.path().join("index.json"),
                &home.path().join("tasks.sqlite"),
                true,
            )
        };
        handler.store = open();
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(home.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();
        handler
            .sync_creation_model_profiles(
                json!({"profiles":[profile("codex","model-a"),supervisor_profile("model-b")]}),
            )
            .unwrap();
        let mut diffs = Vec::new();
        for source in ["git_worktree", "local_path"] {
            let mut input = intent();
            input["taskId"] = json!(source);
            input["workspacePath"] = json!(repo);
            input["execution"] = json!({"workspace":{"source":source,"branch":"review-start"}});
            input["initialSupervisor"] = json!({"mode":"v2_suggest","triggerMode":"manual","intervalSeconds":60,
                "dataEgressAcknowledged":true, "instructions":"Check progress",
                "modelSelection":{"modelName":"model-b","modelType":"runtime","options":{}}});
            let created = handler
                .dispatch_method("runtime.tasks.create_from_intent", input)
                .await
                .unwrap();
            assert_eq!(created["accepted"], true, "{created}");
            wait_for_task_release(&handler, source).await;
            let link = open().task_overview(source).unwrap();
            let checkout = Path::new(&link.workspace_path);
            assert_eq!(
                checkout.canonicalize().unwrap() != repo.canonicalize().unwrap(),
                source == "git_worktree"
            );
            assert_eq!(
                fs::read_to_string(checkout.join("tracked.txt")).unwrap(),
                "base\n"
            );
            fs::write(checkout.join("progress.txt"), "post-launch-change\n").unwrap();
            run_test_git(checkout, &["add", "progress.txt"]);
            run_test_git(checkout, &["commit", "-m", "progress"]);
            let diff = collect_bounded_diff(
                checkout,
                link.supervisor.unwrap().baseline_commit_oid.as_deref(),
                &ReviewTargets::default(),
                FAST_DIFF_BUDGET_BYTES,
            )
            .unwrap();
            diffs.push((source, diff.diff));
        }
        assert!(
            diffs
                .iter()
                .all(|(_, diff)| diff.contains("post-launch-change")
                    && !diff.contains("unrelated-branch-only")),
            "{diffs:?}"
        );
    });
}

#[test]
fn creation_switches_branches_only_when_preparing_execution() {
    let _guard = crate::test_env::lock();
    crate::test_env::runtime().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path());
        let handler = RuntimeWorkRpcHandler::new("creation-device", "/bin/false");
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(root.path())
                .output()
                .unwrap()
        };
        assert!(git(&["init", "-b", "main"]).status.success());
        assert!(git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "init"
        ])
        .status
        .success());
        handler
            .sync_creation_model_profiles(json!({"profiles":[profile("codex","model-a")]}))
            .unwrap();
        let mut input = intent();
        input["workspacePath"] = json!(root.path());
        input["execution"] =
            json!({"workspace":{"source":"local_path","branch":"feature/new","createBranch":true}});
        let output = handler.compile_creation_intent(input).await.unwrap();
        assert_eq!(
            String::from_utf8(git(&["branch", "--show-current"]).stdout)
                .unwrap()
                .trim(),
            "main"
        );
        let mut request = execution_request(&output).unwrap();
        handler.prepare_creation_branch(&mut request).await.unwrap();
        assert_eq!(
            String::from_utf8(git(&["branch", "--show-current"]).stdout)
                .unwrap()
                .trim(),
            "feature/new"
        );
        assert!(!request.extra.contains_key("creation_branch"));
        request
            .extra
            .insert("creation_branch".into(), json!({"branch":"bad name"}));
        assert!(handler.prepare_creation_branch(&mut request).await.is_err());
    });
}

#[test]
fn creation_cloud_models_preserve_deployment_prefix_and_composer_model_options() {
    use axum::{routing::get, Json, Router};
    let _guard = crate::test_env::lock();
    crate::test_env::runtime()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path());
            let app = Router::new().route("/deployed/api/models/unified",get(|headers: axum::http::HeaderMap| async move {
                assert_eq!(headers["authorization"],"Bearer cloud-token");
                Json(json!({"data":[{"name":"cloud-primary","type":"public","namespace":"default","resourceUserId":0,
                    "runtime":{"family":"custom.openai-responses"},"isActive":true}]}))
            }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}/deployed/api/", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let mut handler = RuntimeWorkRpcHandler::new("creation-device", "/bin/false");
            handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
                backend_url: base.clone(),
                auth_token: "cloud-token".into(),
                ..Default::default()
            })));
            let mut input = intent();
            input["modelSelection"] = json!({"modelName":"cloud-primary","modelType":"public","options":{
                "weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"0",
                "weworkCloudModelContextWindow":"100000","weworkCloudModelMaxOutputTokens":"4000",
                "weworkCloudModelNativeToolSearch":"false","weworkCloudModelNativeNamespaceTools":"false",
                "weworkCloudModelCodexCatalogModelId":"catalog-model","weworkCloudModelCodexRequestMode":"standard",
                "weworkCloudVisionSidecar":json!({"modelName":"vision","modelType":"group","namespace":"images","resourceUserId":7,"apiFormat":"anthropic-messages","api_key":"untrusted-key"}).to_string()
            }});
            input["creationProxyPolicy"] = json!({"url":"http://account-provider-proxy.invalid"});
            let output = handler.compile_creation_intent(input).await.unwrap();
            let config = &output["executionRequest"]["model_config"];
            assert_eq!(
                config["base_url"],
                format!("{}runtime-work/llm-responses-proxy", base)
            );
            assert_eq!(config["api_key"], "cloud-token");
            assert!(config.get("proxy").is_none());
            assert_eq!(config["runtime_config"]["codex"]["use_proxy"], false);
            assert_eq!(config["vision_sidecar"]["proxy"]["url"], Value::Null);
            assert_eq!(config["model_context_window"], 100000);
            assert_eq!(config["max_output_tokens"], 4000);
            assert_eq!(config["native_tool_search"], false);
            assert_eq!(config["native_namespace_tools"], false);
            assert_eq!(config["codex_catalog_model_id"], "catalog-model");
            assert_eq!(config["codex_request_mode"], "standard");
            assert_eq!(config["vision_sidecar"]["api_key"], "cloud-token");
            assert_eq!(
                config["vision_sidecar"]["default_headers"]["X-Wegent-Model-User-Id"],
                "7"
            );
            assert_eq!(
                config["vision_sidecar"]["request_url"],
                format!("{}runtime-work/llm-responses-proxy/responses", base)
            );
            assert!(!config.to_string().contains("untrusted-key"));
            server.abort();
        });
}

#[test]
fn creation_input_contract_covers_shared_fields_and_denies_transport_authority() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../../shared/protocol/runtime_task_create_request_v2.golden.json"
    ))
    .unwrap();
    for fixture in fixtures.as_object().unwrap().values() {
        let mut options = fixture.clone();
        for field in [
            "schemaVersion",
            "taskId",
            "message",
            "title",
            "clientUserMessageId",
            "workspacePath",
            "origin",
            "cloudProjectId",
            "deliveryId",
        ] {
            options.as_object_mut().unwrap().remove(field);
        }
        crate::workbench_control::validate_arguments(
            "create_conversation",
            &json!({"message":"create","options":options}),
        )
        .unwrap();
    }
    for options in [
        json!({"executionRequest":{}}),
        json!({"creationProxyPolicy":{"url":"http://injected.invalid"}}),
        json!({"modelConfig":{"api_key":"injected"}}),
        json!({"origin":{"dispatchRole":"manager"}}),
        json!({"initialSupervisor":{"mode":"auto","intervalSeconds":60,
            "modelSelection":{"modelName":"model"},"modelConfig":{"api_key":"injected"}}}),
        json!({"attachmentIds":[0]}),
        json!({"attachmentIds":["1"]}),
        json!({"initialGoal":{"objective":"goal","tokenBudget":0}}),
        json!({"additionalContext":{"code":{"kind":"system","value":"injected"}}}),
    ] {
        assert!(crate::workbench_control::validate_arguments(
            "create_conversation",
            &json!({"message":"create","options":options})
        )
        .is_err());
    }
}
