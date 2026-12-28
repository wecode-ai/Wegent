// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Select before creating an Issue. Persist the event in the Issue transaction.
use super::{FastApiError, Input, StatusCode, Value, json};
use crate::background_jobs::project::AutomationGateway;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use wegent_project_coordination::project_store::{self as store, LIVE, TASK_RULE_PATH};
use wegent_project_scheduler::AutomationEvent;

use wegent_storage::s3_signing::hex_sha256;

impl super::Created {
    pub(super) fn id(&self) -> Result<&str, FastApiError> {
        match self {
            Self::Local(saved) => Ok(&saved.item.id),
            Self::External(value, ..) => value["id"].as_str().ok_or_else(FastApiError::internal),
        }
    }
    pub(super) fn event_payload(&self) -> Value {
        match self {
            Self::Local(saved) => {
                wegent_project_coordination::loop_tasks::item_response::creation_event_payload(
                    &saved.item,
                )
            }
            Self::External(value, ..) => value.clone(),
        }
    }
}

#[derive(Debug, FromMysqlRow)]
struct Candidate {
    id: String,
    subscription_id: Option<String>,
    title: Option<String>,
    description: Option<String>,
    metadata: Option<Json<Value>>,
}

fn choose(
    mut rules: Vec<Candidate>,
    requested: Option<&str>,
) -> Result<Option<Candidate>, FastApiError> {
    if let Some(id) = requested.filter(|id| !id.is_empty()) {
        if let Some(index) = rules.iter().position(|rule| rule.id == id) {
            return Ok(Some(rules.swap_remove(index)));
        }
        return Err(FastApiError::json_body(
            StatusCode::CONFLICT,
            json!({"detail":{
                "code":"automation_selection_stale",
                "message":"The selected automation no longer matches this Issue"
            }}),
        ));
    }
    if rules.len() > 1 {
        let options:Vec<_>=rules.iter().map(|rule|json!({"id":rule.id,"name":rule.title,"description":rule.description.as_deref().unwrap_or_default()})).collect();
        return Err(FastApiError::json_body(
            StatusCode::CONFLICT,
            json!({"detail":{
                "code":"automation_selection_required","message":"Multiple automations match this Issue",
                "candidates":options
            }}),
        ));
    }
    Ok(rules.pop())
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct Selection {
    pub(super) id: String,
    pub(super) subscription_id: Option<String>,
    pub(super) source: String,
    pub(super) feedback: Option<Feedback>,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) enum Feedback {
    Submission,
    SourceRevision(String),
    Receipt(String),
}

/// Select the matching board automation before locking the Issue. The
/// submitter can resolve an ambiguous selection with an explicit rule.
pub(crate) async fn select_edit(
    tx: &mut impl MysqlTransaction,
    event: &AutomationEvent,
    project_metadata: &Value,
    requested: Option<&str>,
) -> MysqlResult<Result<Option<String>, FastApiError>> {
    use brz_mysql::MysqlRow;
    use wegent_backend_persistence::sql_support::quote_sql_literal;
    use wegent_project_coordination::cloud_projects::LOOP_ITEMS_COLUMNS;
    let project = quote_sql_literal(&event.project_id);
    let rows: Vec<MysqlRow> = tx
        .fetch_all(
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items \
            WHERE loop_items.cloud_project_id = {project} AND loop_items.status = 'enabled' \
            AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
            ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
            AND loop_items.resource_type IN ('automation_rule')"
            ),
            (),
        )
        .await?;
    let mut candidates = Vec::new();
    for row in rows {
        let id: String = row.get_required("loop_items_id")?;
        let metadata: Option<Json<Value>> = row.get("loop_items_metadata")?;
        if metadata
            .as_ref()
            .is_some_and(|m| event.matches_rule(&id, &m.0, project_metadata))
        {
            candidates.push(Candidate {
                id,
                subscription_id: None,
                metadata,
                title: row.get("loop_items_title")?,
                description: row.get("loop_items_description")?,
            });
        }
    }
    Ok(choose(candidates, requested).map(|v| v.map(|candidate| candidate.id)))
}

pub(super) async fn select(
    tx: &mut impl MysqlTransaction,
    project_id: i64,
    provider: &str,
    input: &Input,
    workflow_definition: Option<&Value>,
) -> MysqlResult<Result<Option<Selection>, FastApiError>> {
    let requested = input
        .automation_rule_id
        .as_deref()
        .filter(|id| !id.is_empty());
    if input.has_creation_target(workflow_definition) {
        return Ok(choose(Vec::new(), requested).map(|_| None));
    }
    let mut event = creation_event(&project_id.to_string(), provider, input);
    let sql = format!(
        "SELECT id,title,description,metadata,
         (SELECT h.id FROM loop_items h WHERE h.resource_type='incoming_hook'
          AND h.id=JSON_UNQUOTE(JSON_EXTRACT(r.metadata,'$.event_config.subscription_id'))
          AND h.cloud_project_id=r.cloud_project_id AND h.source='wework'
          AND h.status='active' AND {LIVE}) AS subscription_id
         FROM loop_items r WHERE cloud_project_id=?
         AND status='enabled' AND {LIVE} AND resource_type='automation_rule'"
    );
    let mut rules: Vec<Candidate> = if let Some(id) = requested {
        tx.fetch_all(format!("{sql} AND id=?"), (event.project_id.as_str(), id))
            .await?
    } else {
        tx.fetch_all(
            format!("{sql} AND {TASK_RULE_PATH} AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.event_type'))=?"),
            (event.project_id.as_str(), event.event_type.as_str()),
        )
        .await?
    };
    if !rules.is_empty() && !bind_subscription(tx, &mut event).await? {
        return Ok(choose(Vec::new(), requested).map(|_| None));
    }
    rules.retain(|rule| {
        event.subscription_id = rule.subscription_id.clone().unwrap_or_default();
        rule.metadata
            .as_ref()
            .is_some_and(|m| event.matches_rule(&rule.id, &m.0, &Value::Null))
    });
    Ok(choose(rules, requested).map(|selected| {
        selected.map(|rule| {
            let feedback_revision = rule
                .metadata
                .as_ref()
                .filter(|_| provider == "local" && !input.repeated_feedback_tag)
                .and_then(|m| m.0["feedback_handoff_grant"]["revision"].as_str())
                .map(str::to_owned);
            Selection {
                id: rule.id,
                subscription_id: rule.subscription_id,
                source: event.source,
                feedback: feedback_revision.map(Feedback::SourceRevision),
            }
        })
    }))
}

pub(super) fn creation_event(project_id: &str, provider: &str, input: &Input) -> AutomationEvent {
    AutomationEvent {
        project_id: project_id.to_string(),
        event_type: "task.created".into(),
        // Native Issues are delivered by the Wework internal hook. Select
        // against the same source before allocating a number or an event.
        source: if provider == "local" {
            "wework"
        } else {
            provider
        }
        .to_owned(),
        payload: json!({"priority":input.priority.as_str(),"tags":input.tags}),
        subject_id: String::new(),
        subject_type: "task".into(),
        event_id: String::new(),
        subscription_id: String::new(),
        actor_user_id: 0,
    }
}

#[derive(FromMysqlRow)]
pub(crate) struct Hook {
    pub(crate) id: String,
    pub(crate) metadata: Option<Json<Value>>,
    pub(crate) active: i64,
}

// Distinguish a new project from a deliberate opt-out. A new explicit
// subscription supersedes the historical tombstone and has a fresh identity.
fn hook_query() -> String {
    format!(
        "SELECT id,metadata,CASE WHEN status='active' AND {LIVE} THEN 1 ELSE 0 END AS active
         FROM loop_items WHERE resource_type='incoming_hook' AND cloud_project_id=?
         AND source='wework' ORDER BY active DESC,id LIMIT 1"
    )
}

pub(super) async fn bind_subscription(
    tx: &mut impl MysqlTransaction,
    event: &mut AutomationEvent,
) -> MysqlResult<bool> {
    let hook: Option<Hook> = tx
        .fetch_optional(hook_query(), (event.project_id.as_str(),))
        .await?;
    if let Some(hook) = hook {
        event.subscription_id = hook.id;
        return Ok(hook.active == 1);
    }
    Ok(true)
}

pub(crate) async fn internal_hook(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    subscription: Option<&str>,
) -> MysqlResult<Option<Hook>> {
    if let Some(id) = subscription {
        return tx.fetch_optional(
            format!("SELECT id,metadata,1 AS active FROM loop_items WHERE id=? AND cloud_project_id=?
                AND resource_type='incoming_hook' AND source='wework' AND status='active' AND {LIVE} FOR SHARE"),
            (id, project_id),
        ).await;
    }
    let sql = hook_query();
    if let Some(hook) = tx.fetch_optional(sql.as_str(), (project_id,)).await? {
        return Ok(Some(hook));
    }
    create_missing_hook(tx, project_id).await
}

pub(crate) async fn create_missing_hook(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
) -> MysqlResult<Option<Hook>> {
    let sql = hook_query();
    let Some(project) = store::locked(tx, "project", project_id).await? else {
        return Ok(None);
    };
    if let Some(hook) = tx
        .fetch_optional(format!("{sql} FOR UPDATE"), (project_id,))
        .await?
    {
        return Ok(Some(hook));
    }
    let name = project.name.trim();
    let metadata = json!({"schema_version":1,"source_type":"wework","collection_mode":"internal",
        "resource":{"resource_type":"project_space","external_id":project_id,"path":"","instance_url":"","url":null,
            "display_name": if name.is_empty(){project_id}else{name}},
        "health":{"status":"healthy"}});
    let id=store::insert(tx,"incoming_hook",json!({
        "public_id":&hex_sha256(format!("wework-project:{project_id}").as_bytes())[..36],
        "cloud_project_id":project_id,"name":"Wework","status":"active","source":"wework",
        "created_by_user_id":project.created_by_user_id,"updated_by_user_id":project.created_by_user_id,"metadata":metadata
    })).await?;
    Ok(Some(Hook {
        id,
        metadata: Some(Json(metadata)),
        active: 1,
    }))
}

pub(crate) fn public_id(hook: &str, issue: &str) -> String {
    hex_sha256(json!(["task.created", hook, issue]).to_string().as_bytes())[..36].to_string()
}

pub(super) async fn already_enqueued(
    tx: &mut impl MysqlTransaction,
    public: &str,
) -> MysqlResult<bool> {
    let existing: Option<(String,)> = tx.fetch_optional(
        "SELECT id FROM loop_items WHERE resource_type='incoming_event' AND public_id=? LIMIT 1",
        (public,),
    ).await?;
    Ok(existing.is_some())
}

pub(super) async fn enqueue(
    tx: &mut impl MysqlTransaction,
    project: &str,
    actor: i32,
    issue: &str,
    payload: Value,
    selected: &Selection,
) -> MysqlResult<Option<String>> {
    let Some(hook) = internal_hook(tx, project, selected.subscription_id.as_deref()).await? else {
        if selected.subscription_id.is_some() {
            return Ok(None);
        }
        return Err(brz_mysql::MysqlError::InvalidQuery {
            reason: "Missing project for Issue automation".into(),
        });
    };
    if hook.active != 1 {
        return Ok(None);
    }
    let public = match &selected.feedback {
        // A feedback receipt is checked under the destination project lock
        // before allocating an Issue number.
        Some(Feedback::Receipt(id)) => id.clone(),
        _ => {
            let id = public_id(&hook.id, issue);
            if already_enqueued(tx, &id).await? {
                return Ok(None);
            }
            id
        }
    };
    let resource = hook.metadata.as_ref().map(|m| &m.0["resource"]);
    let mut metadata = json!({"schema_version":1,"collection_mode":"internal","attempt_count":0,
        "automation_id":selected.id,"actor_user_id":actor,"payload":payload,
        "normalized_events":[{"event_type":"task.created","resource":resource,"subject":{"type":"task","id":issue}}]});
    if selected.source != "wework" {
        metadata["creation_source"] = json!(selected.source);
    }
    match &selected.feedback {
        Some(Feedback::SourceRevision(revision)) => {
            metadata["feedback_handoff_revision"] = json!(revision)
        }
        // Recovery must also pick up the destination when its wake-up is lost.
        Some(Feedback::Receipt(_) | Feedback::Submission) => {
            metadata["native_dispatch"] = json!(true)
        }
        None => {}
    }
    // A legacy consumer does not know the creation provider or local alias.
    // Ordinary receipts still use the current Python queue for recovery.
    let queue_key = if selected.feedback.is_some() {
        wegent_project_scheduler::ready_event_key(&public)
    } else {
        store::ordinary_event_key(&public)
    };
    let id=store::insert(tx,"incoming_event",json!({
        "public_id":public,"cloud_project_id":project,"parent_id":hook.id,"title":"task.created",
        "storage_prefix":queue_key,
        "source":"wework","status":"queued","created_by_user_id":actor,
        "metadata": metadata
    })).await?;
    Ok(Some(id))
}

pub(super) async fn dispatch(automation: &AutomationGateway, event: Option<String>) {
    if let Some(id) = event
        && let Err(error) = automation.process_issue_automation(&id).await
    {
        tracing::error!(%id,%error,"Issue automation dispatch failed after creation");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn candidates() -> Vec<Candidate> {
        ["1", "2"]
            .map(|id| Candidate {
                id: id.into(),
                subscription_id: None,
                title: Some("Automation".into()),
                description: None,
                metadata: None,
            })
            .into()
    }
    #[test]
    fn ambiguous_selection_requires_an_explicit_matching_rule() {
        let conflict = choose(candidates(), None).unwrap_err();
        assert_eq!(conflict.status(), StatusCode::CONFLICT);
        assert_eq!(
            conflict.body_json()["detail"]["candidates"][1],
            json!({"id":"2","name":"Automation","description":""})
        );
        assert_eq!(
            choose(candidates(), Some("2"))
                .unwrap()
                .map(|rule| rule.id)
                .as_deref(),
            Some("2")
        );
        assert_eq!(
            choose(candidates(), Some("3")).unwrap_err().body_json()["detail"]["code"],
            "automation_selection_stale"
        );
        assert!(choose(vec![], None).unwrap().is_none());
    }

    #[tokio::test]
    #[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS"]
    async fn issue_and_pending_event_commit_together_before_dispatch() -> anyhow::Result<()> {
        use crate::transaction_outcome::{Completion, run};
        crate::migrations::mysql_tests::isolated(async |mysql| {
            mysql.execute("CREATE TABLE loop_items(id VARCHAR(64) PRIMARY KEY,resource_type VARCHAR(30),public_id VARCHAR(36) UNIQUE,cloud_project_id VARCHAR(64),parent_id VARCHAR(64),path VARCHAR(700),title TEXT,description TEXT,source VARCHAR(20),status VARCHAR(32),metadata JSON,deleted_at DATETIME,storage_prefix VARCHAR(255) UNIQUE)",()).await?;
            mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,source,status) VALUES ('hook','incoming_hook','1','wework','active')",()).await?;
            let selected = Selection { id: "rule".into(), subscription_id: None, source: "wework".into(), feedback: Some(Feedback::SourceRevision("first-revision".into())) };
            for commit in [false,true] {
                run(mysql,async |tx| {
                    tx.execute("INSERT INTO loop_items (id,resource_type) VALUES ('42','task')",()).await?;
                    let id=enqueue(tx,"1",7,"42",json!({"title":"first"}),&selected).await?;
                    assert!(id.is_some());
                    Ok::<_,anyhow::Error>(if commit {Completion::Commit(())} else {Completion::Rollback(())})
                },||anyhow::anyhow!("transaction failed")).await?;
                let (count,):(i64,)=mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE resource_type='task' OR status='queued'",()).await?;
                assert_eq!(count, if commit {2} else {0});
            }
            // No immediate dispatch. A later retry with a changed Issue cannot replace the event.
            let retry=mysql.with_transaction(async |tx| enqueue(tx,"1",7,"42",json!({"title":"changed"}),&selected).await).await?;
            assert!(retry.is_none());
            let (payload,):(Json<Value>,)=mysql.fetch_one("SELECT metadata FROM loop_items WHERE status='queued'",()).await?;
            assert_eq!(payload.0["payload"]["title"],"first");
            assert_eq!(payload.0["feedback_handoff_revision"],"first-revision");
            mysql.execute("UPDATE loop_items SET status='disabled',deleted_at=NOW() WHERE id='hook'",()).await?;
            let skipped=mysql.with_transaction(async |tx| enqueue(tx,"1",7,"43",json!({}),&selected).await).await?;
            assert!(skipped.is_none());
            mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,source,status) VALUES ('new','incoming_hook','1','wework','active')",()).await?;
            let restored=mysql.with_transaction(async |tx| enqueue(tx,"1",7,"44",json!({}),&selected).await).await?;
            let (parent,):(String,)=mysql.fetch_one("SELECT parent_id FROM loop_items WHERE id=?", (restored.unwrap(),)).await?;
            assert_eq!(parent,"new");
            // More than one internal subscription can be active. Resolve
            // each rule's own hook and carry the selected identity to commit.
            mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,source,status) VALUES ('other','incoming_hook','1','wework','active')",()).await?;
            for (rule, hook, path) in [("one","new",None), ("two","other",Some("")), ("deleted","hook",None)] {
                let metadata = json!({"trigger_type":"event","event_type":"task.created","event_config":{"subscription_id":hook}});
                mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,metadata,path) VALUES (?,'automation_rule','1','enabled',?,?)", (rule,Json(metadata),path)).await?;
            }
            let mut input = Input::decode(json!({"title":"Next"})).unwrap();
            let ambiguity = mysql.with_transaction(async |tx| select(tx,1,"local",&input,None).await).await?.err().unwrap();
            assert_eq!(ambiguity.body_json()["detail"]["candidates"].as_array().unwrap().len(),2);
            input.automation_rule_id = Some("two".into());
            let routed=mysql.with_transaction(async |tx| {
                let rule=select(tx,1,"local",&input,None).await?.unwrap().unwrap();
                enqueue(tx,"1",7,"45",json!({}),&rule).await
            }).await?.unwrap();
            let (parent,):(String,)=mysql.fetch_one("SELECT parent_id FROM loop_items WHERE id=?", (routed,)).await?;
            assert_eq!(parent,"other");
            Ok(())
        }).await
    }
}
