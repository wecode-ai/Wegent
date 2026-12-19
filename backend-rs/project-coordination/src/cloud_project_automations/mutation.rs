// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Persist one automation and its optional workflow association while locked.
use super::{
    ApiResult, NaiveDateTime, Rule, Value, dispatch, feedback_handoff, internal_error, invalid,
    json, literal, schedule::next_occurrence, text, triggers, write::Project,
};
use crate::{
    ProjectState,
    auth::UserRow,
    board_snapshot::repository::ProjectRow,
    loop_item_executions::TransactionView,
    loop_node_storage::{LoopNodeSchema, MYSQL_UNSET_DATETIME_SQL, json_literal},
    project_change_requests::rule_route,
    project_store,
};
use brz_mysql::{MysqlTransaction, MysqlTransactionService};
use chrono::Utc;
use std::collections::BTreeMap;

struct Changes<'a> {
    actor: i32,
    title: &'a str,
    description: &'a str,
    enabled: bool,
    due_at: Option<NaiveDateTime>,
    metadata: Value,
}

pub(super) async fn save(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project: i64,
    source: &ProjectRow,
    user: &UserRow,
    input: Value,
    rule: Option<Rule>,
) -> ApiResult<String> {
    let previous = rule.as_ref();
    let old = previous.map(|r| &r.metadata).unwrap_or(&Value::Null);
    let trigger = text(&input["triggerType"])
        .or_else(|| text(&old["trigger_type"]))
        .unwrap_or("schedule");
    let mut event = text(&input["eventType"]).or_else(|| text(&old["event_type"]));
    let mut cron = text(&input["cronExpression"]).or_else(|| text(&old["cron_expression"]));
    let zone = text(&input["timezone"])
        .or_else(|| text(&old["timezone"]))
        .unwrap_or("Asia/Shanghai");
    let workday = input["workdayOnly"]
        .as_bool()
        .or_else(|| old["workday_only"].as_bool())
        .unwrap_or_default();
    let enabled = input["enabled"]
        .as_bool()
        .unwrap_or_else(|| previous.is_none_or(|r| r.enabled));
    if previous.is_some() {
        if trigger != "event" {
            event = None
        }
        if trigger != "schedule" {
            cron = None
        }
        triggers::validate(trigger, event, cron)?;
    }
    let target = dispatch::resolve(tx, state, project, user, &input, old, enabled).await?;
    if previous.is_none() {
        triggers::validate(trigger, event, cron)?;
        if trigger != "event" {
            event = None
        }
        if trigger != "schedule" {
            cron = None
        }
    }
    let mut cfg = triggers::canonical(
        event,
        input
            .get("eventConfig")
            .filter(|v| v.is_object())
            .unwrap_or(&old["event_config"]),
    );
    triggers::validate_config(tx, project, event, &cfg, enabled).await?;
    let mut metadata = old.as_object().cloned().unwrap_or_default();
    let id = previous.map_or_else(project_store::id, |rule| rule.id.clone());
    metadata.remove("feedback_handoff_grant");
    metadata.remove("last_feedback_handoff_status");
    if event != Some("task.created") && input["eventConfig"].get("feedback_handoff").is_none() {
        cfg.as_object_mut().unwrap().remove("feedback_handoff");
    }
    if let Some(destination) = feedback_handoff::destination(event, &mut cfg, old, project)?
        && enabled
    {
        if source.task_provider() != "local" {
            return Err(invalid("Feedback handoff requires a native Issue source"));
        }
        let view = TransactionView::new(tx, &state.mysql);
        feedback_handoff::validate_destination(&view, user.id, &destination).await?;
        metadata.insert(
            "feedback_handoff_grant".into(),
            destination.grant(&id, project, user.id),
        );
    }
    for (k, v) in [
        ("trigger_type", json!(trigger)),
        ("event_type", json!(event)),
        ("event_config", cfg),
        ("cron_expression", json!(cron)),
        ("timezone", json!(zone)),
        ("workday_only", json!(workday)),
    ] {
        metadata.insert(k.into(), v);
    }
    if previous.is_none() {
        metadata.insert("last_run_at".into(), Value::Null);
    }
    metadata.insert("dispatch_target".into(), target);
    let due_at = if enabled && trigger == "schedule" {
        Some(
            next_occurrence(
                cron.unwrap_or_default(),
                zone,
                Utc::now().naive_utc(),
                workday,
            )
            .map_err(|e| invalid(e.to_string()))?,
        )
    } else {
        None
    };
    let mut changed = Changes {
        actor: user.id,
        title: text(&input["name"])
            .or_else(|| previous.map(|r| r.title.as_str()))
            .unwrap_or_default(),
        description: text(&input["prompt"])
            .or_else(|| previous.map(|r| r.description.as_str()))
            .unwrap_or_default(),
        enabled,
        due_at,
        metadata: Value::Object(metadata),
    };
    if let Some(row) = previous {
        triggers::bind_workflow(&mut changed.metadata, &row.id)?;
        update(tx, row, &changed, None).await?;
        Ok(row.id.clone())
    } else {
        insert(tx, project, id, changed).await
    }
}

fn date_sql(value: NaiveDateTime) -> String {
    let fmt = if value.and_utc().timestamp_subsec_micros() == 0 {
        "%Y-%m-%d %H:%M:%S"
    } else {
        "%Y-%m-%d %H:%M:%S%.6f"
    };
    format!("'{}'", value.format(fmt))
}
fn status(enabled: bool) -> &'static str {
    if enabled { "'enabled'" } else { "'disabled'" }
}

async fn insert(
    tx: &mut impl MysqlTransaction,
    project: i64,
    id: String,
    mut values: Changes<'_>,
) -> ApiResult<String> {
    let schema = LoopNodeSchema::load(tx).await.map_err(internal_error)?;
    let mut fields = BTreeMap::from([
        ("id", literal(&id)),
        ("resource_type", "'automation_rule'".into()),
        ("cloud_project_id", format!("'{project}'")),
        // New rules belong to the project, independently of hook deletion.
        // Keep internal and scheduled rules out of the legacy parentless range.
        ("parent_id", format!("'{project}'")),
        ("title", literal(values.title)),
        ("description", literal(values.description)),
        ("status", status(values.enabled).into()),
        ("created_by_user_id", values.actor.to_string()),
        ("updated_by_user_id", values.actor.to_string()),
        ("metadata", json_literal(&values.metadata)),
    ]);
    if let Some(due) = values.due_at {
        fields.insert("due_at", date_sql(due));
    }
    if values.enabled
        && let Some(path) = rule_route(&values.metadata)
    {
        fields.insert("path", literal(&path));
    }
    schema.insert(tx, fields).await.map_err(internal_error)?;
    if triggers::bind_workflow(&mut values.metadata, &id)? {
        tx.execute(
            format!(
                "UPDATE loop_items SET metadata={}, updated_at=now() WHERE loop_items.id = {}",
                json_literal(&values.metadata),
                literal(&id)
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    }
    Ok(id)
}

async fn update(
    tx: &mut impl MysqlTransaction,
    row: &Rule,
    values: &Changes<'_>,
    deleted: Option<NaiveDateTime>,
) -> ApiResult<()> {
    let due = if let Some(due) = values.due_at {
        Some(due)
    } else {
        let schema = LoopNodeSchema::load(tx).await.map_err(internal_error)?;
        (schema.unset("due_at", MYSQL_UNSET_DATETIME_SQL) != "NULL")
            .then(|| chrono::DateTime::from_timestamp(1, 0).unwrap().naive_utc())
    };
    let sql = update_sql(row, values, due, deleted);
    tx.execute(sql, ()).await.map_err(internal_error)?;
    Ok(())
}

fn update_sql(
    row: &Rule,
    values: &Changes<'_>,
    due: Option<NaiveDateTime>,
    deleted: Option<NaiveDateTime>,
) -> String {
    let mut set = Vec::new();
    if row.title != values.title {
        set.push(format!("title={}", literal(values.title)));
    }
    if row.description != values.description {
        set.push(format!("description={}", literal(values.description)));
    }
    if row.updated_by != Some(values.actor) {
        set.push(format!("updated_by_user_id={}", values.actor));
    }
    if row.enabled != values.enabled {
        set.push(format!("status={}", status(values.enabled)));
    }
    let route = rule_route(&values.metadata).filter(|_| values.enabled);
    if deleted.is_none() {
        set.push("parent_id=cloud_project_id".into());
    }
    // A backfilled numeric subscription has a path even though the original
    // metadata still holds a number. Derive the path only from the new rule.
    set.push(format!("path={}", literal(route.as_deref().unwrap_or(""))));
    if row.due_at != due {
        set.push(format!(
            "due_at={}",
            due.map(date_sql).unwrap_or_else(|| "NULL".into())
        ));
    }
    if !row.agent_id.is_empty() && deleted.is_none() {
        set.push("assignee_agent_id=''".into());
    }
    if row.metadata != values.metadata {
        set.push(format!("metadata={}", json_literal(&values.metadata)));
    }
    set.push(format!("version={}", row.version + 1));
    set.push("updated_at=now()".into());
    if let Some(at) = deleted {
        set.push(format!("deleted_at={}", date_sql(at)));
    }
    format!(
        "UPDATE loop_items SET {} WHERE loop_items.id = {}",
        set.join(", "),
        literal(&row.id)
    )
}

pub(super) async fn delete(
    tx: &mut impl MysqlTransaction,
    mut parent: Project,
    rule: Rule,
    actor: i32,
) -> ApiResult<()> {
    let deleted = Utc::now().naive_utc();
    let changes = Changes {
        actor,
        title: &rule.title,
        description: &rule.description,
        enabled: false,
        due_at: None,
        metadata: rule.metadata.clone(),
    };
    let unbind = text(&parent.metadata.0["workflow_automation_id"]) == Some(rule.id.as_str());
    let mut unbind_sql = None;
    if unbind {
        if let Some(fields) = parent.metadata.0.as_object_mut() {
            fields.shift_remove("workflow_automation_id");
        }
        unbind_sql = Some(format!(
            "UPDATE loop_items SET metadata={}, version={}, updated_at=now() WHERE loop_items.id = {}",
            json_literal(&parent.metadata.0),
            parent.version + 1,
            literal(&rule.project_id)
        ));
    }
    // SQLAlchemy flushes updates of one mapper in primary-key order.
    if rule.project_id < rule.id
        && let Some(sql) = unbind_sql.take()
    {
        tx.execute(sql, ()).await.map_err(internal_error)?;
    }
    update(tx, &rule, &changes, Some(deleted)).await?;
    if let Some(sql) = unbind_sql {
        tx.execute(sql, ()).await.map_err(internal_error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saving_repairs_and_clears_legacy_rule_routes() {
        let mut row = Rule {
            id: "rule".into(),
            project_id: "42".into(),
            title: "Checks".into(),
            description: "Continue".into(),
            agent_id: String::new(),
            updated_by: Some(7),
            enabled: true,
            due_at: None,
            version: 1,
            created_at: NaiveDateTime::default(),
            updated_at: NaiveDateTime::default(),
            deleted_at: None,
            metadata: json!({"trigger_type":"event","event_type":"change_request.checks_completed",
                "event_config":{"subscription_id":"hook","execution_target":"continue_binding",
                    "require_head_match":true}}),
        };
        let mut values = Changes {
            actor: 7,
            title: &row.title,
            description: &row.description,
            enabled: true,
            due_at: None,
            metadata: row.metadata.clone(),
        };
        let save = update_sql(&row, &values, None, None);
        assert!(save.contains("path='pr-webhook:check:hook'"));
        values.enabled = false;
        let disable = update_sql(&row, &values, None, None);
        assert!(disable.contains("path=''"));

        row.metadata["event_type"] = json!("change_request.checks_failed");
        row.metadata["event_config"] = json!({"subscription_id":17});
        values.enabled = true;
        values.metadata = json!({"trigger_type":"event","event_type":"task.created"});
        let internal = update_sql(&row, &values, None, None);
        assert!(internal.contains("path=''"));
    }
}
