// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Rule validation and event-target normalization shared by creation and updates.
use super::{
    ApiResult, FastApiError, Value, datetime_is_unset, internal_error, invalid, json, literal,
    schedule::next_occurrence, text,
};
use crate::cloud_projects::metadata_board_statuses;
use crate::project_change_requests::{
    CHECKS_COMPLETED, CHECKS_FAILED, CONFLICT, repository_matches,
};
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use std::collections::HashSet;
use wegent_python_compat::json_compat::{python_str, python_truthy};

pub(super) fn validate(kind: &str, event: Option<&str>, expr: Option<&str>) -> ApiResult<()> {
    match kind {
        "schedule" => {
            let expr = expr
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid("cron_expression is required for schedule trigger"))?;
            next_occurrence(expr, "UTC", Utc::now().naive_utc(), false)
                .map_err(|e| invalid(e.to_string()))?;
        }
        "event" if event.is_some() => (),
        "manual" | "workflow" if event.is_none() && expr.is_none() => (),
        _ => return Err(invalid("Unsupported automation trigger")),
    }
    Ok(())
}

pub(super) fn canonical(event: Option<&str>, config: &Value) -> Value {
    let mut cfg = config.as_object().cloned().unwrap_or_default();
    if event == Some("task.status_changed") {
        let transition = if cfg.contains_key("statuses") {
            "any"
        } else {
            "entered_processing"
        };
        cfg.entry("transition").or_insert(json!(transition));
    } else {
        cfg.shift_remove("statuses");
        cfg.shift_remove("transition");
    }
    if let Some(event) = event {
        if !event.starts_with("task.")
            && let Some(subscription) = cfg.get_mut("subscription_id").filter(|v| v.is_number())
        {
            *subscription = json!(python_str(subscription));
        }
        if event.starts_with("task.") {
            cfg.insert("execution_target".into(), json!("existing_issue"));
        } else if event == CHECKS_COMPLETED {
            cfg.insert("require_head_match".into(), json!(true));
            cfg.entry("execution_target")
                .or_insert(json!("continue_binding"));
        } else if !cfg.get("execution_target").is_some_and(python_truthy) {
            cfg.insert("execution_target".into(), json!("create_issue"));
        }
    }
    Value::Object(cfg)
}

pub(super) async fn validate_config(
    tx: &mut impl MysqlTransaction,
    project: i64,
    event: Option<&str>,
    cfg: &Value,
    enabled: bool,
) -> ApiResult<()> {
    if let Some(apps) = cfg.get("excluded_check_apps") {
        let apps = apps
            .as_array()
            .filter(|apps| {
                apps.iter()
                    .all(|app| app.as_str().is_some_and(|s| !s.trim().is_empty()))
            })
            .ok_or_else(|| {
                invalid("excluded_check_apps must be a list of non-empty GitHub app slugs")
            })?;
        if !apps.is_empty() && !matches!(event, Some(CHECKS_COMPLETED | CHECKS_FAILED)) {
            return Err(invalid(
                "excluded_check_apps only applies to GitHub check events",
            ));
        }
    }
    let Some(event) = event else { return Ok(()) };
    let target = text(&cfg["execution_target"]).unwrap_or_default();
    if !matches!(
        target,
        "create_issue" | "existing_issue" | "continue_binding"
    ) {
        return Err(invalid(
            "Event automation requires a supported execution_target",
        ));
    }
    match event {
        "task.created" | "task.tag_added" => Ok(()),
        "task.status_changed" => check_statuses(tx, project, cfg, enabled).await,
        _ => check_subscription(tx, project, event, cfg, target, enabled).await,
    }
}

async fn check_statuses(
    tx: &mut impl MysqlTransaction,
    project: i64,
    cfg: &Value,
    enabled: bool,
) -> ApiResult<()> {
    if !matches!(text(&cfg["transition"]), Some("entered_processing" | "any")) {
        return Err(invalid("Unsupported status automation transition"));
    }
    let Some(raw) = cfg.get("statuses") else {
        return Ok(());
    };
    let statuses = raw
        .as_array()
        .filter(|s| !s.is_empty() && s.iter().all(|v| text(v).is_some()))
        .ok_or_else(|| {
            invalid("Status automation requires a non-empty list of board status IDs")
        })?;
    if !enabled {
        return Ok(());
    }
    let row = super::write::project_row(tx, project, false).await?;
    let statuses_on_board =
        metadata_board_statuses(row.metadata.0.as_object().unwrap_or(&Default::default()));
    let available: HashSet<_> = statuses_on_board.into_iter().map(|(id, _)| id).collect();
    if statuses
        .iter()
        .any(|s| !available.contains(s.as_str().unwrap_or_default()))
    {
        return Err(invalid(
            "Status automation references an unknown board status",
        ));
    }
    Ok(())
}

async fn check_subscription(
    tx: &mut impl MysqlTransaction,
    project: i64,
    event: &str,
    cfg: &Value,
    target: &str,
    enabled: bool,
) -> ApiResult<()> {
    let id = cfg
        .get("subscription_id")
        .filter(|v| python_truthy(v))
        .map(python_str)
        .ok_or_else(|| invalid("External event automation requires subscription_id"))?;
    let lookup:Option<MysqlRow>=tx.fetch_optional(format!("SELECT cloud_project_id AS loop_items_cloud_project_id, deleted_at AS loop_items_deleted_at, metadata AS loop_items_metadata, source AS loop_items_source, status AS hook_status FROM loop_items WHERE loop_items.id = {} AND loop_items.resource_type IN ('incoming_hook')",literal(&id)),()).await.map_err(internal_error)?;
    let unavailable = || invalid("Event subscription is unavailable");
    let row = lookup.ok_or_else(unavailable)?;
    if row
        .get::<String>("loop_items_cloud_project_id")
        .map_err(internal_error)?
        .as_deref()
        != Some(&project.to_string())
        || row
            .get::<NaiveDateTime>("loop_items_deleted_at")
            .map_err(internal_error)?
            .is_some_and(|d| !datetime_is_unset(d))
    {
        return Err(unavailable());
    }
    let metadata = row
        .get::<Json<Value>>("loop_items_metadata")
        .map_err(internal_error)?
        .map(|j| j.0)
        .unwrap_or_default();
    let source = row
        .get::<String>("loop_items_source")
        .map_err(internal_error)?
        .unwrap_or_default();
    let source = text(&metadata["source_type"]).unwrap_or(&source);
    if event.starts_with("change_request.") {
        validate_filters(cfg, source, &metadata["resource"])?;
    }
    if requires_exact_head(event, cfg, target, source, &metadata)?
        && enabled
        && row
            .get::<String>("hook_status")
            .map_err(internal_error)?
            .as_deref()
            != Some("active")
    {
        return Err(unavailable());
    }
    let supported = match source {
        "github" => event.starts_with("change_request."),
        "gitlab" => {
            event.starts_with("change_request.") && event != "change_request.review_submitted"
        }
        "generic" => event == "document.changed",
        _ => false,
    };
    if !supported {
        return Err(invalid(format!("{source} does not support {event}")));
    }
    if target != "create_issue" && !(target == "continue_binding" && source != "generic") {
        return Err(invalid(format!(
            "{source} does not support execution target {target}"
        )));
    }
    Ok(())
}

/// An empty filter has no effect. An empty set of observed values can only
/// satisfy an absent or explicitly cleared filter.
pub(super) fn matches_any(filter: &Value, observed: &[&str]) -> bool {
    let Some(values) = filter.as_array() else {
        return filter.is_null();
    };
    values.is_empty()
        || observed
            .iter()
            .any(|item| values.iter().any(|value| value == *item))
}

fn validate_filters(cfg: &Value, source: &str, resource: &Value) -> ApiResult<()> {
    for key in ["priorities", "tags"] {
        if !matches_any(&cfg[key], &[]) {
            return Err(invalid(format!(
                "Change request events do not carry {key}. Clear {key} with []"
            )));
        }
    }
    if !matches_any(&cfg["sources"], &[source]) {
        return Err(invalid(
            "The subscription provider is not included in sources",
        ));
    }
    if source != "github"
        && cfg["excluded_check_apps"]
            .as_array()
            .is_some_and(|apps| !apps.is_empty())
    {
        return Err(invalid(
            "excluded_check_apps requires a GitHub subscription",
        ));
    }
    if let Some(filter) = cfg.get("repositories").filter(|v| !v.is_null()) {
        if !filter.as_array().is_some_and(|paths| {
            paths
                .iter()
                .all(|path| path.as_str().is_some_and(|s| !s.trim().is_empty()))
        }) {
            return Err(invalid("repositories must be a list of non-empty paths"));
        }
        if !repository_matches(source, filter, &resource["path"]) {
            return Err(invalid(
                "The subscription repository is not included in repositories",
            ));
        }
    }
    Ok(())
}

fn requires_exact_head(
    event: &str,
    cfg: &Value,
    target: &str,
    source: &str,
    subscription: &Value,
) -> ApiResult<bool> {
    if cfg
        .get("require_head_match")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(invalid("require_head_match must be a boolean"));
    }
    if event != CHECKS_COMPLETED && cfg["require_head_match"] != true {
        return Ok(false);
    }
    if !matches!(event, CHECKS_COMPLETED | CHECKS_FAILED | CONFLICT)
        || source != "github"
        || subscription["collection_mode"] != "webhook"
        || target != "continue_binding"
    {
        return Err(invalid(
            "Exact change request checks require a GitHub webhook and continue_binding",
        ));
    }
    Ok(true)
}

pub(super) fn bind_workflow(meta: &mut Value, id: &str) -> ApiResult<bool> {
    let Some(def) = meta["event_config"]
        .get_mut("runtime_workflow_definition")
        .filter(|v| !v.is_null())
    else {
        return Ok(false);
    };
    if !def.is_object() {
        return Err(invalid("Automation workflow definition must be an object"));
    }
    let bind = def["advancement_policy"] == "ai" && !python_truthy(&def["ai_automation_rule_id"]);
    if bind {
        def["ai_automation_rule_id"] = json!(id);
    }
    crate::cloud_projects::update::workflow_definition_value(def).map_err(|e: FastApiError| {
        invalid(format!(
            "自动化流程配置无效：{}",
            e.detail_message().unwrap_or("Invalid workflow definition")
        ))
    })?;
    Ok(bind)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn subscribed_repository_must_match_an_explicit_filter() {
        let resource = json!({"path":"Acme/App.git","instance_url":"https://git.example"});
        let cfg = json!({"repositories":["/ACME/app.GIT/"],"excluded_check_apps":["review-bot"]});
        assert!(validate_filters(&cfg, "github", &resource).is_ok());
        assert!(validate_filters(&cfg, "gitlab", &resource).is_err());
        assert!(validate_filters(&cfg, "github", &json!({"path":"acme/other"})).is_err());
        assert!(validate_filters(&json!({}), "github", &resource).is_ok());
        for field in ["priorities", "tags"] {
            assert!(validate_filters(&json!({field:["high"]}), "github", &resource).is_err());
            assert!(validate_filters(&json!({field:[]}), "github", &resource).is_ok());
        }
        assert!(validate_filters(&json!({"sources":["gitlab"]}), "github", &resource).is_err());
        assert!(
            validate_filters(&json!({"sources":["gitlab","github"]}), "github", &resource).is_ok()
        );
        assert!(
            validate_filters(&json!({"repositories":"Acme/App"}), "github", &resource).is_err()
        );
    }
    #[test]
    fn check_completions_can_only_resume_a_bound_github_webhook_revision() {
        let cfg = canonical(Some(CHECKS_COMPLETED), &json!({"require_head_match":false}));
        assert_eq!(cfg["require_head_match"], true);
        assert_eq!(cfg["execution_target"], "continue_binding");
        let subscription = json!({"collection_mode":"webhook"});
        for event in [
            CHECKS_COMPLETED,
            "change_request.checks_failed",
            "change_request.merge_conflict",
        ] {
            let allowed = |source, target, subscription: &Value| {
                requires_exact_head(event, &cfg, target, source, subscription)
            };
            assert!(allowed("github", "continue_binding", &subscription).unwrap());
            assert!(allowed("gitlab", "continue_binding", &subscription).is_err());
            assert!(allowed("github", "create_issue", &subscription).is_err());
            assert!(
                allowed(
                    "github",
                    "continue_binding",
                    &json!({"collection_mode":"hybrid"})
                )
                .is_err()
            );
        }
        assert!(
            !requires_exact_head(
                "change_request.checks_failed",
                &json!({}),
                "create_issue",
                "gitlab",
                &subscription
            )
            .unwrap()
        );
    }

    #[test]
    fn task_event_normalization_preserves_extension_keys() {
        assert_eq!(
            canonical(Some("document.changed"), &json!({"execution_target":123}))["execution_target"],
            123
        );
        let cfg = canonical(
            Some("task.status_changed"),
            &json!({"executionTarget":"existing_issue","statuses":["in_progress"]}),
        );
        assert_eq!(
            cfg,
            json!({"executionTarget":"existing_issue","statuses":["in_progress"],"execution_target":"existing_issue","transition":"any"})
        );
        assert_eq!(
            canonical(Some("task.created"), &cfg),
            json!({"executionTarget":"existing_issue","execution_target":"existing_issue"})
        );
        assert_eq!(
            canonical(Some("document.changed"), &json!({}))["execution_target"],
            "create_issue"
        );
    }
}
