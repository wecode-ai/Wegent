// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) async fn available(context: &BackendToolContext<'_>) -> Result<Vec<Value>, String> {
    let response = project_config::request(context, Method::GET, &["incoming-hooks"], None).await?;
    let Value::Array(rows) = response else {
        return Err("Unexpected project event subscriptions".into());
    };
    Ok(webhooks(context.project_id, &rows))
}

fn webhooks(project_id: &str, rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter_map(|hook| {
            let source = hook["sourceType"].as_str()?;
            if hook["projectId"] != project_id
                || hook["collectionMode"] != "webhook"
                || hook["status"] != "active"
                || !matches!(source, "github" | "gitlab")
            {
                return None;
            }
            Some(json!({
                "id":hook["id"].as_str()?, "name":hook["name"].as_str()?,
                "source_type":source,"status":"active","collection_mode":"webhook"
            }))
        })
        .collect()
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
    let Some(id) = config["subscription_id"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
    else {
        return Err("PR events require a same-project webhook subscription_id".into());
    };
    if config["execution_target"] != "continue_binding" {
        return Err("PR follow-up requires continue_binding".into());
    }
    let hooks = available(context).await?;
    let hook = hooks
        .iter()
        .find(|hook| hook["id"] == id)
        .ok_or("Choose an active GitHub or GitLab webhook in the same project")?;
    if hook["source_type"] != "github"
        && (config["require_head_match"] == true
            || matches!(
                event,
                "change_request.review_submitted" | "change_request.checks_completed"
            ))
    {
        return Err("This event requires an active GitHub webhook".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_only_active_same_project_webhooks_without_secrets() {
        let hook = json!({"id":"1","projectId":"42","name":"PR webhook","sourceType":"github",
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
        assert!(!result[0].to_string().contains("hidden"));
    }
}
