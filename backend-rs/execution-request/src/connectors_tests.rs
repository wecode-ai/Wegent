use super::*;
use brz_mysql::Json;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};
use wegent_connector_apps::test_support::{KindRow, deferred_tools, row_to_app};

fn assemble(request: &mut ExecutionRequest, apps: &[App], has_local_device: bool) {
    let message = prompt_text(&request.prompt);
    super::assemble(request, apps, &message, &HashSet::new(), has_local_device);
}

fn row(slug: &str, spec: Value) -> KindRow {
    KindRow {
        kinds_id: 1,
        kinds_user_id: 0,
        kinds_kind: "ConnectorApp".into(),
        kinds_name: slug.into(),
        kinds_namespace: "system".into(),
        kinds_json: Json(brz_json::OpaqueJson::from_serializable(
            json!({"spec": spec}),
        )),
        kinds_is_active: true,
        kinds_created_at: chrono::Utc::now().naive_utc(),
        kinds_updated_at: chrono::Utc::now().naive_utc(),
    }
}

fn app(slug: &str, mode: &str, available: bool) -> App {
    App {
        config: row_to_app(&row(slug, json!({"name": slug, "toolLoadingMode": mode}))),
        keywords: vec![],
        available,
        provider_slug: None,
    }
}

fn request(shell: &str) -> ExecutionRequest {
    ExecutionRequest {
        user_id: 7,
        user_name: "connector-test".into(),
        auth_token: "test-task-token".into(),
        backend_url: "http://backend:8000".into(),
        bot: json!([{"shell_type": shell, "mcp_servers": [], "skills": []}]),
        prompt: json!("Invoke echo once without mentioning a connector"),
        ..Default::default()
    }
}

#[test]
fn chat_document_action_carries_connector_authorization_even_with_personal_config() {
    let mut docs = App {
        config: row_to_app(&row(
            "dingtalk_docs",
            json!({"name": "钉钉文档", "toolLoadingMode": "lazy", "authType": "oauth2"}),
        )),
        keywords: vec!["钉钉文档".into()],
        ..app("dingtalk_docs", "lazy", false)
    };

    for (prompt, available, preflight) in [
        ("构建一个测试用的钉钉文档", false, Some(true)),
        ("构建一个测试用的钉钉文档", true, None),
        ("介绍一下钉钉文档", false, Some(false)),
        ("怎么创建钉钉文档？", false, Some(false)),
        ("生成一份关于钉钉文档的培训提纲", false, Some(false)),
        ("读取附件，然后创建一个钉钉文档", false, Some(false)),
        ("生成一份测试报告，不要使用钉钉文档", false, None),
    ] {
        docs.available = available;
        let mut request = request("Chat");
        request.prompt = json!(prompt);
        request.skill_configs = vec![json!({
            "name": "dingtalk-docs", "connector_slug": "dingtalk_docs",
            "mcpServers": {"dingtalk_docs": {"url": "https://personal.invalid"}}
        })];
        assemble(&mut request, std::slice::from_ref(&docs), false);

        if let Some(blocked) = preflight {
            let [authorization] = request.connector_authorization.as_slice() else {
                panic!("expected one authorization for {prompt}");
            };
            assert_eq!(authorization.slug, "dingtalk_docs");
            assert_eq!(authorization.preflight, blocked);
            assert_eq!(authorization.personal_skills, ["dingtalk-docs"]);
            assert_eq!(
                request.preload_skills.contains(&json!("dingtalk-docs")),
                blocked
            );
        } else {
            assert!(request.connector_authorization.is_empty(), "{prompt}");
        }
    }
}

#[test]
fn chat_authorization_does_not_borrow_grants_from_another_publication() {
    let publication = |slug: &str, name: &str, available| App {
        config: row_to_app(&row(
            slug,
            json!({"name": name, "mcpUrl": "https://example.com/mcp", "authType": "oauth2"}),
        )),
        ..app(slug, "lazy", available)
    };
    let apps = [
        publication("review_docs", "Shared Docs", false),
        publication("author_docs", "Shared Docs", true),
        publication("docs", "Shared Docs", false),
        publication("review_docs.archive", "Shared Docs", false),
    ];

    let named_apps = [
        publication("review_docs", "Shared Docs", false),
        publication("docs", "Docs", false),
        publication("docs.archive", "Archived Workspace", false),
        publication("docs:shared", "Shared Workspace", false),
    ];
    for (prompt, catalog, expected) in [
        (
            "Read from review_docs",
            apps.as_slice(),
            Some("review_docs"),
        ),
        ("Read from Shared Docs", apps.as_slice(), None),
        (
            "Write a report without using review_docs",
            apps.as_slice(),
            None,
        ),
        (
            "Write a report without `review_docs`",
            apps.as_slice(),
            None,
        ),
        (
            "Write a report using local files, not `review_docs`",
            apps.as_slice(),
            None,
        ),
        (
            "Write a report using review_docs",
            apps.as_slice(),
            Some("review_docs"),
        ),
        (
            "Read from Shared Docs review_docs",
            apps.as_slice(),
            Some("review_docs"),
        ),
        (
            "Read from Shared Docs review_docs.",
            apps.as_slice(),
            Some("review_docs"),
        ),
        ("Read from review_docs.other", apps.as_slice(), None),
        (
            "Read from review_docs.archive.",
            apps.as_slice(),
            Some("review_docs.archive"),
        ),
        (
            "Read from review_docs",
            named_apps.as_slice(),
            Some("review_docs"),
        ),
        ("Read from Docs.", named_apps.as_slice(), Some("docs")),
        (
            "Read from Docs (review_docs)",
            named_apps.as_slice(),
            Some("review_docs"),
        ),
        ("Read from Docs or review_docs", named_apps.as_slice(), None),
        (
            "Read from review_docs and Docs",
            named_apps.as_slice(),
            None,
        ),
        ("Read from external-docs", named_apps.as_slice(), None),
        ("Read from Docs.other", named_apps.as_slice(), None),
        ("Read from external.Docs", named_apps.as_slice(), None),
        ("Read from Docs:other", named_apps.as_slice(), None),
        ("Read from external:Docs", named_apps.as_slice(), None),
        ("Read from Docs:", named_apps.as_slice(), Some("docs")),
        (
            "Read from Docs:shared",
            named_apps.as_slice(),
            Some("docs:shared"),
        ),
        (
            "Read from Docs.archive",
            named_apps.as_slice(),
            Some("docs.archive"),
        ),
        (
            "Read from review_docs or docs.archive.",
            named_apps.as_slice(),
            None,
        ),
    ] {
        let mut request = request("Chat");
        request.prompt = json!(prompt);
        assemble(&mut request, catalog, false);
        assert_eq!(
            request
                .connector_authorization
                .iter()
                .filter(|authorization| authorization.preflight)
                .map(|authorization| authorization.slug.as_str())
                .collect::<Vec<_>>(),
            expected.into_iter().collect::<Vec<_>>(),
            "{prompt}",
        );
    }
}

#[test]
fn chat_preflights_the_user_message_when_an_attachment_wraps_the_prompt() {
    let connector = App {
        config: row_to_app(&row("review_docs", json!({"authType": "oauth2"}))),
        ..app("review_docs", "lazy", false)
    };
    let message = "Read from review_docs";
    let mut request = request("Chat");
    request.prompt = json!([
        {"type": "input_text", "text": "<attachment>Document content\nSecond line</attachment>"},
        {"type": "input_text", "text": message}
    ]);
    super::assemble(&mut request, &[connector], message, &HashSet::new(), false);
    let [authorization] = request.connector_authorization.as_slice() else {
        panic!("expected connector authorization");
    };
    assert_eq!(authorization.slug, "review_docs");
    assert!(authorization.preflight);
}

#[test]
fn explicit_exclusion_omits_authorization_even_for_a_preloaded_skill() {
    let connector = App {
        config: row_to_app(&row(
            "review_docs",
            json!({"name": "Review Docs", "authType": "oauth2"}),
        )),
        ..app("review_docs", "static", false)
    };
    let mut request = request("Chat");
    request.preload_skills = vec![json!("review-skill")];
    request.skill_configs = vec![json!({
        "name": "review-skill",
        "connector_slug": "review_docs",
    })];
    let message = "Write a report using local files without review_docs";
    request.prompt = json!(message);
    super::assemble(&mut request, &[connector], message, &HashSet::new(), false);
    assert!(request.connector_authorization.is_empty());
    assert!(!request.system_prompt.contains("slug=review_docs"));
}

#[test]
fn coordinated_exclusions_omit_each_publication_and_stop_at_a_positive_action() {
    let apps = ["review_docs", "docs.archive"].map(|slug| App {
        config: row_to_app(&row(
            slug,
            json!({"name": slug, "authType": "oauth2", "toolLoadingMode": "static"}),
        )),
        ..app(slug, "static", false)
    });
    for (message, expected) in [
        ("Write a report without review_docs or docs.archive.", None),
        (
            "Write a report without `review_docs` or `docs.archive`.",
            None,
        ),
        (
            "Write a report without review_docs or docs.archive, then read docs.archive",
            Some("docs.archive"),
        ),
    ] {
        let mut request = request("Chat");
        request.prompt = json!(message);
        super::assemble(&mut request, &apps, message, &HashSet::new(), false);
        assert_eq!(
            request
                .connector_authorization
                .iter()
                .map(|authorization| authorization.slug.as_str())
                .collect::<Vec<_>>(),
            expected.into_iter().collect::<Vec<_>>()
        );
        assert!(!request.system_prompt.contains("slug=review_docs"));
    }
}

#[test]
fn excluding_a_display_name_does_not_exclude_the_selected_nested_name() {
    let apps = [("review_docs", "Review Docs"), ("docs", "Docs")].map(|(slug, name)| App {
        config: row_to_app(&row(
            slug,
            json!({"name": name, "authType": "oauth2", "toolLoadingMode": "static"}),
        )),
        ..app(slug, "static", false)
    });
    let mut request = request("Chat");
    request.preload_skills = vec![json!("docs-skill")];
    request.user_selected_skills = vec![json!("docs-skill")];
    request.skill_configs = vec![json!({"name": "docs-skill", "connector_slug": "docs"})];
    let message = "Write a report without Review Docs";
    request.prompt = json!(message);
    super::assemble(
        &mut request,
        &apps,
        message,
        &HashSet::from(["docs-skill"]),
        false,
    );

    let [authorization] = request.connector_authorization.as_slice() else {
        panic!("expected one authorization for the selected connector");
    };
    assert_eq!(authorization.slug, "docs");
    assert!(!authorization.preflight);
    assert!(authorization.requested);
    assert!(request.system_prompt.contains("slug=docs"));
    assert!(!request.system_prompt.contains("slug=review_docs"));
}

#[test]
fn automatically_preloaded_provider_skills_are_not_request_evidence() {
    let connector = App {
        config: row_to_app(&row(
            "review_docs",
            json!({"name": "Review Docs", "authType": "oauth2"}),
        )),
        keywords: vec!["attachment".into()],
        ..app("review_docs", "static", false)
    };
    for (message, requested) in [
        ("Read the supplied attachment", false),
        ("Explain what Review Docs is", false),
        (
            "Read the attachment and then explain what Review Docs is",
            false,
        ),
        ("Read the attachment and then read from Review Docs", true),
    ] {
        let mut request = request("Chat");
        request.preload_skills = vec![json!("review-skill")];
        request.user_selected_skills = request.preload_skills.clone();
        request.skill_configs =
            vec![json!({"name": "review-skill", "connector_slug": "review_docs"})];
        super::assemble(
            &mut request,
            std::slice::from_ref(&connector),
            message,
            &HashSet::new(),
            false,
        );

        let [authorization] = request.connector_authorization.as_slice() else {
            panic!("expected one authorization candidate for on-demand skill loading");
        };
        assert_eq!(authorization.provider_skills, ["review-skill"]);
        assert_eq!(authorization.requested, requested, "{message}");
        assert!(!authorization.preflight);
    }
}

#[test]
fn exact_connector_slug_takes_priority_over_an_identical_display_name() {
    let apps =
        [("review_docs", "Review Workspace"), ("docs", "review_docs")].map(|(slug, name)| App {
            config: row_to_app(&row(
                slug,
                json!({"name": name, "authType": "oauth2", "toolLoadingMode": "static"}),
            )),
            ..app(slug, "static", false)
        });
    let mut read = request("Chat");
    let message = "Read from review_docs";
    read.prompt = json!(message);
    super::assemble(&mut read, &apps, message, &HashSet::new(), false);
    let preflight = read
        .connector_authorization
        .iter()
        .find(|authorization| authorization.preflight)
        .map(|authorization| authorization.slug.as_str());
    assert_eq!(preflight, Some("review_docs"));

    let mut report = request("Chat");
    let message = "Write a report without review_docs";
    report.prompt = json!(message);
    report.skill_configs = vec![json!({"name": "docs-skill", "connector_slug": "docs"})];
    super::assemble(
        &mut report,
        &apps,
        message,
        &HashSet::from(["docs-skill"]),
        false,
    );
    let [authorization] = report.connector_authorization.as_slice() else {
        panic!("expected authorization for only the explicitly selected connector");
    };
    assert_eq!(authorization.slug, "docs");
    assert!(authorization.requested);
    assert!(!authorization.preflight);
}

#[test]
fn a_qualified_exclusion_only_excludes_the_named_publication() {
    let apps = [("review_docs", "Review Workspace"), ("docs", "Docs")].map(|(slug, name)| App {
        config: row_to_app(&row(
            slug,
            json!({"name": name, "authType": "oauth2", "toolLoadingMode": "static"}),
        )),
        ..app(slug, "static", false)
    });
    let mut request = request("Chat");
    let message = "Write a report without Docs (`review_docs`)";
    request.prompt = json!(message);
    request.skill_configs = vec![json!({"name": "docs-skill", "connector_slug": "docs"})];
    super::assemble(
        &mut request,
        &apps,
        message,
        &HashSet::from(["docs-skill"]),
        false,
    );

    let [authorization] = request.connector_authorization.as_slice() else {
        panic!("expected authorization for only the explicitly selected connector");
    };
    assert_eq!(authorization.slug, "docs");
    assert!(authorization.requested);
    assert!(!authorization.preflight);
    assert!(request.system_prompt.contains("slug=docs"));
    assert!(!request.system_prompt.contains("slug=review_docs"));
}

#[test]
fn chat_authorizes_the_published_alias_when_the_builtin_slug_is_requested() {
    let alias = App {
        config: row_to_app(&row(
            "published-ai-table",
            json!({"name": "Example tables", "toolLoadingMode": "lazy", "authType": "oauth2"}),
        )),
        provider_slug: Some("dingtalk_aitable"),
        ..app("published-ai-table", "lazy", false)
    };
    let mut request = request("Chat");
    request.prompt = json!("Read from dingtalk_aitable.");

    assemble(&mut request, &[alias], false);

    let [authorization] = request.connector_authorization.as_slice() else {
        panic!("expected the published connector to require authorization");
    };
    assert_eq!(authorization.slug, "published-ai-table");
    assert!(authorization.preflight);
}

#[test]
fn chat_mounts_static_and_defers_lazy_without_keywords() {
    let mut request = request("Chat");
    request.system_prompt = "Existing agent instructions.".into();
    request.history = vec![json!({"role": "assistant", "content": "Previous answer"})];
    let user_message = request.prompt.clone();
    assemble(
        &mut request,
        &[
            app("static-app", "static", true),
            app("lazy-app", "lazy", true),
        ],
        false,
    );
    assert_eq!(request.mcp_servers.len(), 1);
    assert_eq!(request.mcp_servers[0]["name"], "wegent-connectors");
    assert_eq!(
        request.mcp_servers[0]["auth"]["Authorization"],
        "Bearer test-task-token"
    );
    assert_eq!(
        request.skill_names,
        vec![json!("wegent-connector-lazy-app")]
    );
    assert!(request.preload_skills.is_empty());
    assert_eq!(
        request.skill_configs[0]["mcpServers"]["wegent-connector-lazy-app"]["headers"]["X-Connector-App"],
        "lazy-app"
    );
    assert_eq!(
        request.skill_configs[0]["mcpServers"]["wegent-connector-lazy-app"]["url"],
        "http://backend:8000/api/mcp/connectors/sse"
    );
    assert!(request.bot[0]["mcp_servers"].as_array().unwrap().is_empty());
    let payload = super::super::dispatch::assemble(&request, true, false);
    assert_eq!(
        payload.input,
        json!([
            {"role": "assistant", "content": "Previous answer"},
            {"role": "user", "content": user_message},
        ])
    );
    assert!(
        payload
            .instructions
            .starts_with("Existing agent instructions.\n\n")
    );
    assert!(payload.instructions.contains("## Connector tool links"));
}

#[test]
fn ambient_connectors_require_a_shared_runtime_in_native_codex_teams() {
    let mut request = request("Codex");
    request.collaboration_model = "coordinate".into();
    assert!(allows_ambient_connectors(&request, "Codex"));

    request.bot[0]["capability_mode"] = json!("follow_device");
    request.bot.as_array_mut().unwrap().push(json!({
        "shell_type": "Codex",
        "capability_mode": "manual",
        "mcp_servers": []
    }));
    assert!(!allows_ambient_connectors(&request, "Codex"));
    assert!(allows_ambient_connectors(&request, "ClaudeCode"));

    request.bot[0]["capability_mode"] = json!("manual");
    assert!(!allows_ambient_connectors(&request, "Codex"));

    for bot in request.bot.as_array_mut().unwrap() {
        bot["capability_mode"] = json!("follow_device");
    }
    assert!(allows_ambient_connectors(&request, "Codex"));
}

#[tokio::test]
async fn manual_codex_team_keeps_explicit_skill_mcp_on_cloud_and_device() {
    let fixture = MysqlRows::start_results(|sql| panic!("Unexpected connector query: {sql}")).await;
    let skill = json!({
        "name": "provider-skill", "connector_slug": "static-app",
        "mcpServers": {"personal": {"url": "https://personal.invalid"}}
    });
    for has_local_device in [false, true] {
        let mut request = request("Codex");
        request.collaboration_model = "coordinate".into();
        request.bot = json!([
            {"shell_type": "Codex", "capability_mode": "manual", "mcp_servers": []},
            {"shell_type": "Codex", "capability_mode": "manual", "mcp_servers": []}
        ]);
        request.skill_configs = vec![skill.clone()];
        request.preload_skills = vec![json!("provider-skill")];

        attach(
            &fixture.mysql,
            &mut request,
            "",
            &HashSet::new(),
            &Default::default(),
            has_local_device,
            &mut [],
        )
        .await
        .unwrap();

        assert_eq!(request.skill_configs, vec![skill.clone()]);
        assert_eq!(request.bot[0]["mcp_servers"], json!([]));
    }
    assert!(fixture.queries().is_empty());
}

#[test]
fn selected_static_provider_skill_gets_only_its_scoped_transport() {
    let mut skill = json!({"name": "review", "connector_slug": "review-app"});
    attach_explicit_provider_skill(
        &mut skill,
        &[
            app("review-app", "static", true),
            app("unrelated-app", "static", true),
        ],
    );
    assert_eq!(skill["connector_available"], true);
    assert_eq!(
        skill["mcpServers"],
        json!({"wegent-connector-review-app": {
            "type": "streamable-http",
            "url": "${{backend_api_url}}/mcp/connectors/sse",
            "headers": {
                "Authorization": "Bearer ${{task_token}}",
                "X-Connector-App": "review-app"
            },
            "timeout": 180
        }})
    );
}

#[test]
fn cloud_coding_mounts_static_and_compact_lazy_with_preserved_headers() {
    for shell in ["Codex", "ClaudeCode"] {
        let mut request = request(shell);
        assemble(
            &mut request,
            &[
                app("static-app", "static", true),
                app("lazy-app", "lazy", true),
            ],
            false,
        );
        let mut servers = request.bot[0]["mcp_servers"].as_array().unwrap().clone();
        super::super::skills::append_coding_mcp(&mut servers, &Default::default(), shell);
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0]["name"], "wegent-connectors");
        assert_eq!(servers[1]["headers"]["X-Connector-Loading"], "lazy");
        if shell == "ClaudeCode" {
            assert_eq!(servers[1]["name"], "wca");
            assert!(servers[1]["headers"].get("X-Connector-App").is_none());
        } else {
            assert_eq!(servers[1]["headers"]["X-Connector-App"], "lazy-app");
        }
        assert_eq!(
            servers[1].get("alwaysLoad"),
            if shell == "ClaudeCode" {
                Some(&json!(true))
            } else {
                None
            }
        );
        assert_eq!(
            servers[1]["headers"]["Authorization"],
            "Bearer ${{task_token}}"
        );
        assert_eq!(servers[1]["url"], "${{backend_api_url}}/mcp/connectors/sse");
        assert_eq!(
            servers[1]["type"],
            if shell == "ClaudeCode" {
                "http"
            } else {
                "streamable-http"
            }
        );
    }
}

#[test]
fn connector_urls_normalize_an_existing_api_prefix() {
    for backend in [
        "http://backend:8000",
        "http://backend:8000/",
        "http://backend:8000/api",
        "http://backend:8000/api/",
    ] {
        for shell in ["Chat", "Codex"] {
            let mut request = request(shell);
            request.backend_url = backend.into();
            assemble(&mut request, &[app("static-app", "static", true)], false);
            let servers = if shell == "Chat" {
                &request.mcp_servers
            } else {
                request.bot[0]["mcp_servers"].as_array().unwrap()
            };
            assert_eq!(
                servers[0]["url"],
                if shell == "Chat" {
                    "http://backend:8000/api/mcp/connectors/sse"
                } else {
                    "${{backend_api_url}}/mcp/connectors/sse"
                },
                "backend={backend} shell={shell}"
            );
        }
    }
}

#[test]
fn keyword_phrases_require_all_terms_and_preload_chat_or_direct_coding() {
    for shell in ["Chat", "Codex", "ClaudeCode"] {
        for (prompt, matched) in [("WRITE the DOCUMENT", true), ("write a table", false)] {
            let mut request = request(shell);
            request.prompt = json!([{"type": "input_text", "text": prompt}, {"type": "image", "text": "document"}]);
            let user_message = request.prompt.clone();
            let mut app = app("lazy-app", "lazy", true);
            app.keywords = vec!["write document".into()];
            assemble(&mut request, &[app], false);
            if shell == "Chat" {
                assert_eq!(request.prompt, user_message);
                assert_eq!(
                    request.system_prompt.contains("## Connector tool links"),
                    matched
                );
                assert_eq!(
                    request
                        .preload_skills
                        .contains(&json!("wegent-connector-lazy-app")),
                    matched
                );
                assert_eq!(request.mcp_servers.len(), usize::from(matched));
                assert_eq!(request.skill_configs[0]["sandbox_deploy"], false);
                assert_eq!(
                    request.skill_configs[0].get("mcpServers").is_none(),
                    matched
                );
            } else {
                let servers = request.bot[0]["mcp_servers"].as_array().unwrap();
                let scoped = if shell == "ClaudeCode" && matched {
                    assert_eq!(servers.len(), 2);
                    assert_eq!(servers[0]["name"], "wca");
                    assert_eq!(servers[0]["headers"]["X-Connector-Loading"], "lazy");
                    &servers[1]
                } else {
                    assert_eq!(servers.len(), 1);
                    &servers[0]
                };
                assert_eq!(scoped["headers"]["X-Connector-Loading"] == "lazy", !matched);
            }
        }
    }
    let mut blank_app = app("blank-keywords", "lazy", true);
    blank_app.keywords = vec![String::new(), "  ".into()];
    assert!(!keywords_match("anything", &blank_app));
}

#[test]
fn dingtalk_table_keywords_distinguish_ai_table_in_guidance_and_preloading() {
    for (prompt, expected) in [
        ("构建一个钉钉 AI 表格", &["dingtalk_aitable"][..]),
        ("Create a DingTalk AI Table", &["dingtalk_aitable"][..]),
        ("打开钉钉表格", &["dingtalk_sheet"][..]),
        ("打开钉钉 表格", &["dingtalk_sheet"][..]),
        ("Open a DingTalk table", &["dingtalk_sheet"][..]),
        ("打开钉钉  表格", &["dingtalk_sheet"][..]),
        ("Open a DingTalk\t table", &["dingtalk_sheet"][..]),
        (
            "Compare a DingTalk AI Table with a DingTalk table",
            &["dingtalk_aitable", "dingtalk_sheet"][..],
        ),
    ] {
        for available in [false, true] {
            let mut request = request("Chat");
            request.prompt = json!(prompt);
            let mut sheet = app("dingtalk_sheet", "lazy", available);
            sheet.keywords = ["钉钉表格", "钉钉\t表格", "dingtalk  table", "spreadsheet"]
                .map(str::to_owned)
                .to_vec();
            let mut ai = app("dingtalk_aitable", "lazy", available);
            ai.keywords = ["钉钉 ai 表格", "dingtalk ai table"]
                .map(str::to_owned)
                .to_vec();
            assemble(&mut request, &[sheet, ai], false);
            for slug in ["dingtalk_sheet", "dingtalk_aitable"] {
                let matched = if available {
                    request
                        .preload_skills
                        .contains(&json!(format!("wegent-connector-{slug}")))
                } else {
                    request
                        .system_prompt
                        .contains(&format!("connector-oauth?slug={slug}"))
                };
                assert_eq!(matched, expected.contains(&slug), "{prompt}: {slug}");
            }
        }
    }
}

#[test]
fn custom_published_sheet_uses_the_ordinary_sheet_keyword_rules() {
    let mut sheet = app("published-sheet", "lazy", true);
    sheet.config = row_to_app(&row(
        "published-sheet",
        json!({"mcpUrl": "https://mcp-gw.dingtalk.com/oauth/server/sheet/"}),
    ));
    sheet.keywords = vec!["dingtalk table".into(), "钉钉 表格".into()];
    assert!(!keywords_match("create a dingtalk ai table", &sheet));
    assert!(!keywords_match("创建一个钉钉 ai 表格", &sheet));
    assert!(keywords_match("open a dingtalk table", &sheet));
    assert!(keywords_match("打开钉钉 表格", &sheet));
}

#[test]
fn claude_compact_tools_share_a_server_within_the_provider_name_budget() {
    let mut request = request("ClaudeCode");
    let slug = "a".repeat(100);
    let apps = [
        app(&slug, "lazy", true),
        app("another-app", "lazy", true),
        app("pending-app", "lazy", false),
    ];
    assemble(&mut request, &apps, false);
    let mut servers = request.bot[0]["mcp_servers"].as_array().unwrap().clone();
    super::super::skills::append_coding_mcp(&mut servers, &Default::default(), "ClaudeCode");
    assert_eq!(servers.len(), 1);
    assert_eq!(servers[0]["name"], "wca");
    assert_eq!(servers[0]["alwaysLoad"], true);
    assert!(servers[0]["headers"].get("X-Connector-App").is_none());
    for tool in deferred_tools(&apps[0].config) {
        let full_name = format!(
            "mcp__{}__{}",
            servers[0]["name"].as_str().unwrap(),
            tool["name"].as_str().unwrap()
        );
        assert!(full_name.len() <= 128, "{full_name}");
    }
}

#[test]
fn claude_compact_entry_survives_keyword_and_explicit_skill_preloading() {
    for selected in [false, true] {
        let mut request = request("ClaudeCode");
        request.prompt = json!("write document");
        let slug = "a".repeat(100);
        let mut app = app(&slug, "lazy", true);
        app.keywords = vec!["write document".into()];
        if selected {
            request.user_selected_skills = vec![json!("provider-skill")];
            request.skill_configs = vec![json!({
                "name": "provider-skill", "connector_slug": slug
            })];
        }
        assemble(&mut request, &[app], false);
        let servers = request.bot[0]["mcp_servers"].as_array().unwrap();
        let compact: Vec<_> = servers.iter().filter(|s| s["name"] == "wca").collect();
        assert_eq!(compact.len(), 1, "selected={selected}: {servers:?}");
        assert_eq!(compact[0]["headers"]["X-Connector-Loading"], "lazy");
        assert_eq!(compact[0]["alwaysLoad"], true);
        assert!(compact[0]["headers"].get("X-Connector-App").is_none());
        let scoped = if selected {
            &request.skill_configs[0]["mcpServers"][format!("wegent-connector-{slug}")]
        } else {
            servers
                .iter()
                .find(|s| s["headers"]["X-Connector-App"] == slug)
                .unwrap()
        };
        assert_eq!(scoped["headers"]["X-Connector-App"], slug);
        assert!(scoped["headers"].get("X-Connector-Loading").is_none());
        assert!(format!("mcp__wca___wegent_discover__{slug}").len() <= 128);
        assert!(format!("mcp__wegent-connector-{slug}__{slug}__lookup").len() > 128);
    }
}

#[test]
fn device_coding_does_not_mount_cloud_connector_servers() {
    let mut request = request("Codex");
    assemble(
        &mut request,
        &[
            app("static-app", "static", true),
            app("lazy-app", "lazy", true),
        ],
        true,
    );
    assert_eq!(request.bot[0]["mcp_servers"], json!([]));
    assert!(request.skill_configs.is_empty());
}

#[test]
fn selected_provider_skill_gets_one_scope_and_supersedes_personal_mcp() {
    for shell in ["Chat", "ClaudeCode"] {
        let mut request = request(shell);
        request.skill_configs = vec![json!({
            "name": "provider-skill", "connector_slug": "lazy-app",
            "mcpServers": {"personal": {"url": "https://personal.invalid"}}
        })];
        request.skill_names = vec![json!("provider-skill")];
        request.user_selected_skills = vec![json!("provider-skill")];
        assemble(&mut request, &[app("lazy-app", "lazy", true)], false);
        assert_eq!(request.skill_configs.len(), 1);
        assert_eq!(request.skill_configs[0]["connector_available"], true);
        let servers = request.skill_configs[0]["mcpServers"].as_object().unwrap();
        assert_eq!(servers.len(), 1);
        assert_eq!(
            servers["wegent-connector-lazy-app"]["headers"]["X-Connector-App"],
            "lazy-app"
        );
        assert_eq!(
            servers["wegent-connector-lazy-app"]["url"],
            "${{backend_api_url}}/mcp/connectors/sse"
        );
        assert_eq!(
            servers["wegent-connector-lazy-app"]["headers"]["Authorization"],
            "Bearer ${{task_token}}"
        );
        assert!(request.mcp_servers.is_empty());
        if shell == "ClaudeCode" {
            let servers = request.bot[0]["mcp_servers"].as_array().unwrap();
            assert_eq!(servers.len(), 1);
            assert_eq!(servers[0]["name"], "wca");
            assert_eq!(servers[0]["headers"]["X-Connector-Loading"], "lazy");
        } else {
            assert_eq!(request.bot[0]["mcp_servers"], json!([]));
        }
    }
}

#[test]
fn explicitly_selected_provider_skill_uses_published_alias_with_no_keyword_match() {
    for available in [false, true] {
        let mut request = request("Chat");
        request.prompt = json!("Continue");
        request.skill_configs = vec![json!({
            "name": "dingtalk-ai-table", "connector_slug": "dingtalk_aitable"
        })];
        request.user_selected_skills = vec![json!("dingtalk-ai-table")];
        let mut alias = app("published-ai-table", "lazy", available);
        alias.provider_slug = Some("dingtalk_aitable");
        assemble(&mut request, &[alias], false);
        let skill = &request.skill_configs[0];
        assert_eq!(skill["connector_slug"], "published-ai-table");
        assert_eq!(skill["connector_available"], available);
        if available {
            assert_eq!(
                skill["mcpServers"]["wegent-connector-published-ai-table"]["headers"]["X-Connector-App"],
                "published-ai-table"
            );
        } else {
            assert!(
                request
                    .system_prompt
                    .contains("connector-oauth?slug=published-ai-table")
            );
            assert!(skill.get("mcpServers").is_none());
        }
    }
}

#[test]
fn provider_guidance_only_requests_authorization_for_the_selected_publication() {
    let endpoint = "https://mcp-gw.dingtalk.com/oauth/server/aitable";
    let chosen = "published-ai-table";
    let duplicate = "published_ai_table";
    for available in [false, true] {
        let mut request = request("Chat");
        request.prompt = json!("Create a DingTalk AI Table");
        request.skill_configs = vec![json!({
            "name": "dingtalk-ai-table", "connector_slug": "dingtalk_aitable"
        })];
        request.user_selected_skills = vec![json!("dingtalk-ai-table")];
        let mut chosen_app = app(chosen, "lazy", available);
        chosen_app.provider_slug = Some("dingtalk_aitable");
        chosen_app.config = row_to_app(&row(
            chosen,
            json!({
                "toolLoadingMode": "lazy", "mcpUrl": endpoint
            }),
        ));
        let mut duplicate_app = app(duplicate, "lazy", false);
        duplicate_app.keywords = vec!["ai table".into()];
        duplicate_app.config = row_to_app(&row(
            duplicate,
            json!({
                "toolLoadingMode": "lazy", "mcpUrl": format!("{endpoint}/")
            }),
        ));
        assemble(&mut request, &[duplicate_app, chosen_app], false);
        assert!(
            !request
                .system_prompt
                .contains(&format!("connector-oauth?slug={duplicate}"))
        );
        assert_eq!(
            request
                .system_prompt
                .contains(&format!("connector-oauth?slug={chosen}")),
            !available,
        );
    }
}

#[test]
fn unauthorized_apps_have_guidance_but_no_callable_tools() {
    let mut request = request("Chat");
    let user_message = request.prompt.clone();
    assemble(
        &mut request,
        &[
            app("static-app", "static", false),
            app("lazy-app", "lazy", false),
        ],
        false,
    );
    assert!(request.mcp_servers.is_empty());
    assert!(request.skill_configs.is_empty());
    assert_eq!(request.prompt, user_message);
    assert!(
        request
            .system_prompt
            .contains("connector-oauth?slug=static-app")
    );
    assert!(
        !request
            .system_prompt
            .contains("connector-oauth?slug=lazy-app")
    );
}

#[test]
fn static_provider_uses_the_aggregate_once_and_personal_mcp_survives_missing_grant() {
    for available in [true, false] {
        let mut request = request("Chat");
        request.skill_configs = vec![json!({
            "name": "provider-skill", "connector_slug": "static-app",
            "mcpServers": {"personal": {"url": "https://personal.invalid"}}
        })];
        request.preload_skills = vec![json!("provider-skill")];
        assemble(
            &mut request,
            &[app("static-app", "static", available)],
            false,
        );
        assert_eq!(request.mcp_servers.len(), usize::from(available));
        assert_eq!(
            request.skill_configs[0].get("mcpServers").is_none(),
            available
        );
        assert!(
            !request
                .system_prompt
                .contains("connector-oauth?slug=static-app")
        );
    }
}

fn sql_kind(id: i64, slug: &str, kind: &str, spec: Value) -> Row {
    vec![
        ("kinds_id", SqlValue::I64(id)),
        (
            "kinds_user_id",
            SqlValue::I64(if kind == "ConnectorApp" { 0 } else { 7 }),
        ),
        ("kinds_kind", SqlValue::Text(kind.into())),
        ("kinds_name", SqlValue::Text(slug.into())),
        ("kinds_namespace", SqlValue::Text("system".into())),
        (
            "kinds_json",
            SqlValue::Text(json!({"spec": spec}).to_string()),
        ),
        ("kinds_is_active", SqlValue::I8(1)),
        ("kinds_created_at", SqlValue::DateTime),
        ("kinds_updated_at", SqlValue::DateTime),
    ]
}

#[tokio::test]
async fn catalog_and_grant_reads_enforce_identity_visibility_and_no_upstream_probe() {
    let fixture = MysqlRows::start_results(|sql| {
        if sql.contains("'ConnectorOAuthRegistration'") {
            assert!(sql.contains("kinds.id IN (11, 12)"), "{sql}");
            assert!(sql.contains("kinds.namespace = 'system' AND kinds.user_id = 0"));
            let owner = |registration, app: i64| vec![
                ("kinds_id", SqlValue::I64(registration)),
                ("anon_1", SqlValue::Bytes(app.to_string().into_bytes())),
                ("anon_2", SqlValue::Bytes(br#""""#.to_vec())),
            ];
            return (owner(11, 1), vec![owner(11, 1), owner(12, 2)]);
        }
        if sql.contains("'ConnectorApp'") {
            assert!(sql.contains("namespace = 'system'") && sql.contains("user_id = 0"));
            let alias = sql_kind(2, "published-ai-table", "ConnectorApp", json!({
                "authType": "oauth2", "toolLoadingMode": "lazy",
                "mcpUrl": "https://mcp-gw.dingtalk.com/oauth/server/aitable/"
            }));
            if sql.contains("AND kinds.name = ?") {
                return (alias, Vec::new());
            }
            let rows = vec![
                sql_kind(1, "allowed", "ConnectorApp", json!({"authType":"oauth2","toolLoadingMode":"lazy","keywords":["write document"]})),
                sql_kind(3, "published_ai_table", "ConnectorApp", json!({
                    "authType": "oauth2", "toolLoadingMode": "lazy",
                    "mcpUrl": "https://mcp-gw.dingtalk.com/oauth/server/aitable"
                })),
                alias,
                sql_kind(4, "hidden", "ConnectorApp", json!({"visibility":"roles","allowedRoles":["admin"],"authType":"oauth2"})),
                sql_kind(5, "disabled", "ConnectorApp", json!({"enabled":false})),
            ];
            return (rows[0].clone(), rows);
        }
        if sql.contains("FROM users") {
            assert!(sql.contains("users.id = 7 AND users.user_name = 'connector-test'"));
            let row = vec![
                ("users_id", SqlValue::I64(7)), ("users_user_name", SqlValue::Text("connector-test".into())),
                ("users_password_hash", SqlValue::Text("unused".into())), ("users_email", SqlValue::Text("".into())),
                ("users_git_info", SqlValue::Null), ("users_is_active", SqlValue::I8(1)),
                ("users_role", SqlValue::Text("user".into())), ("users_auth_source", SqlValue::Text("test".into())),
                ("users_preferences", SqlValue::Text("{}".into())), ("users_created_at", SqlValue::DateTime),
                ("users_updated_at", SqlValue::DateTime),
            ];
            return (row.clone(), vec![row]);
        }
        assert!(sql.contains("'ConnectorConnection'"));
        assert!(sql.contains("kinds.namespace = 'system' AND kinds.user_id = 7"));
        let (_, names) = sql.split_once("kinds.name IN (").unwrap();
        let mut names = names.strip_suffix(") AND kinds.is_active = 1").unwrap()
            .split(", ").collect::<Vec<_>>();
        names.sort_unstable();
        assert_eq!(names, ["'allowed'", "'published-ai-table'", "'published_ai_table'"]);
        let grant = |id, slug, registration: i64| sql_kind(id, slug, "ConnectorConnection", json!({
            "status":"expired","refreshTokenEncrypted":"test-refresh","oauthRegistrationId":registration
        }));
        let allowed = grant(6, "allowed", 11);
        (allowed.clone(), vec![allowed, grant(7, "published-ai-table", 12)])
    }).await;
    let mut request = request("Chat");
    request.prompt = json!("write a document");
    request.skill_configs = vec![json!({
        "name": "dingtalk-ai-table", "connector_slug": "dingtalk_aitable"
    })];
    request.user_selected_skills = vec![json!("dingtalk-ai-table")];
    let message = prompt_text(&request.prompt);
    attach(
        &fixture.mysql,
        &mut request,
        &message,
        &HashSet::new(),
        &Default::default(),
        false,
        &mut [],
    )
    .await
    .unwrap();
    assert_eq!(request.mcp_servers.len(), 1);
    assert_eq!(request.mcp_servers[0]["auth"]["X-Connector-App"], "allowed");
    assert_eq!(
        request.preload_skills,
        vec![json!("wegent-connector-allowed")]
    );
    assert_eq!(
        request.skill_configs[0]["mcpServers"]["wegent-connector-published-ai-table"]["headers"]["X-Connector-App"],
        "published-ai-table"
    );
    assert_eq!(fixture.queries().len(), 5);

    let mut manual = self::request("Codex");
    manual.collaboration_model = "coordinate".into();
    manual.bot[0]["capability_mode"] = json!("manual");
    manual.bot.as_array_mut().unwrap().push(json!({
        "shell_type": "Codex", "capability_mode": "manual", "mcp_servers": []
    }));
    manual.skill_configs = vec![
        json!({"name": "table", "connector_slug": "dingtalk_aitable", "connector_available": true}),
        json!({"name": "keyword-only", "connector_slug": "dingtalk_aitable"}),
        json!({"name": "disabled", "connector_slug": "disabled"}),
        json!({"name": "configured-table", "connector_slug": "dingtalk_aitable"}),
        json!({"name": "shadowed-table", "skill_id": 12, "connector_slug": "dingtalk_aitable"}),
    ];
    manual.preload_skills = vec![json!("table"), json!("keyword-only"), json!("disabled")];
    let mut member_skills = [BotSkills {
        skills: vec![json!({
            "name": "member-table", "connector_slug": "dingtalk_aitable"
        })],
        ..Default::default()
    }];
    attach(
        &fixture.mysql,
        &mut manual,
        "write a document",
        &HashSet::from(["table", "disabled"]),
        &MergedGhostCapabilities {
            skills: vec!["configured-table".into(), "shadowed-table".into()],
            skill_refs: serde_json::Map::from_iter([(
                "shadowed-table".into(),
                json!({"skill_id": 42}),
            )]),
            ..Default::default()
        },
        false,
        &mut member_skills,
    )
    .await
    .unwrap();
    let servers = &manual.skill_configs[0]["mcpServers"];
    let scoped = &servers["wegent-connector-published-ai-table"];
    assert_eq!(servers.as_object().unwrap().len(), 1);
    assert_eq!(scoped["headers"]["X-Connector-App"], "published-ai-table");
    assert_eq!(scoped["headers"]["Authorization"], "Bearer ${{task_token}}");
    assert!(manual.skill_configs[1].get("mcpServers").is_none());
    assert!(manual.skill_configs[2].get("mcpServers").is_none());
    assert_eq!(manual.skill_configs[2]["connector_available"], false);
    assert_eq!(manual.skill_configs[3]["mcpServers"], *servers);
    assert!(manual.skill_configs[4].get("mcpServers").is_none());
    assert!(manual.mcp_servers.is_empty());
    assert_eq!(manual.bot[0]["mcp_servers"], json!([]));
    assert_eq!(member_skills[0].skills[0]["mcpServers"], *servers);
    manual.skill_configs.clear();
    member_skills[0].skills[0]
        .as_object_mut()
        .unwrap()
        .remove("mcpServers");
    attach(
        &fixture.mysql,
        &mut manual,
        "",
        &HashSet::new(),
        &Default::default(),
        false,
        &mut member_skills,
    )
    .await
    .unwrap();
    assert!(manual.skill_configs.is_empty());
    assert_eq!(
        member_skills[0].skills[0]["mcpServers"]["wegent-connector-published-ai-table"]["headers"]
            ["X-Connector-App"],
        "published-ai-table"
    );
}
