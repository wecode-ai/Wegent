// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Request validation precedes hook authentication and JSON parsing.
use super::{FastApiError, StatusCode, Value, json, settings};

fn matches_project(payload: &Value, project: &str) -> bool {
    let Some(target) = [payload.pointer("/project/id"), payload.get("project_id")]
        .into_iter()
        .flatten()
        .find(|v| brz_json::adapters::python_truthy(v))
    else {
        return false;
    };
    target.as_str() == Some(project) || target.as_u64().is_some_and(|id| id.to_string() == project)
}
#[test]
fn gitlab_uses_first_nonempty_project_id() {
    for id in [json!(0), json!(""), json!(false), json!(null)] {
        assert!(matches_project(
            &json!({"project":{"id":id},"project_id":42}),
            "42"
        ));
    }
    assert!(!matches_project(
        &json!({"project":{"id":20},"project_id":42}),
        "42"
    ));
}
fn required_headers<'a>(
    token: Option<&'a str>,
    event: Option<&str>,
    id: Option<&str>,
) -> Result<&'a str, FastApiError> {
    let fields = [
        ("X-Gitlab-Token", token),
        ("X-Gitlab-Event", event),
        ("X-Gitlab-Event-UUID", id),
    ];
    let errors: Vec<_> = fields
        .into_iter()
        .filter(|(_, v)| v.is_none())
        .map(|(name, _)| {
            json!({
                "type":"missing", "loc":["header",name], "msg":"Field required", "input":null
            })
        })
        .collect();
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    Ok(token.expect("all required headers present"))
}

#[brz_http_server::post("/api/internal/plugins/gitlab/events", access = public)]
async fn synchronize_gitlab_event(
    #[inject(state)] state: &super::CatalogState,
    #[header("x-gitlab-token")] token: Option<&str>,
    #[header("x-gitlab-event")] event: Option<&str>,
    #[header("x-gitlab-event-uuid")] id: Option<&str>,
    body: &[u8],
) -> Result<Value, FastApiError> {
    let token = required_headers(token, event, id)?;
    let expected = crate::config::env_or_dotenv("WEWORK_PLUGIN_PUBLICATION_GITLAB_WEBHOOK_SECRET")
        .unwrap_or_default();
    if expected.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Plugin publication GitLab webhook is not configured",
        ));
    }
    if !wegent_identity::internal_auth::constant_time_eq(token.as_bytes(), expected.as_bytes()) {
        return Err(FastApiError::detail(
            StatusCode::UNAUTHORIZED,
            "Invalid GitLab webhook token",
        ));
    }
    let payload: Value = serde_json::from_slice(body).map_err(|_| FastApiError::unhandled())?;
    if !payload.is_object() {
        return Err(super::unprocessable("GitLab event must be an object"));
    }
    let project = settings::gitlab_project_id();
    if project.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Plugin publication GitLab project is not configured",
        ));
    }
    if !matches_project(&payload, &project) {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            "GitLab event project is not allowed",
        ));
    }
    let result = crate::plugin_publications::gitlab_events::record(
        &state.mysql,
        &project,
        event.expect("validated event"),
        id.expect("validated event id"),
        &payload,
    )
    .await
    .map_err(|_| FastApiError::unhandled())?;
    let (request, status) = result.unzip();
    Ok(json!({"accepted":true,"requestId":request,"status":status}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_headers_are_reported_in_parameter_order() {
        let error = required_headers(None, Some("Push Hook"), Some("id")).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            error.body_json(),
            json!({
                "error_code":422,
                "detail":"Request parameter validation failed",
                "errors":[{"type":"missing","loc":["header","X-Gitlab-Token"],"msg":"Field required","input":null}]
            })
        );
        let all = required_headers(None, None, None).unwrap_err().body_json();
        assert_eq!(all["errors"][0]["loc"][1], "X-Gitlab-Token");
        assert_eq!(all["errors"][1]["loc"][1], "X-Gitlab-Event");
        assert_eq!(all["errors"][2]["loc"][1], "X-Gitlab-Event-UUID");
        assert_eq!(
            required_headers(Some("t"), Some("e"), Some("i")).unwrap(),
            "t"
        );
    }
}
