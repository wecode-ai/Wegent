// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

// Only return a provider path. Observed resources can also contain authenticated
// URLs, instance details and opaque external identifiers.
fn repository<'a>(source: &str, path: &'a str) -> Option<&'a str> {
    let path = path.trim().trim_matches('/');
    let path = match path.rsplit_once('.') {
        Some((name, suffix)) if source == "github" && suffix.eq_ignore_ascii_case("git") => name,
        _ => path,
    };
    let (owner, repo) = path.split_once('/')?;
    if owner.is_empty() || (source == "github" && repo.contains('/')) {
        return None;
    }
    path.split('/')
        .all(|segment| {
            !matches!(segment, "" | "." | "..")
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        })
        .then_some(path)
}

fn matches_webhook(hook: &Value, source: &str, subscription_id: &str, requested: &str) -> bool {
    hook["id"] == subscription_id
        && hook["source_type"] == source
        && hook["collection_mode"] == "webhook"
        && hook["status"] == "active"
        && hook["repository"]
            .as_str()
            .zip(repository(source, requested))
            .is_some_and(|(observed, expected)| match source {
                "github" => observed.eq_ignore_ascii_case(expected),
                "gitlab" => observed == expected,
                _ => false,
            })
}

pub(super) async fn available(context: &BackendToolContext<'_>) -> Result<Vec<Value>, String> {
    let rows = subscriptions(context).await?;
    Ok(webhooks(context.project_id, &rows))
}

async fn subscriptions(context: &BackendToolContext<'_>) -> Result<Vec<Value>, String> {
    let response = project_config::request(context, Method::GET, &["incoming-hooks"], None).await?;
    let Value::Array(rows) = response else {
        return Err("Unexpected project event subscriptions".into());
    };
    Ok(rows)
}

fn webhooks(project_id: &str, rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter_map(|row| webhook(project_id, row))
        .collect()
}

fn webhook(project_id: &str, hook: &Value) -> Option<Value> {
    let source = hook["sourceType"].as_str()?;
    if hook["projectId"] != project_id
        || hook["collectionMode"] != "webhook"
        || hook["status"] != "active"
        || !matches!(source, "github" | "gitlab")
    {
        return None;
    }
    let path = hook["resource"]["path"]
        .as_str()
        .and_then(|path| repository(source, path));
    Some(json!({
        "id":hook["id"].as_str()?, "name":hook["name"].as_str()?,
        "repository":path,
        "source_type":source,"status":"active","collection_mode":"webhook"
    }))
}

pub(super) async fn validate(
    context: &BackendToolContext<'_>,
    body: &Value,
    current: Option<&Value>,
) -> Result<(), String> {
    let old = current.unwrap_or(&Value::Null);
    if body["triggerType"] == "schedule"
        || (body.get("eventConfig").is_none() && body["enabled"] != true)
    {
        return Ok(());
    }
    let Some(event) = body["eventType"]
        .as_str()
        .or_else(|| old["eventType"].as_str())
        .filter(|event| event.starts_with("change_request."))
    else {
        return Ok(());
    };
    let config = body.get("eventConfig").unwrap_or(&old["eventConfig"]);
    // Ordinary PR rules can use any compatible native subscription. The
    // Backend checks ownership, available events and filters in its write.
    if !event::exact(event, config) {
        return Ok(());
    }
    let Some(id) = event::field(config, "subscription_id")
        .as_str()
        .filter(|id| !id.trim().is_empty())
    else {
        return Err("Exact commit checks require a same-project webhook subscription_id".into());
    };
    if event::field(config, "execution_target") != "continue_binding" {
        return Err("Exact commit checks require continue_binding".into());
    }
    let hook = subscriptions(context)
        .await?
        .iter()
        .find(|hook| hook["id"] == id && hook["sourceType"] == "github")
        .and_then(|hook| webhook(context.project_id, hook))
        .ok_or("Choose an active GitHub webhook in the same project")?;
    if config["repositories"].as_array().is_some_and(|paths| {
        !paths.is_empty()
            && !paths
                .iter()
                .filter_map(Value::as_str)
                .any(|path| matches_webhook(&hook, "github", id, path))
    }) {
        return Err("The webhook repository does not match event_config.repositories".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_only_active_same_project_webhooks_without_secrets() {
        let hook = json!({"id":"1","projectId":"42","name":"PR webhook","sourceType":"github",
            "resource":{"path":" /Org/Repo.git/ ","instanceUrl":"https://private.hidden","url":"https://hidden"},
            "status":"active","collectionMode":"webhook","webhookUrl":"hidden","credentialRef":"hidden"});
        let mut rows = vec![hook.clone()];
        for (field, value) in [
            ("projectId", "41"),
            ("sourceType", "generic"),
            ("status", "disabled"),
            ("collectionMode", "poll"),
            ("collectionMode", "hybrid"),
        ] {
            let mut excluded = hook.clone();
            excluded[field] = json!(value);
            rows.push(excluded);
        }
        let result = webhooks("42", &rows);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["id"], "1");
        assert_eq!(result[0]["repository"], "Org/Repo");
        assert!(matches_webhook(&result[0], "github", "1", "org/repo"));
        assert!(!matches_webhook(&result[0], "github", "1", "org/other"));
        assert!(!matches_webhook(&result[0], "github", "2", "org/repo"));
        assert!(!result[0].to_string().contains("hidden"));
        for path in [
            "https://hidden@github.com/org/repo",
            "org/repo?key=hidden",
            "../hidden",
            "org/repo/hidden",
        ] {
            let mut invalid = hook.clone();
            invalid["resource"]["path"] = json!(path);
            let result = webhooks("42", &[invalid]);
            assert!(result[0]["repository"].is_null());
            assert!(!matches_webhook(&result[0], "github", "1", "org/repo"));
        }
        let mut gitlab = hook;
        gitlab["sourceType"] = json!("gitlab");
        gitlab["resource"]["path"] = json!("Org/group/Repo");
        let result = webhooks("42", &[gitlab]);
        assert!(matches_webhook(&result[0], "gitlab", "1", "Org/group/Repo"));
        assert!(!matches_webhook(
            &result[0],
            "gitlab",
            "1",
            "org/group/repo"
        ));
    }

    #[tokio::test]
    async fn resuming_a_rule_requires_a_matching_active_github_webhook_only_for_exact_checks() {
        use axum::{routing::get, Json, Router};

        let app = Router::new().route("/api/v1/cloud-projects/42/incoming-hooks",get(|| async {
            Json(json!([
                {"id":"gh","projectId":"42","name":"Check","collectionMode":"webhook","status":"active","sourceType":"github","resource":{"path":"org/repo"}},
                {"id":"gl","projectId":"42","name":"Alerts","collectionMode":"webhook","status":"active","sourceType":"gitlab","resource":{"path":"org/repo"}},
                {"id":"legacy","projectId":"42","name":"Bound","collectionMode":"hybrid","status":"active","sourceType":"github","resource":{"path":"org/repo"}}
            ]))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let context = BackendToolContext {
            backend_url: &url,
            auth_token: "test",
            project_id: "42",
            grant: None,
            collaboration_dispatcher: None,
            comment_origin: None,
        };
        let mut current = json!({"triggerType":"event","eventType":"change_request.checks_failed",
            "eventConfig":{"execution_target":"create_issue","subscription_id":"legacy","repositories":["/Org/Repo.GIT/"]}});
        let resume = json!({"enabled":true,"version":3});
        validate(&context, &resume, Some(&current)).await.unwrap();
        current["eventConfig"]["execution_target"] = json!("continue_binding");
        validate(&context, &resume, Some(&current)).await.unwrap();
        current["eventConfig"]["require_head_match"] = json!(true);
        for id in ["legacy", "gl", "foreign"] {
            current["eventConfig"]["subscription_id"] = json!(id);
            assert!(validate(&context, &resume, Some(&current)).await.is_err());
        }
        current["eventConfig"]["subscription_id"] = json!("gh");
        validate(&context, &resume, Some(&current)).await.unwrap();
        current["eventConfig"]["repositories"] = json!(["other/repo"]);
        assert!(validate(&context, &resume, Some(&current))
            .await
            .unwrap_err()
            .contains("repository"));
        validate(
            &context,
            &json!({"enabled":false,"version":3}),
            Some(&current),
        )
        .await
        .unwrap();
        server.abort();
    }
}
