// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A creation event can publish one classified candidate. The source dispatch
//! never receives access to the destination or a credential for its manager.

mod classification;
pub(crate) mod triage;

use super::{
    Completion, Input, NativeIssue, Value,
    automation::{self, Feedback, Selection},
    creation_status, issue_statuses, json, repository, role_at_least, transaction_outcome,
};
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use anyhow::{Result, anyhow};
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService};
use classification::Classification;
use std::sync::Arc;
use wegent_project_coordination::{
    cloud_projects::project_permission_statement,
    feedback_handoff::{Destination, accepts_board, accepts_candidates, approved},
    loop_tasks::item_response::creation_event_payload,
    project_authority::execution_access_on,
    project_store::{LIVE, automation_write_options},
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
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue_events: &crate::cloud_projects::issue_creation::delivery::Queue<String>,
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
    let (result, next) = transaction_outcome::run_with_options(
        lookup.mysql,
        automation_write_options(),
        async |tx| deliver(lookup, erp, tx, event, rule, revision, &classification).await,
        || anyhow!("Feedback delivery transaction failed"),
    )
    .await?;
    // Dispatch only after both the candidate and its durable receipt committed.
    if let Some(id) = next {
        super::delivery::submit_event(issue_events, id);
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
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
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
    // The subscription can be revoked after a worker claims the receipt.
    // Fence it through commit, including the automatic classification path.
    let hook: Option<(String,)> = tx.fetch_optional(
        format!("SELECT id FROM loop_items WHERE id=? AND cloud_project_id=? \
            AND resource_type='incoming_hook' AND source='wework' AND status='active' AND {LIVE} FOR SHARE"),
        (event.subscription_id.as_str(), event.project_id.as_str()),
    ).await?;
    if hook.is_none() {
        return Ok(skip(FeedbackHandoff::Unavailable));
    }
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
    deliver_candidate(
        lookup,
        erp,
        tx,
        source,
        rule,
        actor,
        destination,
        classification,
    )
    .await
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn deliver_candidate(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    tx: &mut MysqlTransactionService,
    source: Source<'_>,
    source_rule: &str,
    actor: i32,
    destination: Destination,
    classification: &Classification,
) -> Result<Outcome> {
    let Some(input) = destination
        .classification_profile()
        .and_then(|profile| classification.issue(profile, &destination.automation_id))
    else {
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
    let mut event = automation::creation_event(&destination.project_id, "local", &input);
    if !accepts_candidates(&target)
        || !automation::bind_subscription(tx, &mut event).await?
        || !event.matches_rule(&destination.automation_id, &target, &Value::Null)
    {
        return Ok(skip(FeedbackHandoff::Unavailable));
    }
    let Some(context) = access(
        tx,
        source,
        source_rule,
        project,
        &destination.automation_id,
        actor,
        owner,
    )
    .await?
    else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    let receipt = receipt_id(source, &destination.project_id);
    if automation::already_enqueued(tx, &receipt).await? {
        return Ok(skip(FeedbackHandoff::Delivered));
    }
    create_candidate(lookup, erp, tx, &input, context, destination, receipt).await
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

struct Access {
    actor: i32,
    actor_name: String,
    security: &'static str,
    project: repository::LockedProject,
}

async fn access(
    tx: &mut MysqlTransactionService,
    source: Source<'_>,
    source_rule: &str,
    project: repository::LockedProject,
    target_rule: &str,
    actor: i32,
    owner: i32,
) -> Result<Option<Access>> {
    let Some(user) = crate::issue_assignment::active_assignee(tx, actor).await? else {
        return Ok(None);
    };
    // CP14: source administration includes visibility of this live native Issue.
    if !source_authorized(tx, source.project, actor, source_rule).await? {
        return Ok(None);
    }
    let board = project
        .metadata
        .as_ref()
        .map_or(&Value::Null, |metadata| &metadata.0);
    if !accepts_board(board, target_rule) || !allowed(tx, &project.id, actor, "Developer").await? {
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

async fn source_authorized(
    tx: &mut MysqlTransactionService,
    id: &str,
    actor: i32,
    rule: &str,
) -> Result<bool> {
    match execution_access_on(&mut &mut *tx, id, actor.into()).await {
        Ok(access) => Ok(role_at_least(access.priority, "Maintainer")
            && accepts_board(&access.project.metadata.0, rule)),
        Err(error) if error.is::<brz_mysql::MysqlError>() => Err(error),
        _ => Ok(false),
    }
}

async fn create_candidate(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    tx: &mut MysqlTransactionService,
    input: &Input,
    mut context: Access,
    destination: Destination,
    receipt: String,
) -> Result<Outcome> {
    let actor = context.actor;
    let statuses = issue_statuses(&context.project);
    let Ok((status, bucket)) = creation_status(&statuses, None, false) else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    let draft = NativeIssue {
        project: &mut context.project,
        actor,
        input,
        security: context.security,
    };
    let Ok((issue, schema, _)) = draft.insert(lookup, erp, tx, status, bucket).await? else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    let (_, item) = repository::record_assignment(
        tx,
        &schema,
        &destination.project_id,
        &issue,
        &context.actor_name,
        false,
        "default",
    )
    .await?;
    let selection = Selection {
        id: destination.automation_id,
        subscription_id: None,
        source: "wework".into(),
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
    let Some(next) = next else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    Ok(Completion::Commit((FeedbackHandoff::Delivered, Some(next))))
}
