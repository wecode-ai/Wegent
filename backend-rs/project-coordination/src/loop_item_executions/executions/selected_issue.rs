// SPDX-License-Identifier: Apache-2.0

//! The filtered execution queue uses the provider's get_many path for one Issue.
use super::{FastApiError, ProjectRow, ProjectState, Value};
use crate::board_snapshot::external_provider as provider;
use brz_http_server::StatusCode;
use serde_json::json;

pub(super) fn validate(item: Option<&str>) -> Result<(), FastApiError> {
    if let Some(item) = item {
        let count = item.chars().count();
        if count == 0 || count > 64 {
            let (kind, msg, ctx) = if count == 0 {
                (
                    "string_too_short",
                    "String should have at least 1 character",
                    json!({"min_length":1}),
                )
            } else {
                (
                    "string_too_long",
                    "String should have at most 64 characters",
                    json!({"max_length":64}),
                )
            };
            return Err(FastApiError::request_validation(json!([{
                "type":kind,"loc":["query","loop_item_id"],"msg":msg,"input":item,"ctx":ctx
            }])));
        }
    }
    Ok(())
}

fn number(key: &str, item: &str) -> Option<i64> {
    let digits = item.strip_prefix(key)?.strip_prefix('-')?;
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

pub(super) async fn get(
    state: &ProjectState,
    project: &ProjectRow,
    item: &str,
) -> Result<Vec<Value>, FastApiError> {
    let Some(n) = number(project.project_key.as_deref().unwrap_or_default(), item) else {
        return Ok(Vec::new());
    };
    let kind = project.task_provider();
    let result = async {
        let conflict = |error: String| FastApiError::detail(StatusCode::CONFLICT, error);
        let config = provider::parse_provider_config(project).map_err(conflict)?;
        let repo = provider::provider_repository(&config).map_err(conflict)?;
        let (_, token) =
            provider::resolve_provider_config(&state.jwt_key, project).map_err(conflict)?;
        let url = if kind == "gitlab" {
            format!(
                "{}/projects/{}/issues?iids%5B%5D={n}&state=all&per_page=1",
                provider::api_base(&kind, &config),
                provider::url_encode_path(&repo)
            )
        } else {
            provider::issue_get_url(&kind, &config, &repo, n)
        };
        let context = brz_http_server::Context::current();
        let http = state.attachment_http.with_context(&context);
        provider::request_json(&http, &token, &kind, &url)
            .await
            .map_err(provider::RequestError::into_fastapi)
    }
    .await;
    let mut issues = if kind == "gitlab" {
        serde_json::from_value::<Vec<Value>>(result?).map_err(|_| FastApiError::unhandled())?
    } else {
        // Python's GitHub worker skips individual issues on provider failures.
        result.into_iter().collect()
    };
    issues.retain(|issue| {
        issue
            .get("number")
            .or_else(|| issue.get("iid"))
            .and_then(Value::as_i64)
            == Some(n)
    });
    Ok(issues)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selected_issue_belongs_to_the_current_project() {
        assert_eq!(number("A-B", "A-B-77"), Some(77));
        for item in ["C-77", "A-B--77", "A-B-", "A-B-1a"] {
            assert!(number("A-B", item).is_none());
        }
    }
}
