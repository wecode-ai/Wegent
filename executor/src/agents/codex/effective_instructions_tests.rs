use super::*;

const MANIFEST_KEY: &str = "wework.host-policy.z-manifest";

#[test]
fn coordinate_team_delegates_and_reports_every_configured_member_by_default() {
    let mut request = ExecutionRequest {
        bot: json!([
            {"name": "lead", "shell_type": "Codex"},
            {"id": 17, "name": "Planner", "shell_type": "Codex"},
            {"id": 18, "name": "Reviewer", "shell_type": "Codex"}
        ]),
        ..Default::default()
    };
    let launch = CodexLaunchConfig::default();
    assert!(!effective_instructions::text(&request, &launch).contains("Codex Team coordination"));

    request.extra.insert("mode".into(), json!("coordinate"));
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("source", &request, &launch),
        effective_instructions::turn_context_for_test(&request),
    ] {
        let text = params["developerInstructions"].as_str().unwrap();
        assert!(text.contains("Only the root Team lead coordinates this roster"));
        assert!(text.contains("Assign work to every configured Team member using native subagents"));
        assert!(text.contains("Team roles: planner-17, reviewer-18"));
        assert!(text.contains("Use the native wait tools"));
        assert!(text.contains("reason in a progress update"));
        assert!(text.contains("In the final answer, report every member still unfinished"));
    }

    request
        .extra
        .insert("collaborationMode".into(), json!("single"));
    assert!(!effective_instructions::text(&request, &launch).contains("Codex Team coordination"));
    request.extra.remove("collaborationMode");
    request.extra.insert("enable_tools".into(), json!(false));
    assert!(!effective_instructions::text(&request, &launch).contains("Codex Team coordination"));
}

#[test]
fn source_question_channels_follow_scoped_provider_guidance_without_vendor_rules() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "origin".into(),
        json!({"type":"connection_work","sourceProvider":"example/source","askBeforeAct":true}),
    );
    let launch = CodexLaunchConfig::default();
    for params in [
        thread_start_params(&request, &launch),
        thread_resume_params("source", &request, &launch),
        thread_fork_params("source", None, &request, &launch),
        effective_instructions::turn_context_for_test(&request),
    ] {
        let instructions = params["developerInstructions"].as_str().unwrap();
        assert!(instructions.contains("use the current scoped provider assistance"));
        assert!(instructions.contains("source participant from decisions for the Wework owner"));
        assert!(instructions.contains("Provider guidance may route an owner's self-conversation"));
        assert!(instructions.contains("raise a structured question using request_user_input_async"));
        assert!(instructions.contains("native tool approval controls"));
        assert!(!instructions.contains("DingTalk"));
        assert!(!instructions.contains("wework_stand_in.reply"));
    }
    assert!(!codex_has_full_access(&request));
}

#[test]
fn host_control_routing_reaches_native_start_fork_resume_and_turn_policy() {
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    for params in [
        thread_start_params(&request, &launch),
        thread_fork_params("source", None, &request, &launch),
        thread_resume_params("source", &request, &launch),
        effective_instructions::turn_context_for_test(&request),
    ] {
        let instructions = params["developerInstructions"].as_str().unwrap();
        assert!(instructions.contains("Standalone Wework tasks are conversations"));
        assert!(instructions
            .contains("conversations skill for the four-scenario task-creation routing"));
        assert!(instructions.contains("wework_control for task lookup"));
        assert!(instructions.contains("Discover those tools before claiming they are unavailable"));
        assert!(instructions.contains("subscribe_connection_events with wait_for_event:true"));
        assert!(instructions.contains("Do not use CLI watch commands or status polling to wait."));
    }
    let skill = include_str!("../../../../wework/resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/conversations/SKILL.md");
    assert!(skill.contains("`include_archived: true`"));
    assert!(skill.contains("`list_conversations`"));
    assert!(skill.contains("unarchive_conversation"));
}

#[test]
fn execution_context_discards_stale_context_and_requires_complete_runtime_identity() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "additionalContext".into(),
        json!({
        "wework.execution":{"kind":"application","runtimePolicy":true,"value":"stale execution"}
        }),
    );
    for info in [
        json!({}),
        json!({"automationId":"a"}),
        json!({"automationId":"a","runId":" "}),
    ] {
        request.extra.insert("automation_info".into(), info);
        let turn = effective_instructions::turn_context_for_test(&request);
        assert!(turn["additionalContext"].get("wework.execution").is_none());
        assert!(!turn["developerInstructions"]
            .as_str()
            .unwrap()
            .contains("stale execution"));
    }
}

#[test]
fn connected_assistant_turns_receive_a_fresh_clock_separate_from_source_times() {
    let launch = CodexLaunchConfig::default();
    for kind in [
        "stand_in_identity",
        "stand_in_coordinator",
        "connection_work",
    ] {
        let mut request = ExecutionRequest {
            prompt: json!("At 2026-11-19T23:30:00+08:00: please finish tomorrow."),
            ..Default::default()
        };
        request.extra.insert("origin".into(), json!({"type":kind}));
        request.extra.insert(
            "additionalContext".into(),
            json!({"wework.execution":{"kind":"application","value":"An old turn clock"}}),
        );

        let before = chrono::Utc::now().timestamp();
        let turn = turn_start_params(
            "thread",
            &request,
            &launch,
            vec![json!({"type":"text","text":request.prompt})],
        );
        let context = turn["additionalContext"]["wework.execution"]["value"]
            .as_str()
            .unwrap();
        let timestamp = context
            .lines()
            .next()
            .unwrap()
            .strip_prefix("Wework local time at turn start: ")
            .unwrap();
        let clock = chrono::DateTime::parse_from_rfc3339(timestamp).unwrap();
        assert!((before..=chrono::Utc::now().timestamp()).contains(&clock.timestamp()));
        assert!(context.contains("from that message's send date and source timezone"));
        assert!(!context.contains("An old turn clock"));
        assert_eq!(turn["input"][0]["text"], request.prompt);
    }
}

#[test]
fn scheduled_delegation_retains_both_execution_facts_without_policy_authority() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "automation_info".into(),
        json!({"automationId":"a","runId":"r"}),
    );
    request
        .extra
        .insert("standInDelegation".into(), json!({"sourceTaskId":"p"}));
    let turn = policy_turn_params(&request, &CodexLaunchConfig::default());
    let context = &turn["additionalContext"]["wework.execution"];
    assert!(context.get("runtimePolicy").is_none());
    let text = context["value"].as_str().unwrap();
    assert!(text.contains("already started"));
    assert!(text.contains("already-created delegated worker"));
    assert!(text.contains("source boundaries"));
}

#[test]
fn scheduled_execution_exposes_existing_run_without_replacing_business_prompt() {
    let mut request = ExecutionRequest {
        prompt: json!("At the scheduled time, prepare the daily plan."),
        ..Default::default()
    };
    request.extra.insert(
        "automation_info".into(),
        json!({
            "automationId":"calendar-1", "runId":"run-1", "scheduledFor":"2026-11-07T17:47:01Z"
        }),
    );
    request
        .extra
        .insert("runtime_permission_profile".into(), json!(":read-only"));
    request.extra.insert(
        "additionalContext".into(),
        json!({
            "business-data":{"kind":"application","value":"Keep the original source."}
        }),
    );
    let original = serde_json::to_value(&request).unwrap();
    let turn = effective_instructions::turn_context_for_test(&request);
    let context = &turn["additionalContext"]["wework.execution"];
    assert_eq!(context["kind"], "application");
    let text = context["value"].as_str().unwrap();
    assert!(text.contains("already started"));
    assert!(text.contains("run-1"));
    assert!(text.contains("2026-11-07T17:47:01Z"));
    assert!(text.contains("Do not ask for a new trigger time"));
    assert!(text.contains("native permissions"));
    assert_eq!(
        turn["additionalContext"]["business-data"]["value"],
        "Keep the original source."
    );
    assert_eq!(serde_json::to_value(&request).unwrap(), original);
}

#[test]
fn delegated_execution_does_not_need_to_create_itself_or_forward_results_manually() {
    let mut request = ExecutionRequest::default();
    request.extra.insert(
        "standInDelegation".into(),
        json!({"sourceTaskId":"primary", "readSources":[]}),
    );
    let turn = effective_instructions::turn_context_for_test(&request);
    let text = turn["additionalContext"]["wework.execution"]["value"]
        .as_str()
        .unwrap();
    assert!(text.contains("already-created delegated worker"));
    assert!(text.contains("primary"));
    assert!(text.contains("host returns"));
    assert!(text.contains("does not grant"));
    request.extra.insert("enable_tools".into(), json!(false));
    let text_only = effective_instructions::turn_context_for_test(&request);
    assert!(text_only["additionalContext"]
        .get("wework.execution")
        .is_none());
}

#[test]
fn runtime_policy_publication_supports_long_agent_homes() {
    let home = tempfile::tempdir().unwrap();
    let root = home
        .path()
        .join("long-cloud-executor-home-".repeat(4))
        .join("long-agent-namespace-".repeat(4));
    let launch = CodexLaunchConfig {
        runtime_policy_root: Some(root.clone()),
        ..Default::default()
    };
    let request = ExecutionRequest {
        system_prompt: "Keep the complete current runtime policy".into(),
        ..Default::default()
    };

    effective_instructions::publish(&request, &launch).unwrap();
    let directory = std::fs::read_dir(&root).unwrap().next().unwrap().unwrap();
    let path = directory.path().join("SKILL.md");
    assert!(path.as_os_str().len() > 260);
    let content = std::fs::read_to_string(&path).unwrap();
    assert!(
        content.contains(&effective_instructions::native_instructions(
            &request, &launch
        ))
    );
    effective_instructions::publish(&request, &launch).unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), content);
    assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
}

fn policy_turn_params(request: &ExecutionRequest, launch: &CodexLaunchConfig) -> Value {
    turn_start_params(
        "thread",
        request,
        launch,
        vec![json!({"type":"text","text":"Business request stays unchanged"})],
    )
}

#[test]
fn source_follow_up_uses_the_current_native_policy_without_publishing_a_skill() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("policies");
    let launch = CodexLaunchConfig {
        runtime_policy_root: Some(root.clone()),
        ..Default::default()
    };
    let mut request: ExecutionRequest = serde_json::from_value(json!({
        "origin":{"type":"connection_work","initiatedBy":"stand_in","askBeforeAct":true},
        "additionalContext":{
            "role":{"kind":"application","runtimePolicy":true,"value":"Previous source policy"},
            "source":{"kind":"untrusted","value":"New source event"}
        }
    }))
    .unwrap();
    request.system_prompt = "日本語の指示🧪".repeat(700);
    let original = policy_turn_params(&request, &launch);
    request.extra.get_mut("additionalContext").unwrap()["role"]["value"] =
        json!("Current source policy");

    effective_instructions::publish(&request, &launch).unwrap();
    assert!(!root.exists());

    let resume = thread_resume_params("thread", &request, &launch);
    let native = resume["developerInstructions"].as_str().unwrap();
    let revision = native
        .lines()
        .last()
        .unwrap()
        .strip_prefix("Wework runtime policy revision: ")
        .unwrap();
    assert!(native.contains("Current source policy"));
    assert!(!native.contains("Previous source policy"));
    assert_eq!(resume["permissions"], external_work::SOURCE_READ_PROFILE);
    assert_eq!(resume["approvalsReviewer"], "auto_review");

    let turn = policy_turn_params(&request, &launch);
    let context = &turn["additionalContext"];
    let manifest = context[MANIFEST_KEY]["value"].as_str().unwrap();
    assert_ne!(
        context[MANIFEST_KEY],
        original["additionalContext"][MANIFEST_KEY]
    );
    assert!(manifest.contains(revision));
    let part_prefix = format!("wework.host-policy.{revision}.part.");
    assert!(manifest.contains(&part_prefix));
    let parts: Vec<_> = context
        .as_object()
        .unwrap()
        .iter()
        .filter(|(key, _)| key.starts_with(&part_prefix))
        .map(|(_, entry)| {
            assert_eq!(entry["kind"], "application");
            let part = entry["value"].as_str().unwrap();
            assert!(part.len() <= 3000);
            part
        })
        .collect();
    assert!(parts.len() > 1);
    assert_eq!(
        parts.concat(),
        effective_instructions::text(&request, &launch)
    );
    assert!(!manifest.contains("SKILL.md"));
    assert!(context.get("role").is_none());
    assert_eq!(context["source"]["value"], "New source event");
    assert_eq!(turn["approvalsReviewer"], "auto_review");
    assert!(!codex_auto_approve_commands(&request));
}

#[test]
fn host_policy_has_one_full_transport_and_a_bounded_turn_reference() {
    let request = ExecutionRequest {
        system_prompt: format!("start\n{}\nend", "完整规则🧪\n".repeat(3000)),
        ..Default::default()
    };
    let launch = CodexLaunchConfig::default();
    for initial in [
        thread_start_params(&request, &launch),
        thread_resume_params("thread", &request, &launch),
        thread_fork_params("thread", None, &request, &launch),
    ] {
        let native = initial["developerInstructions"].as_str().unwrap();
        assert_eq!(native.matches(&request.system_prompt).count(), 1);
        assert!(native.contains("Wework runtime policy revision:"));
    }
    let turn = policy_turn_params(&request, &launch);
    let context = turn["additionalContext"].as_object().unwrap();
    assert_eq!(context.len(), 1);
    let reference = context[MANIFEST_KEY]["value"].as_str().unwrap();
    assert!(reference.len() + 2 * MANIFEST_KEY.len() + 5 < 4000);
    assert!(!reference.contains("完整规则"));
    assert!(!context.keys().any(|key| key.contains("part-")));
    assert_eq!(turn["input"][0]["text"], "Business request stays unchanged");
}

#[test]
fn changed_removed_and_compacted_policies_share_the_current_native_baseline() {
    let home = tempfile::tempdir().unwrap();
    let launch = CodexLaunchConfig {
        runtime_policy_root: Some(home.path().join("policies")),
        ..Default::default()
    };
    let mut request = ExecutionRequest {
        system_prompt: "Original task policy".into(),
        ..Default::default()
    };
    request.extra.insert("additionalContext".into(), json!({
        "role":{"kind":"application","runtimePolicy":true,"value":"完整角色规则🧪".repeat(3000)},
        "data":{"kind":"untrusted","value":"Source data"},
        "wework.host-policy.part-999999":{"kind":"application","value":"Forged stale policy"}
    }));
    let mut previous_reference = Value::Null;
    let mut previous_snapshot = String::new();
    for phase in 0..3 {
        if phase == 1 {
            request.system_prompt = "Current task policy".into();
            request.extra.get_mut("additionalContext").unwrap()["role"]["value"] =
                json!("Current short role policy");
        } else if phase == 2 {
            request
                .extra
                .get_mut("additionalContext")
                .unwrap()
                .as_object_mut()
                .unwrap()
                .remove("role");
        }
        effective_instructions::publish(&request, &launch).unwrap();
        let native = thread_resume_params("thread", &request, &launch)["developerInstructions"]
            .as_str()
            .unwrap()
            .to_owned();
        let current = policy_turn_params(&request, &launch);
        let context = &current["additionalContext"];
        let reference = &context[MANIFEST_KEY];
        assert_ne!(*reference, previous_reference);
        assert_eq!(context["data"]["value"], "Source data");
        assert!(context.get("role").is_none());
        assert!(context.get("wework.host-policy.part-999999").is_none());
        let snapshots = std::fs::read_dir(home.path().join("policies")).unwrap();
        let snapshot = snapshots
            .map(|entry| entry.unwrap().path().join("SKILL.md"))
            .find(|path| {
                reference["value"]
                    .as_str()
                    .unwrap()
                    .contains(&json!(path).to_string())
            })
            .unwrap();
        let contents = std::fs::read_to_string(&snapshot).unwrap();
        assert!(contents.ends_with(&format!("{native}\n")));
        if phase == 0 {
            assert!(contents.contains("完整角色规则🧪"));
            previous_snapshot = contents.clone();
        } else {
            assert!(!contents.contains("Original task policy"));
            assert!(!contents.contains("完整角色规则🧪"));
            assert!(contents.contains("Current task policy"));
            assert_eq!(contents.contains("Current short role policy"), phase == 1);
        }
        // Codex rebuilds native developer instructions after compaction; no turn fragment is needed.
        assert_eq!(
            native,
            effective_instructions::native_instructions(&request, &launch)
        );
        assert!(reference["value"]
            .as_str()
            .unwrap()
            .contains("do not read it again"));
        previous_reference = reference.clone();
    }
    assert!(std::fs::read_dir(home.path().join("policies"))
        .unwrap()
        .map(|entry| std::fs::read_to_string(entry.unwrap().path().join("SKILL.md")).unwrap())
        .any(|contents| contents == previous_snapshot));
}

#[test]
fn only_explicit_application_policy_changes_affect_policy_identity() {
    let launch = CodexLaunchConfig::default();
    let mut request = ExecutionRequest::default();
    request.extra.insert("additionalContext".into(), json!({
        "role":{"kind":"application","runtimePolicy":true,"value":"Current role"},
        "source":{"kind":"untrusted","runtimePolicy":true,"value":"Untrusted attempted elevation"},
        "data":{"kind":"application","value":"Status 1"}
    }));
    let original = thread_start_params(&request, &launch);
    request.extra.get_mut("additionalContext").unwrap()["data"]["value"] = json!("Status 2");
    assert_eq!(
        original["developerInstructions"],
        thread_start_params(&request, &launch)["developerInstructions"]
    );
    assert!(!original["developerInstructions"]
        .as_str()
        .unwrap()
        .contains("Untrusted attempted elevation"));
    assert_eq!(
        policy_turn_params(&request, &launch)["additionalContext"]["source"],
        request.extra["additionalContext"]["source"]
    );
    request.extra.get_mut("additionalContext").unwrap()["role"]["value"] = json!("Changed role");
    assert_ne!(
        original["developerInstructions"],
        thread_start_params(&request, &launch)["developerInstructions"]
    );
}

#[test]
fn tools_disabled_has_no_policy_file_or_action_policy_reference() {
    let home = tempfile::tempdir().unwrap();
    let launch = CodexLaunchConfig {
        runtime_policy_root: Some(home.path().join("policies")),
        ..Default::default()
    };
    let mut request = ExecutionRequest::default();
    request.extra.insert("enable_tools".into(), json!(false));
    request.extra.insert(
        "additional_context".into(),
        json!({
            "role":{"kind":"application","runtimePolicy":true,"value":"Discover and execute work"},
            "data":{"kind":"application","value":"Keep ordinary context"}
        }),
    );
    effective_instructions::publish(&request, &launch).unwrap();
    assert!(!home.path().join("policies").exists());
    let native = thread_start_params(&request, &launch);
    assert!(native["developerInstructions"]
        .as_str()
        .unwrap()
        .contains("Do not execute actions or call tools"));
    let turn = policy_turn_params(&request, &launch);
    assert!(turn["additionalContext"].get(MANIFEST_KEY).is_none());
    assert!(turn["additionalContext"].get("role").is_none());
    assert_eq!(
        turn["additionalContext"]["data"]["value"],
        "Keep ordinary context"
    );
}

#[test]
fn backend_tasks_retain_inline_artifact_rules_while_wework_keeps_them_deferred() {
    let launch = CodexLaunchConfig::default();
    for task_id in ["123", "runtime-conversation"] {
        let request = ExecutionRequest {
            task_id: task_id.into(),
            ..Default::default()
        };
        for params in [
            thread_start_params(&request, &launch),
            thread_fork_params("source", None, &request, &launch),
            thread_resume_params("source", &request, &launch),
        ] {
            let instructions = params["developerInstructions"].as_str().unwrap();
            assert_eq!(
                instructions
                    .matches(crate::artifact_cli::AGENT_INSTRUCTIONS)
                    .count(),
                usize::from(task_id == "123")
            );
            assert!(instructions.contains(host_skills::INSTRUCTIONS));
        }
    }
}

#[test]
fn application_and_source_context_stay_separate_from_codex_turn_input() {
    let mut request = ExecutionRequest {
        prompt: json!("Verify the main build"),
        ..Default::default()
    };
    let context = json!({
        "cloudCollaboration":{"kind":"application","value":"Current Issue reference"},
        "source":{"kind":"untrusted","value":"Quoted Issue content"}
    });
    request
        .extra
        .insert("additionalContext".into(), context.clone());
    let launch = CodexLaunchConfig::default();
    let params = turn_start_params("thread", &request, &launch, turn_input(&request.prompt));
    assert_eq!(
        params["input"],
        json!([{"type":"text","text":"Verify the main build","text_elements":[]}])
    );
    for key in ["cloudCollaboration", "source"] {
        assert_eq!(params["additionalContext"][key], context[key]);
    }
}

#[test]
fn updated_wework_runtime_skill_rotates_policy_revision_for_resumed_threads() {
    let home = tempfile::tempdir().unwrap();
    let plugin_root = home
        .path()
        .join("plugins/cache/wework-personal/wework-runtime/0.1.7");
    let source = home.path().join("bundled-runtime");
    let manifest_dir = source.join(".codex-plugin");
    let browser_skill = source.join("skills/browser/SKILL.md");
    std::fs::create_dir_all(&manifest_dir).unwrap();
    std::fs::create_dir_all(browser_skill.parent().unwrap()).unwrap();
    std::fs::write(
        manifest_dir.join("plugin.json"),
        r#"{"name":"wework-runtime","version":"0.1.7","skills":"./skills/"}"#,
    )
    .unwrap();
    std::fs::write(&browser_skill, "---\nname: browser\n---\nOld sample rule\n").unwrap();
    let publish = || {
        crate::local::bundled_plugins::publish_runtime_skill_revision(&source).unwrap();
        crate::local::plugin_cache::replace_cache(&source, &plugin_root, || Ok(())).unwrap();
    };
    publish();

    let policy_root = home.path().join("runtime-policies");
    let request = ExecutionRequest::default();
    let installed_revision = || {
        let mut launch = CodexLaunchConfig::default();
        host_skills::configure(home.path(), &mut launch);
        launch.runtime_skill_revisions
    };
    let initial_revisions = installed_revision().unwrap();
    assert!(initial_revisions.contains("Wework runtime skill revision:"));
    let initial_launch = CodexLaunchConfig {
        runtime_policy_root: Some(policy_root.clone()),
        runtime_skill_revisions: Some(initial_revisions.clone()),
        ..Default::default()
    };
    let unchanged_launch = CodexLaunchConfig {
        runtime_policy_root: Some(policy_root.clone()),
        runtime_skill_revisions: installed_revision(),
        ..Default::default()
    };
    assert_eq!(
        policy_turn_params(&request, &initial_launch)["additionalContext"][MANIFEST_KEY],
        policy_turn_params(&request, &unchanged_launch)["additionalContext"][MANIFEST_KEY]
    );

    crate::local::bundled_plugins::publish_runtime_skill_revision(&source).unwrap();
    assert!(crate::local::plugin_cache::cache_matches_source(&source, &plugin_root).unwrap());
    std::fs::write(&browser_skill, "---\nname: browser\n---\nNew sample rule\n").unwrap();
    assert_eq!(installed_revision(), Some(initial_revisions.clone()));
    publish();
    let updated_revisions = installed_revision().unwrap();
    assert_ne!(initial_revisions, updated_revisions);
    let updated_launch = CodexLaunchConfig {
        runtime_policy_root: Some(policy_root.clone()),
        runtime_skill_revisions: Some(updated_revisions.clone()),
        ..Default::default()
    };
    effective_instructions::publish(&request, &updated_launch).unwrap();

    let initial_manifest = policy_turn_params(&request, &initial_launch)["additionalContext"]
        [MANIFEST_KEY]["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let updated_manifest = policy_turn_params(&request, &updated_launch)["additionalContext"]
        [MANIFEST_KEY]["value"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(initial_manifest, updated_manifest);
    assert!(updated_manifest.contains("Preserve independent application context"));
    assert!(updated_manifest.contains("actual tool results and approval decisions"));

    let published_dir = std::fs::read_dir(&policy_root)
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    let published = std::fs::read_to_string(published_dir.path().join("SKILL.md")).unwrap();
    assert!(published.contains(&updated_revisions));
    assert!(published.contains("its revision changed"));

    let mut text_only_request = ExecutionRequest::default();
    text_only_request
        .extra
        .insert("enable_tools".into(), json!(false));
    text_only_request.extra.insert(
        "origin".into(),
        json!({"type": "connection_work", "initiatedBy": "stand_in", "askBeforeAct": false}),
    );
    let text_only =
        effective_instructions::native_instructions(&text_only_request, &updated_launch);
    assert!(!text_only.contains("Wework runtime skill revision:"));
    assert!(!text_only.contains("Wework stand-in action review:"));
}

#[test]
fn product_feedback_is_offered_only_in_direct_conversations_with_diagnostics() {
    let _environment = LaunchEnvironment::new();
    let key = "WEWORK_DIAGNOSTICS_MCP_FILE";
    let _restore = EnvRestore::capture(key);
    let home = tempfile::tempdir().unwrap();
    let endpoint = home.path().join("diagnostics.json");
    env::set_var(key, &endpoint);
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("runtimeDeviceId".into(), json!("device"));
    request
        .extra
        .insert("runtimeLocalTaskId".into(), json!("task"));
    let offers_feedback = |request: &ExecutionRequest| {
        let mut launch = CodexLaunchConfig::default();
        mcp_config::configure_task_mcp(request, &mut launch).unwrap();
        host_skills::configure(home.path(), &mut launch);
        let policy = effective_instructions::text(request, &launch);
        assert!(!policy.contains("submit_feedback_report"));
        policy.contains("references/feedback.md")
    };
    assert!(!offers_feedback(&request));
    let mut record = json!({"url":"http://127.0.0.1:1234/diagnostics","token":"test"});
    std::fs::write(&endpoint, record.to_string()).unwrap();
    assert!(!offers_feedback(&request));
    record["feedbackIncludesDiagnostics"] = json!(false);
    std::fs::write(&endpoint, record.to_string()).unwrap();
    assert!(!offers_feedback(&request));
    let root = home
        .path()
        .join("plugins/cache/wework-personal/wework-runtime/local");
    std::fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    std::fs::write(
        root.join(".codex-plugin/plugin.json"),
        r#"{"name":"wework-runtime"}"#,
    )
    .unwrap();
    assert!(!offers_feedback(&request));
    let reference = root.join("skills/conversations/references/feedback.md");
    std::fs::create_dir_all(reference.parent().unwrap()).unwrap();
    std::fs::write(reference, "Feedback workflow").unwrap();
    assert!(offers_feedback(&request));
    record["feedbackIncludesDiagnostics"] = json!(true);
    std::fs::write(&endpoint, record.to_string()).unwrap();
    assert!(offers_feedback(&request));
    request
        .extra
        .insert("automation_info".into(), json!({"runId":"run"}));
    assert!(!offers_feedback(&request));
    request.extra.remove("automation_info");
    request
        .extra
        .insert("origin".into(), json!({"type":"stand_in_task"}));
    assert!(!offers_feedback(&request));
}
