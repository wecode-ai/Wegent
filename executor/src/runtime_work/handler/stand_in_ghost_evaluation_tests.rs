use super::*;

pub(in super::super) async fn review_model_fixture(
    handler: &RuntimeWorkRpcHandler,
) -> (Value, tokio::task::JoinHandle<()>) {
    use axum::{http::HeaderMap, routing::post, Json, Router};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, Router::new().route(
            "/v1/chat/completions",
            post(|headers: HeaderMap, Json(request): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer fixture-key");
                assert_eq!(request["model"], "fixture-model");
                assert_eq!(request["response_format"]["type"], "json_schema");
                assert_eq!(request["response_format"]["json_schema"]["schema"]["required"],
                    json!(["prompt", "reason"]));
                assert!(request["tools"].as_array().is_none_or(Vec::is_empty));
                (
                    [("content-type", "text/event-stream")],
                    concat!(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"prompt\\\":\\\"Keep it\\\",\\\"reason\\\":\\\"Grounded\\\"}\"},\"finish_reason\":null}]}\n\n",
                        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"
                    ),
                )
            }),
        )).await.unwrap();
    });
    let registered = json!({"models":[{
        "runtime":"codex","provider":"local-review","model_id":"local-model:review",
        "local_model_id":"local-model:review",
        "modelConfig":{
            "wework_model_kind":"model-interface","model_provider":"local-review",
            "model_id":"fixture-model","base_url":url,
            "request_url":format!("{url}/v1/chat/completions"),
            "upstream_api_format":"openai-chat-completions","api_key":"fixture-key"
        }
    }]});
    handler
        .replace_local_runner_models(registered.clone())
        .unwrap();
    (registered, server)
}

#[tokio::test]
async fn explicit_ghost_review_interface_uses_registered_endpoint_and_schema_without_codex() {
    let root = tempfile::tempdir().unwrap();
    let missing = root.path().join("no-codex");
    let mut handler = RuntimeWorkRpcHandler::new("local", missing.to_str().unwrap());
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "local").unwrap();
    let settings = store.personal_stand_in(7, "local").unwrap();

    let (registered, server) = review_model_fixture(&handler).await;
    let mut config = json!({"userId":7,"teamRef":settings["primary"]["teamRef"],
        "reviewModel":{"model":{"runtime":"codex","source":"native","provider":"local-review",
            "model_id":"local-model:review","modelConfig":{"base_url":"http://untrusted.invalid"}
        }}
    });
    let (mut request, transport) = handler.ghost_evaluation_model(&mut config).await.unwrap();
    request.prompt = json!("Review the fixture");
    request
        .extra
        .insert("output_schema".into(), output_schema(&["prompt", "reason"]));
    let (_, sampling) = store
        .ghost_training_pool(7, "local", None, 0)
        .unwrap()
        .unwrap();
    let evaluation = Evaluation {
        handler: &handler,
        store: &store,
        scheduled_run: None,
        role: "@primary",
        device: "local",
        user: 7,
        version: 0,
        evidence: SelectedEvidence {
            cases: Value::Null,
            sampling,
        },
        model: request.clone(),
        transport,
    };
    handler
        .replace_local_runner_models(registered.clone())
        .unwrap();
    let result = evaluation
        .transport
        .generate(&evaluation, request.clone())
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&result).unwrap(),
        json!({"prompt":"Keep it","reason":"Grounded"})
    );

    config["reviewModel"]["model"]["model_id"] = json!("local-model:deleted");
    let error = handler
        .ghost_evaluation_model(&mut config)
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "RUNNER_MODEL_UNAVAILABLE");
    handler
        .replace_local_runner_models(json!({"models":[]}))
        .unwrap();
    let error = evaluation
        .transport
        .generate(&evaluation, request.clone())
        .await
        .unwrap_err();
    assert_eq!(error.code, "RUNNER_MODEL_UNAVAILABLE");
    handler.replace_local_runner_models(registered).unwrap();
    let error = evaluation
        .transport
        .generate(&evaluation, request)
        .await
        .unwrap_err();
    assert_eq!(error.code, "configuration_changed");
    assert_eq!(
        evaluation.check_model_registration().unwrap_err().code,
        "configuration_changed"
    );
    server.abort();
}

#[tokio::test]
async fn saved_claude_learning_model_uses_cloud_text_without_codex() {
    let root = tempfile::tempdir().unwrap();
    let missing = root.path().join("no-codex");
    let mut handler = RuntimeWorkRpcHandler::new("local", missing.to_str().unwrap());
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "local").unwrap();
    let mut settings = store.personal_stand_in(7, "local").unwrap();
    let reference =
        json!({"name":"learning","type":"public","namespace":"default","resource_user_id":0});
    let model = json!({"runtime":"claude_code","source":"cloud","provider":"anthropic",
        "model_id":"claude", "cloud_model":reference});
    settings["primary"]["selfLearningModel"] = json!({"model":model});
    store.save_personal_stand_in(7, "local", settings).unwrap();

    let saved = store.personal_stand_in(7, "local").unwrap();
    let (_, transport) = handler
        .prepare_learning_transport(7, &saved["primary"])
        .await
        .unwrap();
    assert!(matches!(transport, EvaluationTransport::Cloud(selected) if selected == reference));
    assert!(saved["primary"]["reviewModel"].is_null());

    let mut invalid = saved;
    invalid["primary"]["selfLearningModel"]["model"]["source"] = json!("native");
    assert!(store.save_personal_stand_in(7, "local", invalid).is_err());
}

#[tokio::test]
async fn manual_learning_checks_selected_assistant_and_its_executor() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("local", "unused");
    handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    store.materialize_implicit_primary(7, "local").unwrap();
    let mut settings = store.personal_stand_in(7, "local").unwrap();
    settings["primary"]["selfLearningEnabled"] = json!(false);
    let mut role = crate::test_env::stand_in_role("local");
    role["enabled"] = json!(true);
    role["selfLearningEnabled"] = json!(true);
    let mut remote_role = role.clone();
    remote_role["id"] = json!("remote");
    remote_role["executionDeviceId"] = json!("remote-device");
    settings["roles"] = json!([role, remote_role]);
    store.save_personal_stand_in(7, "local", settings).unwrap();
    let run = |payload| handler.dispatch_method("runtime.stand_in.learning.run", payload);

    assert_eq!(
        run(json!({"userId":7})).await.unwrap()["status"],
        "disabled"
    );
    assert_eq!(
        run(json!({"userId":7,"roleId":"default"})).await.unwrap()["status"],
        "insufficient"
    );
    assert_eq!(
        run(json!({"userId":7,"roleId":"remote"}))
            .await
            .unwrap_err()
            .code,
        "permission_denied"
    );
}

#[test]
fn evaluation_starts_only_for_an_enabled_identity_with_learning_turned_on() {
    assert!(!learns(&json!({"enabled":true})));
    assert!(!learns(
        &json!({"enabled":true,"selfLearningEnabled":false})
    ));
    assert!(!learns(
        &json!({"enabled":false,"selfLearningEnabled":true})
    ));
    assert!(learns(&json!({"enabled":true,"selfLearningEnabled":true})));
}

fn case(id: &str, group: &str, kind: &str) -> Value {
    json!({"id":id,"version":1,"group":group,"scene":format!("question {id}"),
           "expected":"private later owner reply","lesson":"later outcome","kind":kind})
}

#[test]
fn demonstrations_alone_train_without_showing_later_replies_to_the_replay() {
    let samples = Samples::select(vec![
        case("1", "a", "demonstration"),
        case("2", "b", "demonstration"),
        case("3", "c", "demonstration"),
        case("4", "a", "demonstration"),
    ])
    .unwrap();
    assert_eq!(samples.holdout.len(), 2);
    assert_eq!(samples.training.len(), 1);
    for case in &samples.holdout {
        assert_ne!(case["group"], samples.training[0]["group"]);
        let replay = replay_input("proposed rule", case);
        assert_eq!(
            replay,
            json!({"rolePrompt":"proposed rule","scene":case["scene"]})
        );
    }
    assert!(Samples::select(vec![
        case("1", "same", "correction"),
        case("2", "same", "positive"),
        case("3", "same", "correction")
    ])
    .is_none());
    assert!(Samples::select(vec![
        case("1", "a", "correction"),
        case("2", "b", "correction"),
        case("3", "c", "correction")
    ])
    .is_some());
}

#[test]
fn richer_histories_fit_and_replay_each_kind_across_independent_incidents() {
    let mut cases = Vec::new();
    for kind in ["correction", "positive", "demonstration"] {
        for i in 0..8 {
            let id = format!("{kind}-{i}");
            let mut row = case(&id, &id, kind);
            row["scope"] = json!({"kind":"source","id": if i < 6 { "busy" } else { "quiet" }});
            cases.push(row);
        }
    }
    let samples = Samples::select(cases).unwrap();
    for split in [&samples.training, &samples.holdout] {
        assert_eq!(split.len(), 6);
        for kind in ["correction", "positive", "demonstration"] {
            assert_eq!(split.iter().filter(|row| row["kind"] == kind).count(), 2);
        }
        assert!(split.iter().any(|row| row["scope"]["id"] == "quiet"));
    }
    let groups: HashSet<_> = samples
        .training
        .iter()
        .chain(&samples.holdout)
        .map(|row| row["group"].as_str().unwrap())
        .collect();
    assert_eq!(groups.len(), 12);
}

#[test]
fn a_full_new_batch_still_replays_an_independent_historical_case() {
    let mut cases: Vec<_> = (0..16)
        .map(|i| case(&format!("new-{i}"), &format!("event-{i}"), "positive"))
        .collect();
    let mut old = case("replayed", "old-event", "demonstration");
    old["historical"] = json!(true);
    old["replayed"] = json!(true);
    cases.push(case("new-followup", "old-event", "positive"));
    cases.push(old);
    let mut fallback = case("older", "another-old-event", "positive");
    fallback["historical"] = json!(true);
    cases.push(fallback);
    for expected in ["replayed", "older"] {
        let samples = Samples::select(cases.clone()).unwrap();
        assert_eq!(samples.holdout.len(), 6);
        assert!(samples.holdout.iter().any(|row| row["id"] == expected));
        assert!(samples
            .holdout
            .iter()
            .any(|row| row["group"].as_str().unwrap().starts_with("event-")));
        if expected == "replayed" {
            assert!(samples
                .training
                .iter()
                .chain(&samples.holdout)
                .all(|row| row["id"] != "new-followup"));
        }
        cases.retain(|row| row["id"] != expected);
    }
}

#[test]
fn historical_only_holdout_includes_a_previously_replayed_case() {
    let cases = (0..14)
        .map(|i| {
            let id = i.to_string();
            let mut row = case(&id, &id, "demonstration");
            row["historical"] = json!(true);
            row["replayed"] = json!(i == 13);
            row
        })
        .collect();
    let samples = Samples::select(cases).unwrap();
    assert!(samples.holdout.iter().any(|row| row["id"] == "13"));
}

#[test]
fn mixed_holdout_leaves_the_only_positive_for_training() {
    let mut cases = vec![
        case("success", "a", "positive"),
        case("new correction", "b", "correction"),
    ];
    for (id, kind) in [
        ("old correction", "correction"),
        ("replayed", "demonstration"),
        ("other", "demonstration"),
    ] {
        let mut row = case(id, id, kind);
        row["historical"] = json!(true);
        row["replayed"] = json!(id == "replayed");
        cases.push(row);
    }
    let samples = Samples::select(cases).unwrap();
    assert!(samples.holdout.iter().any(|row| row["id"] == "replayed"));
    assert!(samples
        .holdout
        .iter()
        .any(|row| row["id"] == "new correction"));
    assert!(samples.training.iter().any(|row| row["id"] == "success"));
    assert!(samples
        .training
        .iter()
        .any(|row| row["kind"] == "correction"));
}

#[test]
fn copies_link_incidents_transitively_even_when_the_copies_are_not_selected() {
    let mut left_copy = case("1", "a", "correction");
    left_copy["scene"] = json!("shared question ");
    let mut right_copy = case("2", "b", "positive");
    right_copy["scene"] = json!(" shared question");
    let mut cases = vec![
        case("original", "a", "correction"),
        left_copy,
        right_copy,
        case("follow-up", "b", "positive"),
        case("control", "c", "demonstration"),
    ];
    assert!(Samples::select(cases.clone()).is_none());
    cases.push(case("direct", "d", "demonstration"));
    let samples = Samples::select(cases).unwrap();
    assert_eq!(samples.training.len(), 1);
    assert_eq!(samples.holdout.len(), 2);
    assert_eq!(samples.training[0]["kind"], "correction");
}

#[test]
fn an_independent_demonstration_can_protect_the_only_positive_for_training() {
    let samples = Samples::select(vec![
        case("same incident as keep", "b", "correction"),
        case("rework", "a", "correction"),
        case("keep", "b", "positive"),
        case("first", "c", "demonstration"),
        case("second", "d", "demonstration"),
    ])
    .unwrap();
    assert_eq!(samples.training.len(), 2);
    assert!(samples.training.iter().any(|row| row["id"] == "rework"));
    assert!(samples.training.iter().any(|row| row["id"] == "keep"));
    assert!(samples
        .holdout
        .iter()
        .all(|row| row["kind"] == "demonstration"));
}

#[test]
fn duplicate_blocks_promotion_and_removes_linked_retellings() {
    assert!(preference(&json!("duplicate"), false)
        .unwrap()
        .blocks_proposal());
    let mut duplicate = case("1", "a", "positive");
    duplicate["quarantined"] = json!(true);
    let cases = vec![
        duplicate,
        case("2", "a", "positive"),
        case("3", "b", "correction"),
        case("4", "c", "positive"),
    ];
    assert!(Samples::select(cases).is_none());
}

#[test]
fn confirmation_feedback_uses_only_the_losing_round() {
    let judgments = comparison_judgments(&[json!({
        "caseId":"one","verdict":"candidate_better","confirmationVerdict":"baseline_better",
        "dimensionRounds":[{},{"baseline":{"intent":{"score":2},"clarity":{"score":0}},
            "candidate":{"intent":{"score":1},"clarity":{"score":2}}}]
    })]);
    assert_eq!(judgments[1]["regressedAxes"], json!(["intent"]));
    assert!(judgments[0]["regressedAxes"].is_null());
}

#[test]
fn promotion_requires_a_material_blind_win_and_no_regression_or_missing_coverage() {
    let win = preference(&json!("B"), false).unwrap();
    let loss = preference(&json!("B"), true).unwrap();
    let draw = preference(&json!("tie"), true).unwrap();
    assert_eq!(win, preference(&json!("A"), true).unwrap());
    assert!(improved(&[win.confirmed_by(win), draw]));
    assert!(!improved(&[win.confirmed_by(draw), draw]));
    assert!(!improved(&[draw.confirmed_by(win), draw]));
    assert!(!improved(&[win, draw.confirmed_by(loss)]));
    assert!(!improved(&[
        win,
        win.confirmed_by(Preference::Insufficient)
    ]));
    assert!(!improved(&[win, loss]));
    assert!(!improved(&[draw, draw]));
    assert!(!improved(&[win, Preference::Insufficient]));
}
