use super::*;
use crate::plugin_account_auth::broker::{self, chat};
use std::sync::atomic::AtomicBool;

#[derive(Clone)]
struct HttpRefusal(String);

impl PluginAuthTransport for HttpRefusal {
    fn exchange<'a>(
        &'a self,
        operation: &'a str,
        payload: Value,
        timeout: Duration,
    ) -> PluginAuthFuture<'a> {
        Box::pin(async move {
            if operation != "plugin.auth.execute" {
                return Ok(json!({"success":true, "packages":[]}));
            }
            native_response(&reqwest::Client::new(), &self.0, &payload, timeout)
                .await
                .map(|response| response.value)
                .map_err(str::to_owned)
        })
    }
}

fn codex_shell(task: &str, ephemeral: bool) -> HashMap<String, String> {
    let request = crate::protocol::ExecutionRequest {
        task_id: task.to_owned(),
        ephemeral,
        ..Default::default()
    };
    crate::agents::task_identity_thread_config(&request)
        .into_iter()
        .filter_map(|(key, value)| {
            let name = key.strip_prefix("shell_environment_policy.set.")?;
            Some((name.to_owned(), value.as_str()?.to_owned()))
        })
        .collect()
}

async fn run_plugin(env: &HashMap<String, String>, slug: &str) -> Value {
    reqwest::Client::new()
        .post(&env["WEGENT_PLUGIN_AUTH_BROKER"])
        .bearer_auth(&env["WEGENT_PLUGIN_AUTH_BROKER_TOKEN"])
        .json(&json!({"installed_plugin_id":42,"connector_slug":slug,"args":["read"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

fn response(task: &str, id: &str, event: &str) -> Value {
    let mut data = json!({});
    chat::project(task, id, event, &mut data);
    data
}

#[tokio::test]
async fn native_refusal_routes_only_the_server_marker_to_the_executing_turn() {
    let _guard = broker::test_lock().lock().await;
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("capabilities/manifest-v2.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let (base, server) = crate::test_http::serve_http(Router::new().route(
        "/",
        post(|Json(input): Json<Value>| async move {
            let mut refusal =
                json!({"detail":"a_future_reason","pluginKey":"untrusted","extra":"discard"});
            if matches!(
                input["connector_slug"].as_str(),
                Some("gitlab-intra" | "mail")
            ) {
                refusal["code"] = json!("connector_auth_required");
            }
            (StatusCode::CONFLICT, Json(refusal))
        }),
    ))
    .await;
    let _running = broker::start(
        HttpRefusal(base),
        home.path().to_owned(),
        Arc::new(AtomicBool::new(true)),
        false,
    )
    .await
    .unwrap();
    // A cold profile must not restart a healthy MCP process merely because
    // the background plugin inventory has not been published yet.
    let key = "WEGENT_PLUGIN_AUTH_BROKER_TOKEN";
    let initial = chat::bind("first").unwrap();
    let cold = codex_shell("first", false);
    drop(initial);
    std::fs::write(&path, r#"{"plugins":{}}"#).unwrap();
    let empty = chat::bind("first").unwrap();
    assert!(cold[key] == codex_shell("first", false)[key]);
    drop(empty);

    // Runtime preparation reads the installed package before exchanging credentials.
    let store = "store/plugins/gitlab-intra";
    let package = path.parent().unwrap().join(store).join(".codex-plugin");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(package.join("plugin.json"), r#"{"connectors":[]}"#).unwrap();
    std::fs::write(
        path,
        json!({"plugins":{"gitlab-intra@wegent":{
            "name":"gitlab-intra","marketplace":"wegent","installed_plugin_id":42,
            "managed":true,"enabled":true,"store_path":store
        }}})
        .to_string(),
    )
    .unwrap();
    // A text-only turn can retain the native shell configuration, but
    // its lease must be dead until the next admission.
    let plain = chat::bind("first").unwrap();
    let mut retained = codex_shell("first", false);
    let unused = chat::bind_shell("first", retained.get_mut(key).unwrap(), None).unwrap();
    drop(plain);
    assert_eq!(
        run_plugin(&retained, "gitlab-intra").await["error"],
        "plugin_auth_broker_unauthorized"
    );
    let first = chat::bind("first").unwrap();
    let _second = chat::bind("second").unwrap();
    let mut shell = codex_shell("first", false);
    let used = chat::bind_shell("first", shell.get_mut(key).unwrap(), Some(unused)).unwrap();
    assert!(shell[key] == retained[key]);
    let temporary = codex_shell("first", true);
    response("first", "t1", "response.created");
    response("second", "t1", "response.created");
    let rejected = json!({"error":"plugin_auth_exchange_rejected"});
    assert_eq!(run_plugin(&shell, "gitlab-intra").await, rejected);
    assert_eq!(response("second", "t1", "response.completed"), json!({}));
    assert_eq!(response("first", "other", "response.failed"), json!({}));
    assert_eq!(
        response("first", "t1", "response.completed"),
        json!({"connectorAuth":{
            "code":"connector_auth_required","pluginKey":"gitlab-intra",
            "connectorSlug":"gitlab-intra","marketplaceId":"wegent"
        }})
    );
    assert_eq!(response("first", "t1", "response.completed"), json!({}));
    // The command can exit before Codex publishes its terminal notification.
    response("first", "delayed", "response.created");
    let delivery = chat::delivery("first").unwrap();
    assert_eq!(run_plugin(&shell, "gitlab-intra").await, rejected);
    drop(first);
    assert_eq!(
        run_plugin(&shell, "gitlab-intra").await["error"],
        "plugin_auth_broker_unauthorized"
    );
    let mut delayed = json!({});
    delivery.finish("other", "response.completed", &mut delayed);
    assert_eq!(delayed, json!({}));
    delivery.finish("delayed", "response.completed", &mut delayed);
    assert_eq!(delayed["connectorAuth"]["pluginKey"], "gitlab-intra");
    let mut duplicate = json!({});
    delivery.finish("delayed", "response.completed", &mut duplicate);
    assert_eq!(duplicate, json!({}));
    let superseded = chat::bind("first").unwrap();
    let mut old_shell = broker::task_environment("first");
    // Broker use independently disqualifies a key, even if a native
    // observer mistakenly offers it again.
    chat::bind_shell("first", old_shell.get_mut(key).unwrap(), Some(used)).unwrap();
    assert!(shell[key] != old_shell[key]);
    let _resumed = chat::bind("first").unwrap();
    response("first", "t2", "response.created");
    // A detached child of the previous turn still holds the old environment.
    let stale_result = run_plugin(&shell, "gitlab-intra").await;
    let superseded_result = run_plugin(&old_shell, "gitlab-intra").await;
    drop(superseded);
    // In-memory threads retain their initial business environment across turns.
    assert_eq!(run_plugin(&temporary, "gitlab-intra").await, rejected);
    let shell = codex_shell("first", false);
    assert_eq!(run_plugin(&shell, "unmarked").await, rejected);
    assert_eq!(response("first", "t2", "response.failed"), json!({}));
    for result in [stale_result, superseded_result] {
        assert_eq!(result["error"], "plugin_auth_broker_unauthorized");
    }
    response("first", "multi", "response.created");
    for slug in ["gitlab-intra", "gitlab-intra", "mail"] {
        assert_eq!(run_plugin(&shell, slug).await, rejected);
    }
    let multi = response("first", "multi", "response.completed");
    assert_eq!(multi["connectorAuth"]["connectorSlug"], "gitlab-intra");
    assert_eq!(
        multi["connectorAuth"]["alternatives"],
        json!([{
            "code":"connector_auth_required", "pluginKey":"gitlab-intra",
            "connectorSlug":"mail","marketplaceId":"wegent"
        }])
    );
    response("first", "t3", "response.created");
    assert_eq!(run_plugin(&shell, "gitlab-intra").await, rejected);
    assert_eq!(response("first", "t3", "response.incomplete"), json!({}));
    response("first", "t4", "response.created");
    assert_eq!(
        run_plugin(&broker::environment(), "gitlab-intra").await,
        rejected
    );
    assert_eq!(response("first", "t4", "response.completed"), json!({}));
    response("first", "t5", "response.created");
    assert_eq!(run_plugin(&shell, "gitlab-intra").await, rejected);
    let stale = chat::delivery("first").unwrap();
    broker::authorization_epoch().unwrap().0.clear_owner();
    assert_eq!(response("first", "t5", "response.failed"), json!({}));
    let mut revoked = json!({});
    stale.finish("t5", "response.failed", &mut revoked);
    assert_eq!(revoked, json!({}));
    let _other_owner = chat::bind("first").unwrap();
    assert_eq!(
        run_plugin(&shell, "gitlab-intra").await["error"],
        "plugin_auth_broker_unauthorized"
    );
    server.abort();
}
