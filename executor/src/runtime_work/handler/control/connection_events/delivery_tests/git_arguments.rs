//! Exercise model-visible retries in the same authorized MCP session as the successful wait.
use super::*;

const DISCOVER: &str = "list_connection_event_resources";
const SUBSCRIBE: &str = "subscribe_connection_events";

fn failure(response: &Value) -> Value {
    assert_eq!(response["isError"], true, "{response}");
    serde_json::from_str(response["content"][0]["text"].as_str().unwrap()).unwrap()
}

pub(super) fn denied(response: &Value) {
    let error = failure(response);
    assert_eq!(error["code"], "permission_denied");
    assert!(!error["error"].as_str().unwrap().contains("Retry"));
}

async fn invalid_call(control: &ControlContext, tool: &str, args: Value, path: &str, tip: &str) {
    let error = failure(&workbench_control::call(control, tool, args).await);
    assert_eq!(error["code"], "invalid_event_subscription", "{error}");
    let message = error["error"].as_str().unwrap();
    for fragment in [path, tip, &format!("Retry {tool}"), "source unchanged"] {
        assert!(
            message.contains(fragment),
            "missing {fragment} in {message}"
        );
    }
    assert!(!message.contains("private-value"));
}

pub(super) async fn discovery(control: &ControlContext, mut args: Value) {
    let valid: Value = serde_json::from_str(args["query"].as_str().unwrap()).unwrap();
    for (key, value, path, tip) in [
        (
            "git_wait",
            json!("checks"),
            "query.git_wait",
            "Pass git_wait to subscribe_connection_events",
        ),
        (
            "instance",
            json!("private-value"),
            "query.instance",
            "https://",
        ),
        ("repository", json!(false), "query.repository", "repo"),
        (
            "monitoredObjects",
            json!([]),
            "query.monitoredObjects",
            "array",
        ),
        (
            "monitoredObjects",
            json!([{"kind":"change_request","number":1}]),
            "query.monitoredObjects[0].kind",
            "entityKind",
        ),
        (
            "monitoredObjects",
            json!([{"type":"change_request","number":1}]),
            "query.monitoredObjects[0].type",
            "entityKind",
        ),
        (
            "monitoredObjects",
            json!([{"number":1}]),
            "query.monitoredObjects[0].entityKind",
            "change_request",
        ),
        (
            "monitoredObjects",
            json!([{"entityKind":"change_request","number":0}]),
            "query.monitoredObjects[0].number",
            "positive integer",
        ),
        (
            "monitoredObjects",
            json!([{"entityKind":"change_request","number":"1"}]),
            "query.monitoredObjects[0].number",
            "positive integer",
        ),
    ] {
        let mut query = valid.clone();
        query[key] = value;
        args["query"] = json!(query.to_string());
        invalid_call(control, DISCOVER, args.clone(), path, tip).await;
    }
    for bad in [json!("private-value{"), json!({}), json!("[]")] {
        args["query"] = bad;
        invalid_call(control, DISCOVER, args.clone(), "query", "JSON").await;
    }
}

pub(super) async fn subscription(control: &ControlContext, request: &Value) {
    let mut altered = request.clone();
    altered["source"]["git_wait"] = json!("private-value");
    invalid_call(
        control,
        SUBSCRIBE,
        altered,
        "source.git_wait",
        "discovery result",
    )
    .await;
    for (key, value, tip) in [
        ("wait_for_event", Some(json!(false)), "true"),
        ("wait_for_event", Some(json!("true")), "boolean"),
        ("wait_for_event", None, "true"),
        ("git_wait", Some(json!("run")), "change_request"),
        ("git_wait", Some(json!("private-value")), "checks"),
        ("git_wait", None, "checks"),
        ("head_sha", Some(json!("short")), "40"),
        ("head_sha", None, "40"),
        ("query", Some(json!("private-value")), "remove"),
    ] {
        let mut args = request.clone();
        args["git_wait"] = json!("checks");
        if let Some(v) = value {
            args[key] = v;
        } else {
            args.as_object_mut().unwrap().remove(key);
        }
        invalid_call(control, SUBSCRIBE, args, key, tip).await;
    }
}
