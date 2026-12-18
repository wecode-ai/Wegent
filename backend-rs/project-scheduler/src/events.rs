// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Rule matching and deterministic event-to-run admission.

use anyhow::Result;
use brz_mysql::{Json, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};
use std::borrow::Cow;
use wegent_project_coordination::project_issues;
use wegent_project_polling::sources::CHECKS_COMPLETED;

use super::store::{self, COLUMNS, LIVE, Node, UNSET};
use super::{Scheduler, dispatch};

mod checks;

pub struct AutomationEvent {
    pub event_type: String,
    pub project_id: String,
    pub subject_id: String,
    pub source: String,
    pub actor_user_id: i64,
    pub payload: Value,
    pub subject_type: String,
    pub event_id: String,
    pub subscription_id: String,
}

/// One stable run per event and rule, also used to verify callbacks that
/// arrive while the original dispatcher is still recording its outcome.
pub fn event_run_public_id(event_id: &str, rule: &str) -> String {
    wegent_storage::s3_signing::hex_sha256(format!("automation-event:{event_id}:{rule}").as_bytes())
        [..36]
        .to_owned()
}

fn supported(event_type: &str) -> bool {
    matches!(
        event_type,
        "task.created"
            | "task.tag_added"
            | "task.status_changed"
            | "change_request.checks_failed"
            | CHECKS_COMPLETED
            | "change_request.merge_conflict"
            | "change_request.review_submitted"
            | "change_request.comment_created"
            | "change_request.merged"
            | "document.changed"
    )
}

fn filter(config: &Value, key: &str, value: &Value) -> bool {
    config[key]
        .as_array()
        .is_none_or(|values| values.is_empty() || values.contains(value))
}

fn entered_processing(project: &Value, previous: &str, current: &str) -> bool {
    let board = &project["board_config"];
    let statuses: Vec<_> = match board["statuses"].as_array() {
        Some(values) => values.iter().filter_map(|v| v["id"].as_str()).collect(),
        None => vec!["inbox", "pending", "in_progress", "in_review", "completed"],
    };
    let boundary = board["processing_start_status_id"]
        .as_str()
        .or_else(|| statuses.get(1).copied())
        .or_else(|| statuses.first().copied());
    let index = |value: &str| statuses.iter().position(|status| *status == value);
    match (index(previous), index(current), boundary.and_then(index)) {
        (Some(previous), Some(current), Some(boundary)) => {
            previous < boundary && boundary <= current
        }
        _ => false,
    }
}

pub(super) fn matches(config: &Value, event: &AutomationEvent, project_metadata: &Value) -> bool {
    if !config.is_object() {
        return true;
    }
    if !filter(config, "sources", &json!(event.source))
        || !filter(
            config,
            "target_branches",
            &event.payload["subject"]["base_branch"],
        )
        || !filter(
            config,
            "repositories",
            &event.payload["subject"]["repository"],
        )
    {
        return false;
    }
    if event.event_type == "task.status_changed" {
        let (Some(previous), Some(current)) = (
            event.payload["previous_status"].as_str(),
            event.payload["status"].as_str(),
        ) else {
            return false;
        };
        if previous == current
            || config.get("statuses").is_some_and(|list| {
                !list.is_null()
                    && !list
                        .as_array()
                        .is_some_and(|values| values.contains(&event.payload["status"]))
            })
        {
            return false;
        }
        match config["transition"].as_str() {
            Some("any") => {}
            Some("entered_processing")
                if entered_processing(project_metadata, previous, current) => {}
            _ => return false,
        }
    }
    if !filter(config, "priorities", &event.payload["priority"]) {
        return false;
    }
    let actual = if event.event_type == "task.tag_added" {
        &event.payload["added_tags"]
    } else {
        &event.payload["tags"]
    };
    config["tags"].as_array().is_none_or(|tags| {
        tags.is_empty()
            || actual
                .as_array()
                .is_some_and(|actual| tags.iter().any(|tag| actual.contains(tag)))
    })
}

impl AutomationEvent {
    pub fn matches_rule(&self, id: &str, metadata: &Value, project_metadata: &Value) -> bool {
        let workflow = &self.payload["workflow"];
        if workflow["advancement_policy"] == "ai" && workflow["ai_automation_rule_id"] == id
            || self.event_type == "task.status_changed"
                && self.payload["caused_by_automation_rule_id"] == id
        {
            return false;
        }
        let config = &metadata["event_config"];
        let subscription = &config["subscription_id"];
        metadata["trigger_type"] == "event"
            && metadata["event_type"] == self.event_type
            && (!wegent_python_compat::json_compat::python_truthy(subscription)
                || wegent_python_compat::json_compat::python_str(subscription)
                    == self.subscription_id)
            && matches(config, self, project_metadata)
    }
}

// Let the unique public ID serialize webhook, polling and recovery deliveries.
// Read the winner inside the same transaction, including when another worker inserted it.
async fn admit_event_run(
    tx: &mut impl MysqlTransaction,
    rule: &Node,
    public_id: &str,
    internal: bool,
) -> brz_mysql::MysqlResult<(Node, bool)> {
    let id = store::id();
    let mut values = store::new_run(rule, "event", Utc::now().naive_utc(), Some(public_id));
    values["id"] = json!(id);
    store::insert_once(tx, "automation_run", values).await?;
    let mut run: Node = tx.fetch_one(
        format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='automation_run' AND public_id=? FOR UPDATE"),
        (public_id,),
    ).await?;
    if run.unresolved() {
        tx.execute(
            "UPDATE loop_items SET status='pending',description='',completed_at=?,version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
            (UNSET,run.id.as_str()),
        ).await?;
        run.status = "pending".into();
        run.description.clear();
        run.version += 1;
        return Ok((run, true));
    }
    let dispatch = run.id == id || (internal && run.status == "pending");
    Ok((run, dispatch))
}

pub(super) async fn process(
    state: &Scheduler<'_>,
    event: &AutomationEvent,
    selected: Option<&str>,
    github_webhook: Option<(&Value, &Node)>,
) -> Result<(Vec<Node>, bool)> {
    if !supported(&event.event_type) {
        return Ok((Vec::new(), false));
    }
    let revision = github_webhook.and_then(|(resource, receipt)| {
        checks::Revision::observed(event, resource).map(|revision| (revision, receipt))
    });
    let mut confirmed = None;
    if event.event_type == CHECKS_COMPLETED {
        // Completion rules always require an exact binding. Retain the
        // incoming receipt for a late binding without loading project rules
        // or admitting a run for each unbound suite.
        let Some((observed, receipt)) = &revision else {
            return Ok((Vec::new(), false));
        };
        confirmed = observed.lookup(state, receipt).await?;
        if confirmed.is_none() {
            return Ok((Vec::new(), true));
        }
    }
    let Some(project) = store::get(state.mysql, "project", &event.project_id).await? else {
        return Ok((Vec::new(), false));
    };
    let sql = format!(
        "SELECT {COLUMNS} FROM loop_items WHERE resource_type='automation_rule' AND cloud_project_id=? AND status='enabled' AND {LIVE}"
    );
    let mut rules: Vec<Node> = if let Some(id) = selected {
        state
            .mysql
            .fetch_all(format!("{sql} AND id=?"), (event.project_id.as_str(), id))
            .await?
    } else if event.event_type == CHECKS_COMPLETED {
        state
            .mysql
            .fetch_all(
                format!(
                    "{sql} AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.event_type'))=?
             AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.event_config.subscription_id'))=?"
                ),
                (
                    event.project_id.as_str(),
                    CHECKS_COMPLETED,
                    event.subscription_id.as_str(),
                ),
            )
            .await?
    } else {
        state
            .mysql
            .fetch_all(sql, (event.project_id.as_str(),))
            .await?
    };
    rules.retain(|rule| {
        event.matches_rule(&rule.id, &rule.metadata.0, &project.metadata.0)
            && (!checks::required(rule)
                || revision.is_some() && checks::authorized_route(rule, event))
    });
    if confirmed.is_none()
        && rules.iter().any(checks::required)
        && let Some((observed, receipt)) = &revision
    {
        confirmed = observed.lookup(state, receipt).await?;
    }
    let mut awaiting_binding = false;
    if matches!(
        event.event_type.as_str(),
        "task.created" | "task.tag_added" | "task.status_changed"
    ) && selected.is_none()
        && !rules.is_empty()
    {
        let issue = store::get(state.mysql, "task", &event.subject_id).await?;
        let bound = issue
            .as_ref()
            .filter(|issue| issue.cloud_project_id == event.project_id)
            .and_then(|issue| issue.metadata.0["workflow_automation"]["rule_id"].as_str())
            .unwrap_or("");
        if !bound.is_empty() {
            rules.retain(|rule| rule.id == bound)
        } else if rules.len() > 1 {
            return Ok((Vec::new(), false));
        }
    }
    let mut runs = Vec::new();
    for rule in rules {
        let expected = revision
            .as_ref()
            .filter(|_| checks::required(&rule))
            .map(|(revision, _)| revision);
        if expected.is_some() && confirmed.is_none() {
            awaiting_binding = true;
            continue;
        }
        let event_id = expected.map(|reference| reference.delivery(event));
        let public_id = event_run_public_id(event_id.as_ref().unwrap_or(&event.event_id), &rule.id);
        let (mut run, needs_dispatch) = state
            .mysql
            .with_transaction(async |tx| {
                admit_event_run(tx, &rule, &public_id, event.source == "wework").await
            })
            .await?;
        if needs_dispatch {
            let mut metadata = run.meta();
            let signal = expected.map(|revision| revision.signal(event));
            metadata["event"] = json!({"type":event.event_type,"source":event.source,"event_id":event.event_id,"subscription_id":event.subscription_id,"subject_type":event.subject_type,"subject_id":event.subject_id,"actor_user_id":event.actor_user_id,"payload":signal.as_ref().unwrap_or(&event.payload)});
            if event.payload["execution_config"].is_object() {
                metadata["workflow_execution_config"] = event.payload["execution_config"].clone();
            }
            let target = rule.metadata.0["event_config"]["execution_target"]
                .as_str()
                .unwrap_or(
                    if matches!(
                        event.event_type.as_str(),
                        "task.created" | "task.tag_added" | "task.status_changed"
                    ) {
                        "existing_issue"
                    } else {
                        "continue_binding"
                    },
                );
            let outcome = match target {
                "continue_binding" => {
                    match resolve_binding(state, event, &project, &rule, confirmed.as_ref()).await?
                    {
                        Ok(binding) => {
                            metadata["execution_target"] = json!({"kind":"continue_binding","binding_id":binding.id,"device_id":binding.device_id,"runtime_task_id":binding.task_id});
                            // Local sessions have no backend task. Node decodes NULL
                            // as zero, which is not a valid foreign key on write.
                            state
                                .mysql
                                .execute(
                                    "UPDATE loop_items SET task_id=?,task_title=?,device_id=?,\
                                 backend_task_id=COALESCE(NULLIF(?,0),backend_task_id),\
                                 metadata=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
                                    (
                                        binding.loop_item_id.as_str(),
                                        binding.task_title.as_str(),
                                        binding.device_id.as_str(),
                                        binding.backend_task_id,
                                        Json(metadata.clone()),
                                        run.id.as_str(),
                                    ),
                                )
                                .await?;
                            dispatch::continue_binding(
                                state,
                                &rule,
                                &run,
                                &binding,
                                event,
                                signal.as_ref(),
                            )
                            .await?;
                            None
                        }
                        Err(reason) => Some(Err(reason)),
                    }
                }
                "existing_issue"
                    if matches!(
                        event.event_type.as_str(),
                        "task.created" | "task.tag_added" | "task.status_changed"
                    ) =>
                {
                    // Internal task events carry the Issue snapshot from the creator.
                    // External provider tasks may not have a local task row yet.
                    Some(Ok((
                        event.subject_id.clone(),
                        event.payload["title"]
                            .as_str()
                            .unwrap_or_default()
                            .to_owned(),
                    )))
                }
                "existing_issue" => {
                    let issue = store::get(state.mysql, "task", &event.subject_id).await?;
                    match issue.filter(|issue| issue.cloud_project_id == event.project_id) {
                        Some(issue) => Some(Ok((issue.id, issue.title))),
                        None => Some(Err("Event Issue was not found".into())),
                    }
                }
                "create_issue" => {
                    let title = event.payload["title"]
                        .as_str()
                        .or_else(|| event.payload["subject"]["title"].as_str())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("{}: {}", event.source, event.event_type));
                    let description = event.payload["description"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or(serde_json::to_string_pretty(&event.payload)?);
                    let issue=project_issues::create(&state.issue_store(),&project,rule.created_by_user_id,&title,&description,&["automation",&event.source],&json!({"trigger":"external_event","event_id":event.event_id,"subscription_id":event.subscription_id})).await?;
                    Some(Ok((issue.id, issue.title)))
                }
                _ => Some(Err("Unsupported execution target".into())),
            };
            if let Some(outcome) = outcome {
                match outcome {
                    Ok((task_id, title)) => {
                        metadata["execution_target"] = json!({"kind":target,"task_id":task_id});
                        // Dispatch updates and re-persists the in-memory run document.
                        run.metadata = Json(metadata);
                        state.mysql.execute("UPDATE loop_items SET task_id=?,task_title=?,metadata=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(task_id.as_str(),title.as_str(),run.metadata.clone(),run.id.as_str())).await?;
                        run.task_id = task_id;
                        run.task_title = title;
                        dispatch::run(state, &rule, &run).await?;
                    }
                    Err(reason) => {
                        metadata["execution_target"] = json!({"kind":"skipped","reason":reason});
                        state.mysql.execute("UPDATE loop_items SET status='skipped',description=?,completed_at=UTC_TIMESTAMP(6),metadata=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(reason.as_str(),Json(metadata),run.id.as_str())).await?;
                    }
                }
            }
        }
        if event.source == "wework" || !needs_dispatch {
            runs.push(run)
        } else if let Some(run) = store::get(state.mysql, "automation_run", &run.id).await? {
            runs.push(run)
        }
    }
    Ok((runs, awaiting_binding))
}

async fn resolve_binding<'a>(
    state: &Scheduler<'_>,
    event: &AutomationEvent,
    project: &Node,
    rule: &Node,
    confirmed: Option<&'a checks::Confirmed>,
) -> Result<std::result::Result<Cow<'a, Node>, String>> {
    if checks::required(rule) {
        let Some(current) = confirmed else {
            return Ok(Err("A confirmed webhook revision is required".into()));
        };
        return Ok(if current.authorized(state, project, rule).await {
            Ok(Cow::Borrowed(&current.binding))
        } else {
            Err("Current Issue execution access is required".into())
        });
    }
    let bindings:Vec<Node>=state.mysql.fetch_all(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='execution' AND cloud_project_id=? AND loop_item_id IS NOT NULL AND (unlinked_at IS NULL OR unlinked_at<='1970-01-02') AND {LIVE}"),(event.project_id.as_str(),)).await?;
    let subject = &event.payload["subject"];
    let mut matches: Vec<_> = bindings
        .into_iter()
        .filter(|binding| {
            binding.metadata.0["change_requests"]
                .as_array()
                .is_some_and(|candidates| {
                    candidates
                        .iter()
                        .any(|candidate| binding_matches(subject, candidate))
                })
        })
        .collect();
    Ok(match matches.len() {
        0 => Err("No active task binding was found".into()),
        1 => Ok(Cow::Owned(matches.remove(0))),
        _ => Err("Multiple active task bindings matched the change request".into()),
    })
}

fn binding_matches(subject: &Value, candidate: &Value) -> bool {
    let text = |value: &Value| value.as_str().unwrap_or("").trim().to_owned();
    let normalize = |value: &Value| {
        text(value)
            .trim_matches('/')
            .trim_end_matches(".git")
            .to_lowercase()
    };
    for key in ["provider", "instance_url", "repository"] {
        let observed = if key == "provider" {
            text(&subject[key])
        } else {
            normalize(&subject[key])
        };
        if !observed.is_empty()
            && observed
                != if key == "provider" {
                    text(&candidate[key])
                } else {
                    normalize(&candidate[key])
                }
        {
            return false;
        }
    }
    let number = |value: &Value| {
        value
            .as_i64()
            .or_else(|| value.as_str().and_then(|v| v.parse::<i64>().ok()))
    };
    if let Some(expected) = number(&subject["number"]) {
        return number(&candidate["number"]) == Some(expected);
    }
    for key in ["head_commit", "head_branch"] {
        let expected = text(&subject[key]);
        if !expected.is_empty() {
            return text(&candidate[key]) == expected;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    fn event(kind: &str, payload: Value) -> AutomationEvent {
        AutomationEvent {
            event_type: kind.into(),
            project_id: "p".into(),
            subject_id: "i".into(),
            source: "github".into(),
            actor_user_id: 1,
            payload,
            subject_type: "task".into(),
            event_id: "e".into(),
            subscription_id: "h".into(),
        }
    }
    #[test]
    fn issue_creation_matches_before_and_after_subscription_delivery() {
        let mut created = event("task.created", json!({"priority":"high","tags":["urgent"]}));
        created.subscription_id.clear();
        let mut rule = json!({"event_type":"task.created","trigger_type":"event","event_config":{"tags":["urgent"],"priorities":["high"]}});
        assert!(created.matches_rule("1", &rule, &Value::Null));
        rule["event_config"]["subscription_id"] = json!("h");
        assert!(!created.matches_rule("1", &rule, &Value::Null));
        created.subscription_id = "h".into();
        assert!(created.matches_rule("1", &rule, &Value::Null));
        rule["event_config"]["repositories"] = json!(["repo"]);
        assert!(!created.matches_rule("1", &rule, &Value::Null));
    }
    #[test]
    fn status_rules_follow_the_projects_processing_boundary() {
        let config = json!({"transition":"entered_processing"});
        let metadata = json!({"board_config":{"statuses":[{"id":"new"},{"id":"doing"},{"id":"done"}],"processing_start_status_id":"doing"}});
        assert!(matches(
            &config,
            &event(
                "task.status_changed",
                json!({"previous_status":"new","status":"doing"})
            ),
            &metadata
        ));
        assert!(!matches(
            &config,
            &event(
                "task.status_changed",
                json!({"previous_status":"doing","status":"done"})
            ),
            &metadata
        ));
        assert!(!matches(
            &config,
            &event(
                "task.status_changed",
                json!({"previous_status":"unknown","status":"doing"})
            ),
            &metadata
        ));
    }
    #[test]
    fn tag_added_checks_only_the_new_tags_and_all_other_filters_apply() {
        let config = json!({"sources":["github"],"tags":["go"],"target_branches":["main"]});
        assert!(!matches(
            &config,
            &event(
                "task.tag_added",
                json!({"tags":["go"],"added_tags":["other"],"subject":{"base_branch":"main"}})
            ),
            &json!({})
        ));
        assert!(matches(
            &config,
            &event(
                "task.tag_added",
                json!({"added_tags":["go"],"subject":{"base_branch":"main"}})
            ),
            &json!({})
        ));
    }
}
