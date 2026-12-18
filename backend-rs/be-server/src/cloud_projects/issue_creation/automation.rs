// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Select before creating an Issue. Persist the event in the Issue transaction.
use super::{AppState, FastApiError, Input, StatusCode, Value, json};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use wegent_project_coordination::project_store::{self as store, LIVE};
use wegent_project_scheduler::AutomationEvent;

use wegent_storage::s3_signing::hex_sha256;

#[derive(Debug, FromMysqlRow)]
struct Candidate {
    id: String,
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

pub(super) struct Selection {
    pub(super) id: String,
    pub(super) feedback: Option<Feedback>,
}

pub(super) enum Feedback {
    SourceRevision(String),
    Receipt(String),
}

pub(super) async fn select(
    tx: &mut impl MysqlTransaction,
    project_id: i64,
    provider: &str,
    input: &Input,
    has_bound_workflow: bool,
) -> MysqlResult<Result<Option<Selection>, FastApiError>> {
    if input.assignee_user_id.is_some() {
        return Ok(Ok(None));
    }
    let requested = input.automation_rule_id.as_deref();
    if has_bound_workflow {
        return Ok(choose(Vec::new(), requested).map(|_| None));
    }
    let event = creation_event(&project_id.to_string(), provider, input);
    let mut rules:Vec<Candidate>=tx.fetch_all(format!("SELECT id,title,description,metadata FROM loop_items WHERE cloud_project_id=? AND status='enabled' AND {LIVE} AND resource_type='automation_rule'"),(event.project_id.as_str(),)).await?;
    rules.retain(|rule| {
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
                feedback: feedback_revision.map(Feedback::SourceRevision),
            }
        })
    }))
}

pub(super) fn creation_event(project_id: &str, provider: &str, input: &Input) -> AutomationEvent {
    AutomationEvent {
        project_id: project_id.to_string(),
        event_type: "task.created".into(),
        source: provider.to_owned(),
        payload: json!({"priority":input.priority.as_str(),"tags":input.tags}),
        subject_id: String::new(),
        subject_type: "task".into(),
        event_id: String::new(),
        subscription_id: String::new(),
        actor_user_id: 0,
    }
}

#[derive(FromMysqlRow)]
struct Hook {
    id: String,
    metadata: Option<Json<Value>>,
}

async fn internal_hook(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
) -> MysqlResult<Option<Hook>> {
    let sql = format!(
        "SELECT id, metadata FROM loop_items WHERE resource_type='incoming_hook' AND cloud_project_id=? AND source='wework' AND {LIVE} LIMIT 1"
    );
    if let Some(hook) = tx.fetch_optional(sql.as_str(), (project_id,)).await? {
        return Ok(Some(hook));
    }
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
    }))
}

pub(super) fn public_id(hook: &str, issue: &str) -> String {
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
    let Some(hook) = internal_hook(tx, project).await? else {
        return Err(brz_mysql::MysqlError::InvalidQuery {
            reason: "Missing project for Issue automation".into(),
        });
    };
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
    if let Some(Feedback::SourceRevision(revision)) = &selected.feedback {
        metadata["feedback_handoff_revision"] = json!(revision);
    }
    let id=store::insert(tx,"incoming_event",json!({
        "public_id":public,"cloud_project_id":project,"parent_id":hook.id,"title":"task.created",
        "source":"wework","status":"received","created_by_user_id":actor,
        "metadata": metadata
    })).await?;
    Ok(Some(id))
}

pub(super) async fn dispatch(state: &AppState, event: Option<String>) {
    if let Some(id) = event
        && let Err(error) = state.process_issue_automation(&id).await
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
            mysql.execute("CREATE TABLE loop_items(id VARCHAR(64) PRIMARY KEY,resource_type VARCHAR(30),public_id VARCHAR(36) UNIQUE,cloud_project_id VARCHAR(64),parent_id VARCHAR(64),title TEXT,source VARCHAR(20),status VARCHAR(32),metadata JSON,deleted_at DATETIME)",()).await?;
            mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,source) VALUES ('hook','incoming_hook','1','wework')",()).await?;
            let selected = Selection { id: "rule".into(), feedback: Some(Feedback::SourceRevision("first-revision".into())) };
            for commit in [false,true] {
                run(mysql,async |tx| {
                    tx.execute("INSERT INTO loop_items (id,resource_type) VALUES ('42','task')",()).await?;
                    let id=enqueue(tx,"1",7,"42",json!({"title":"first"}),&selected).await?;
                    assert!(id.is_some());
                    Ok::<_,anyhow::Error>(if commit {Completion::Commit(())} else {Completion::Rollback(())})
                },||anyhow::anyhow!("transaction failed")).await?;
                let (count,):(i64,)=mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE resource_type='task' OR status='received'",()).await?;
                assert_eq!(count, if commit {2} else {0});
            }
            // No immediate dispatch. A later retry with a changed Issue cannot replace the event.
            let retry=mysql.with_transaction(async |tx| enqueue(tx,"1",7,"42",json!({"title":"changed"}),&selected).await).await?;
            assert!(retry.is_none());
            let (payload,):(Json<Value>,)=mysql.fetch_one("SELECT metadata FROM loop_items WHERE status='received'",()).await?;
            assert_eq!(payload.0["payload"]["title"],"first");
            assert_eq!(payload.0["feedback_handoff_revision"],"first-revision");
            Ok(())
        }).await
    }
}
