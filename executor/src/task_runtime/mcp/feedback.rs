// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Only the trusted dispatch context supplies the source address. The API
//! revalidates execution, current authority and the original creation event.
use super::*;
use std::sync::LazyLock;

pub(super) const CLASSIFY: &str = "classify_current_feedback";
const FIELDS: [&str; 3] = ["area", "symptom", "evidence"];
static CLASSIFICATION: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../shared/protocol/wework_iteration_signal.json"
    ))
    .expect("checked-in feedback classification")
});

pub(super) fn schema() -> Value {
    let mut properties = json!({});
    for field in FIELDS {
        let choices = CLASSIFICATION[field]
            .as_object()
            .expect("classification field")
            .keys()
            .collect::<Vec<_>>();
        properties[field] = json!({"type":"string","enum":choices});
    }

    json!({"type":"object","properties":properties,"required":FIELDS,"additionalProperties":false})
}

pub(super) fn labels(args: &Value) -> Result<[&'static str; 3], String> {
    let invalid = || "Only an approved feedback classification is accepted".to_owned();
    if args.as_object().map(|o| o.len()) != Some(FIELDS.len()) {
        return Err(invalid());
    }
    let label = |key: &str| {
        CLASSIFICATION[key]
            .get(args[key].as_str()?)
            .and_then(Value::as_str)
    };
    let area = label("area").ok_or_else(invalid)?;
    let symptom = label("symptom").ok_or_else(invalid)?;
    let evidence = label("evidence").ok_or_else(invalid)?;

    Ok([area, symptom, evidence])
}

pub(super) fn tool() -> Value {
    let mut definition = super::tool(
        CLASSIFY,
        "For this feedback Issue only, classify a verified, actionable problem after triage. Use one area, symptom and evidence category. Skip unsupported or duplicate reports. The server controls the approved project and verifies this active execution. Never include free text, personal details or IDs.",
        schema(),
    );
    definition["annotations"] = json!({"readOnlyHint":false,"openWorldHint":true});
    definition
}

#[derive(Debug, Clone)]
pub(super) struct Execution {
    id: i64,
    device: String,
    task: String,
}

impl Execution {
    pub(super) fn from_request(
        request: &ExecutionRequest,
        grant: Option<&SpaceContextGrant>,
    ) -> Option<Self> {
        let origin = request.extra.get("origin")?;
        let grant = grant?;
        let event = &origin["event"];
        if origin["feedback_classification"] != true
            || origin["type"] != "board_task"
            || event["type"] != "task.created"
            || event["source"] != "wework"
            || event["subject_type"] != "task"
            || event["subject_id"] != grant.item_id.as_deref()?
            || context::id_value(&origin["cloudProjectId"])?.as_str()
                != grant.space_id.as_deref()?
            || !matches!(origin["projectStore"].as_str(), None | Some("backend"))
            || !origin["run_id"].as_str().is_some_and(|id| !id.is_empty())
        {
            return None;
        }
        let identity = |key: &str| {
            request
                .extra
                .get(key)?
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .map(str::to_owned)
        };
        Some(Self {
            id: origin["executionId"].as_i64().filter(|n| *n > 0)?,
            device: identity("runtimeDeviceId")?,
            task: identity("runtimeLocalTaskId")?,
        })
    }
}

pub(super) fn available(context: &SpaceMcpRequestContext) -> bool {
    context.surface == WeworkMcpSurface::ProjectSpace
        && context.feedback_source.is_some()
        && !context.managed_manager
        && context.backend_url.is_some()
        && context.auth_token.is_some()
        && grant_allows(context.grant(), BoardToolCategory::Execution)
}

pub(super) async fn classify(
    context: &SpaceMcpRequestContext,
    mut args: Value,
) -> Result<Value, String> {
    const DENIED: &str = "Classification requires the currently assigned cloud feedback task";
    if !available(context) {
        return Err(DENIED.into());
    }
    labels(&args)?;
    let source = context.feedback_source.as_ref().ok_or(DENIED)?;
    let grant = context.grant().ok_or(DENIED)?;
    let project = grant.space_id.as_deref().ok_or(DENIED)?;
    let issue = grant.item_id.as_deref().ok_or(DENIED)?;
    let backend = project_config::backend_context(context, project, None)?;
    args["execution_id"] = json!(source.id);
    args["device_id"] = json!(source.device);
    args["task_id"] = json!(source.task);
    let seen = project_config::request(
        &backend,
        reqwest::Method::POST,
        &["loop-items", issue, "feedback-classification"],
        Some(&args),
    )
    .await?;
    if seen["status"] != "delivered" {
        return Err("Delivery was not confirmed. Record the gap on the source Issue.".into());
    }
    Ok(json!({"status":"delivered"}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task_runtime::LocalTaskStore;
    use axum::{http::HeaderMap, routing::post, Json, Router};

    #[tokio::test]
    async fn feedback_uses_the_live_task_identity_and_does_not_accept_an_address_or_free_text() {
        let (sender, mut received) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/api/v1/cloud-projects/42/loop-items/f1/feedback-classification",
            post(
                move |headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer unit-token");
                    sender.send(body).unwrap();
                    Json(json!({"status":"delivered","private":"destination title"}))
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut request = ExecutionRequest {
            task_id: "server-id".into(),
            backend_url: Some(format!("http://{}/api/v1", listener.local_addr().unwrap())),
            auth_token: Some("unit-token".into()),
            ..Default::default()
        };
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let origin = json!({"type":"board_task","cloudProjectId":"42","loopItemId":"f1","executionId":7,
            "dispatch_role":"executor","run_id":"run-1","feedback_classification":true,
            "event":{"type":"task.created","subject_type":"task","subject_id":"f1","source":"wework"}});
        request.extra.insert("origin".into(), origin.clone());
        request
            .extra
            .insert("runtimeDeviceId".into(), json!("device"));
        request
            .extra
            .insert("runtimeLocalTaskId".into(), json!("local-id"));
        let context = project_space_request_context(&request).unwrap();
        let has_tool = |ctx: &SpaceMcpRequestContext| {
            visible_tools(ctx)
                .iter()
                .any(|tool| tool["name"] == CLASSIFY)
        };
        assert!(has_tool(&context));
        let args = json!({"area":"execution","symptom":"blocked","evidence":"log"});
        for name in [
            "area",
            "task_id",
            "device_id",
            "execution_id",
            "description",
            "project_id",
            "automation_id",
        ] {
            let mut invalid = args.clone();
            invalid[name] = json!("private");
            assert!(classify(&context, invalid).await.is_err());
        }
        for (field, value) in [
            ("type", json!("board_comment")),
            ("executionId", Value::Null),
            ("feedback_classification", json!(false)),
            ("projectStore", json!("local")),
            ("event", json!({})),
        ] {
            let mut changed = origin.clone();
            changed[field] = value;
            request.extra.insert("origin".into(), changed);
            let rejected = project_space_request_context(&request).unwrap();
            assert!(!has_tool(&rejected));
            assert!(classify(&rejected, args.clone()).await.is_err());
        }
        let dir = tempfile::tempdir().unwrap();
        let runtime =
            TaskRuntime::new(LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap())
                .unwrap();
        let result = call_tool_with_context(&runtime, CLASSIFY, args, &context).await;
        assert_eq!(result["isError"], false, "{result}");
        let receipt: Value =
            serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(receipt, json!({"status":"delivered"}));
        assert_eq!(
            received.try_recv().unwrap(),
            json!({"area":"execution","symptom":"blocked","evidence":"log",
            "execution_id":7,"device_id":"device","task_id":"local-id"})
        );
        assert!(received.try_recv().is_err());
        server.abort();
    }
}
