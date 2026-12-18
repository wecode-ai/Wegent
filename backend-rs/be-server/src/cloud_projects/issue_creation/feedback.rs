// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A creation event can publish one classified candidate. The source dispatch
//! never receives access to the destination or a credential for its manager.

mod classification;
pub(crate) mod triage;

use super::{
    AppState, Completion, Input, NativeIssue, Value,
    automation::{self, Feedback, Selection},
    bound_workflow, creation_status, issue_statuses, json, repository, role_at_least,
    transaction_outcome,
};
use anyhow::{Result, anyhow};
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService};
use classification::Classification;
use wegent_project_coordination::{
    cloud_projects::project_permission_statement,
    feedback_handoff::{Destination, accepts_candidates, approved},
    loop_tasks::item_response::creation_event_payload,
    project_authority::execution_access_on,
    project_store::LIVE,
};
use wegent_project_scheduler::{AutomationEvent, FeedbackHandoff};
use wegent_storage::s3_signing::hex_sha256;

type Outcome = Completion<(FeedbackHandoff, Option<String>)>;

#[derive(Clone, Copy)]
struct Source<'a> {
    project: &'a str,
    issue: &'a str,
}

fn skip(status: FeedbackHandoff) -> Outcome {
    Completion::Rollback((status, None))
}

pub(crate) async fn handoff_feedback(
    state: &AppState,
    event: &AutomationEvent,
    rule: &str,
    revision: &str,
) -> Result<FeedbackHandoff> {
    if event.source != "wework"
        || event.event_type != "task.created"
        || event.subject_type != "task"
    {
        return Ok(FeedbackHandoff::Unavailable);
    }
    let Some(classification) = Classification::from_tags(&event.payload["tags"]) else {
        return Ok(FeedbackHandoff::Unclassified);
    };
    let (result, next) = transaction_outcome::run(
        &state.mysql,
        async |tx| deliver(state, tx, event, rule, revision, &classification).await,
        || anyhow!("Feedback delivery transaction failed"),
    )
    .await?;
    // Dispatch only after both the candidate and its durable receipt committed.
    if let Some(id) = next {
        super::delivery::submit_event(state, id);
    }
    Ok(result)
}

async fn current_rule(
    tx: &mut MysqlTransactionService,
    project: &str,
    id: &str,
) -> Result<Option<(Json<Value>, i32)>> {
    Ok(tx.fetch_optional(
        format!("SELECT metadata,created_by_user_id FROM loop_items WHERE id=? AND cloud_project_id=? \
            AND resource_type='automation_rule' AND status='enabled' AND {LIVE} FOR SHARE"),
        (id,project),
    ).await?)
}

async fn deliver(
    state: &AppState,
    tx: &mut MysqlTransactionService,
    event: &AutomationEvent,
    rule: &str,
    revision: &str,
    classification: &Classification,
) -> Result<Outcome> {
    let Some((Json(source), _)) = current_rule(tx, &event.project_id, rule).await? else {
        return Ok(skip(FeedbackHandoff::Stale));
    };
    let Some((actor, destination)) = approved(&source, event.project_id.parse()?, rule, revision)
    else {
        return Ok(skip(FeedbackHandoff::Stale));
    };
    let tags: Option<(Option<Json<Value>>,)> = tx.fetch_optional(
        format!("SELECT JSON_EXTRACT(metadata,'$.tags') FROM loop_items WHERE id=? AND cloud_project_id=? \
            AND resource_type='task' AND {LIVE} FOR SHARE"),
        (event.subject_id.as_str(),event.project_id.as_str()),
    ).await?;
    let current = tags.and_then(|(tags,)| tags.and_then(|v| Classification::from_tags(&v.0)));
    if current.as_ref() != Some(classification) {
        return Ok(skip(FeedbackHandoff::Stale));
    }
    let source = Source {
        project: &event.project_id,
        issue: &event.subject_id,
    };
    deliver_candidate(state, tx, source, actor, destination, classification).await
}

async fn deliver_candidate(
    state: &AppState,
    tx: &mut MysqlTransactionService,
    source: Source<'_>,
    actor: i32,
    destination: Destination,
    classification: &Classification,
) -> Result<Outcome> {
    let Some(input) = classification.issue(&destination.automation_id) else {
        return Ok(skip(FeedbackHandoff::Unclassified));
    };
    // Match the project-before-rule lock order of concurrent configuration
    // edits. The same row allocates the native Issue's sequence number.
    let project = repository::lock_project(tx, destination.project_id.parse()?).await?;
    let Some((Json(target), owner)) =
        current_rule(tx, &destination.project_id, &destination.automation_id).await?
    else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    if !accepts_candidates(&target) || !matches_target(&destination, &target, &input) {
        return Ok(skip(FeedbackHandoff::Unavailable));
    }
    let Some(context) = access(tx, source, project, actor, owner).await? else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    let receipt = receipt_id(source, &destination.project_id);
    if automation::already_enqueued(tx, &receipt).await? {
        return Ok(skip(FeedbackHandoff::Delivered));
    }
    create_candidate(state, tx, &input, context, destination, receipt).await
}

fn receipt_id(source: Source<'_>, destination: &str) -> String {
    let key = json!([
        "feedback_handoff",
        source.project,
        source.issue,
        destination
    ]);
    hex_sha256(key.to_string().as_bytes())[..36].to_string()
}

fn matches_target(destination: &Destination, rule: &Value, input: &Input) -> bool {
    // Native creation selects against the provider and later dispatches against
    // the internal hook. A candidate must match at both points.
    let mut event = automation::creation_event(&destination.project_id, "local", input);
    if !event.matches_rule(&destination.automation_id, rule, &Value::Null) {
        return false;
    }
    event.source = "wework".into();
    event.matches_rule(&destination.automation_id, rule, &Value::Null)
}

struct Access {
    actor: i32,
    actor_name: String,
    security: &'static str,
    project: repository::LockedProject,
}

async fn access(
    tx: &mut MysqlTransactionService,
    source: Source<'_>,
    project: repository::LockedProject,
    actor: i32,
    owner: i32,
) -> Result<Option<Access>> {
    let Some(user) = crate::issue_assignment::active_assignee(tx, actor).await? else {
        return Ok(None);
    };
    // CP14: source administration includes visibility of this live native Issue.
    let Some(source) = native_board(tx, source.project, actor, "Maintainer").await? else {
        return Ok(None);
    };
    if bound_workflow(&source["workflow_definition"]) {
        return Ok(None);
    }
    let board = project
        .metadata
        .as_ref()
        .map_or(&Value::Null, |metadata| &metadata.0);
    if !matches!(board["task_provider"].as_str(), None | Some("local"))
        || bound_workflow(&board["workflow_definition"])
        || !allowed(tx, &project.id, actor, "Developer").await?
    {
        return Ok(None);
    }
    let security = if board["default_issue_security"] == "related" {
        "related"
    } else {
        "open"
    };
    let required = if security == "open" {
        "Developer"
    } else {
        "Maintainer"
    };
    if owner != actor && !allowed(tx, &project.id, owner, required).await? {
        return Ok(None);
    }
    Ok(Some(Access {
        actor,
        actor_name: user.user_name,
        security,
        project,
    }))
}

async fn allowed(
    tx: &mut MysqlTransactionService,
    project: &str,
    actor: i32,
    required: &str,
) -> Result<bool> {
    // The destination row is already locked. Resolve only its active parent
    // and the effective role using the same point query as native creation.
    let permission: Option<(Option<i64>, Option<i64>)> = tx
        .fetch_optional(project_permission_statement(actor, project.parse()?), ())
        .await?;
    Ok(matches!(permission, Some((Some(_), Some(priority))) if role_at_least(priority, required)))
}

async fn native_board(
    tx: &mut MysqlTransactionService,
    id: &str,
    actor: i32,
    role: &str,
) -> Result<Option<Value>> {
    match execution_access_on(&mut &mut *tx, id, actor.into()).await {
        Ok(access)
            if role_at_least(access.priority, role)
                && matches!(
                    access.project.metadata.0["task_provider"].as_str(),
                    None | Some("local")
                ) =>
        {
            Ok(Some(access.project.metadata.0))
        }
        Err(error) if error.is::<brz_mysql::MysqlError>() => Err(error),
        _ => Ok(None),
    }
}

async fn create_candidate(
    state: &AppState,
    tx: &mut MysqlTransactionService,
    input: &Input,
    context: Access,
    destination: Destination,
    receipt: String,
) -> Result<Outcome> {
    let actor = context.actor;
    let statuses = issue_statuses(&context.project);
    let Ok((status, bucket)) = creation_status(&statuses, None, false) else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    let draft = NativeIssue {
        project: &context.project,
        actor,
        input,
        security: context.security,
        definition: context
            .project
            .metadata
            .as_ref()
            .and_then(|m| m.0.get("workflow_definition")),
    };
    let Ok((issue, schema, _)) = draft.insert(state, tx, status, bucket).await? else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    repository::record_assignment(
        tx,
        &schema,
        &destination.project_id,
        &issue,
        &context.actor_name,
        false,
        "default",
    )
    .await?;
    let item = crate::issue_assignment::refresh_on(&mut &mut *tx, &issue.id).await?;
    let selection = Selection {
        id: destination.automation_id,
        feedback: Some(Feedback::Receipt(receipt)),
    };
    let next = automation::enqueue(
        tx,
        &destination.project_id,
        actor,
        &issue.id,
        creation_event_payload(&item),
        &selection,
    )
    .await?;
    let next = next.ok_or_else(|| anyhow!("Feedback creation did not persist its receipt"))?;
    Ok(Completion::Commit((FeedbackHandoff::Delivered, Some(next))))
}
