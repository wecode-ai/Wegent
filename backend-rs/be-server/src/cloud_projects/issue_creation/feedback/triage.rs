// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A device may classify only the unlabelled creation it was dispatched to
//! triage. The rule's current, revocable grant controls delivery independently.

use super::{
    Classification, Completion, FeedbackHandoff, Json, LIVE, MysqlTransaction,
    MysqlTransactionService, Outcome, Source, Value, approved, automation, deliver_candidate, json,
    skip, transaction_outcome,
};
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use crate::{
    auth::{AppAuthenticator, bearer_credential},
    background_jobs::{project::runtime_rpc::dispatch_actor, robot::authority},
    http_compat::FastApiError,
};
use anyhow::{Result, anyhow};
use brz_http_server::{AuthFailure, AuthRequest, Authenticator, StatusCode};
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde::Deserialize;
use std::sync::Arc;
use wegent_identity::task_token::verify_mcp_task_token;
use wegent_project_coordination::{
    project_execution::{self, Execution},
    project_store::{self, Node},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    execution_id: i64,
    device_id: String,
    task_id: String,
    area: String,
    symptom: String,
    evidence: String,
}

/// Browser sessions, personal API keys and other task tokens are insufficient,
/// including tokens for a different execution owned by the same user.
pub(crate) struct Principal {
    user_id: i64,
    execution_id: i64,
    device_id: String,
    dispatch_task_id: String,
}

impl Principal {
    pub(crate) fn verify(auth: &crate::config::AuthConfig, token: &str) -> Option<Self> {
        let (claims, _) = verify_mcp_task_token(auth, token).ok()?;
        let binding = &claims["feedback_execution"];
        let user_id = claims["user_id"].as_i64()?;
        let execution_id = binding["execution_id"].as_i64()?;
        let device = binding["device_id"].as_str()?;
        let task = binding["task_id"].as_str()?;
        (claims["task_id"] == 0
            && claims["subtask_id"] == 0
            && user_id > 0
            && execution_id > 0
            && !device.is_empty()
            && !task.is_empty()
            && claims["exp"].as_i64()? > chrono::Utc::now().timestamp()
            && claims
                .get("device_manager_execution_id")
                .is_none_or(|id| *id == execution_id))
        .then(|| Self {
            user_id,
            execution_id,
            device_id: device.to_owned(),
            dispatch_task_id: task.to_owned(),
        })
    }
}

impl Authenticator<Principal> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: AuthRequest<'a>,
    ) -> Result<Principal, AuthFailure> {
        let header = request
            .header("authorization")
            .and_then(|v| std::str::from_utf8(v).ok());
        bearer_credential(header)
            .and_then(|token| Principal::verify(&self.state().auth, token))
            .ok_or_else(|| AuthFailure::invalid_credentials("Bearer"))
    }

    fn api_log_id<'a>(&'a self, principal: &'a Principal) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.user_id)
    }
}

fn rejected(code: StatusCode, status: &str) -> FastApiError {
    FastApiError::json_body(code, json!({"status": status}))
}

#[brz_http_server::post(
    "/api/v1/cloud-projects/:project_id/loop-items/:item_id/feedback-classification"
)]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
pub(crate) async fn classify(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    #[inject(issue_events)] issue_events: &crate::cloud_projects::issue_creation::delivery::Queue<
        String,
    >,
    #[auth] principal: Principal,
    project_id: &str,
    item_id: &str,
    body: Request,
) -> Result<Value, FastApiError> {
    let classification = Classification::from_keys(&body.area, &body.symptom, &body.evidence)
        .ok_or_else(|| rejected(StatusCode::UNPROCESSABLE_ENTITY, "invalid"))?;
    if principal.execution_id != body.execution_id || principal.device_id != body.device_id {
        return Err(rejected(StatusCode::FORBIDDEN, "unavailable"));
    }
    let source = Source {
        project: project_id,
        issue: item_id,
    };
    let (status, event) = transaction_outcome::run_with_options(
        mysql,
        super::automation_write_options(),
        async |tx| {
            submit(
                ResourceLookup {
                    mysql,
                    redis: redis.as_ref(),
                    entity_resolvers: resolvers,
                },
                erp,
                tx,
                source,
                &principal,
                &body,
                &classification,
            )
            .await
        },
        || anyhow!("Feedback classification transaction failed"),
    )
    .await
    .map_err(|_| {
        tracing::error!(
            execution_id = body.execution_id,
            "Feedback classification transaction failed"
        );
        rejected(StatusCode::INTERNAL_SERVER_ERROR, "failed")
    })?;
    if let Some(id) = event {
        super::super::delivery::submit_event(issue_events, id);
    }
    if status == FeedbackHandoff::Delivered {
        Ok(json!({"status": status.status()}))
    } else {
        Err(rejected(StatusCode::CONFLICT, status.status()))
    }
}

async fn submit(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    tx: &mut MysqlTransactionService,
    source: Source<'_>,
    principal: &Principal,
    body: &Request,
    classification: &Classification,
) -> Result<Outcome> {
    let Some((execution, issue)) =
        active_assignment(lookup, tx, source, principal, &body.task_id).await?
    else {
        return Ok(skip(FeedbackHandoff::Unavailable));
    };
    let Some(run) = active_run(tx, &execution).await? else {
        return Ok(skip(FeedbackHandoff::Stale));
    };
    let Some(revision) = original_revision(tx, &run, &issue).await? else {
        return Ok(skip(FeedbackHandoff::Stale));
    };
    // Serialize changes to this source rule's last status against editors and
    // other classified events. Revalidate the original server grant on retries.
    let rule: Option<(Json<Value>,)> = tx.fetch_optional(
        format!("SELECT metadata FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='automation_rule' \
            AND status='enabled' AND created_by_user_id=? AND {LIVE} FOR UPDATE"),
        (run.parent_id.as_str(),source.project,execution.assigner_user_id),
    ).await?;
    let Some((actor, destination)) = rule.and_then(|(metadata,)| {
        approved(
            &metadata.0,
            source.project.parse().ok()?,
            &run.parent_id,
            &revision,
        )
    }) else {
        return Ok(skip(FeedbackHandoff::Stale));
    };
    let keys = json!({"area":body.area,"symptom":body.symptom,"evidence":body.evidence});
    let accepted = run.metadata.0.get("feedback_classification");
    if accepted.is_some_and(|previous| previous != &keys) {
        return Ok(skip(FeedbackHandoff::Stale));
    }
    let outcome = deliver_candidate(
        lookup,
        erp,
        tx,
        source,
        &run.parent_id,
        actor,
        destination,
        classification,
    )
    .await?;
    if let Completion::Commit((FeedbackHandoff::Delivered, _)) = &outcome {
        tx.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.feedback_classification',CAST(? AS JSON),'$.feedback_handoff_status','delivered') WHERE id=?",
            (Json(keys),run.id.as_str())).await?;
        tx.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.last_feedback_handoff_status','delivered') WHERE id=?",
            (run.parent_id.as_str(),)).await?;
    }
    Ok(outcome)
}

async fn active_assignment(
    lookup: ResourceLookup<'_>,
    tx: &mut MysqlTransactionService,
    source: Source<'_>,
    principal: &Principal,
    task_id: &str,
) -> Result<Option<(Execution, Node)>> {
    // Serialize identical callbacks before any consistent reads. In MySQL's
    // repeatable-read mode a waiter must see the winner's committed receipt.
    let row: Option<Execution> = tx.fetch_optional(format!(
        "SELECT {} FROM loop_item_executions WHERE id=? AND cloud_project_id=? AND loop_item_id=? \
        AND status='running' AND lease_expires_at>UTC_TIMESTAMP(6) AND EXISTS \
        (SELECT 1 FROM users WHERE id=? AND is_active=true FOR SHARE) FOR UPDATE",project_execution::COLUMNS),
        (principal.execution_id,source.project,source.issue,principal.user_id),
    ).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let intent = row.intent();
    let context = &intent["origin_context"];
    let actor = dispatch_actor(&row, &intent, row.executor_owner_user_id);
    if actor != principal.user_id
        || row.loop_item_id != source.issue
        || row.cloud_project_id != source.project
        || row.runtime_device_id != principal.device_id
        || row.runtime_task_id != principal.dispatch_task_id
        || row.conversation_id() != task_id
        || !row.owns_automation_run()
        || context["feedback_classification"] != true
        || context["trigger"] != "event"
        || context["run_id"] != row.automation_run_id
        || context["comment_continue_task_id"].is_string()
        || context["comment_trigger_message_id"].is_string()
        || row.agent_id.is_empty()
    {
        return Ok(None);
    }
    let issue: Option<Node> = tx.fetch_optional(format!(
        "SELECT {} FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='task' AND {LIVE} FOR SHARE",
        project_store::COLUMNS), (source.issue,source.project)).await?;
    let Some(issue) = issue else {
        return Ok(None);
    };
    let assigned = match context["dispatch_role"].as_str() {
        Some("executor") => row.agent_id == issue.assignee_agent_id,
        Some("manager") => {
            context["dispatch_kind"] == "collaboration_group"
                && context["manager_agent_id"] == row.agent_id
        }
        _ => false,
    };
    if !assigned || !authority::authorized_on(lookup, tx, &row, &issue).await? {
        return Ok(None);
    }
    Ok(Some((row, issue)))
}

async fn active_run(
    tx: &mut MysqlTransactionService,
    execution: &Execution,
) -> Result<Option<Node>> {
    let context = execution.context();
    let (Some(event_id), Some(rule)) = (
        context["event"]["event_id"].as_str(),
        context["rule_id"].as_str(),
    ) else {
        return Ok(None);
    };
    let public = wegent_project_scheduler::event_run_public_id(event_id, rule);
    let run: Option<Node> = tx.fetch_optional(format!(
        "SELECT {} FROM loop_items WHERE id=? AND cloud_project_id=? AND task_id=? AND resource_type='automation_run' \
         AND public_id=? AND status IN ('queued','running') AND {LIVE} FOR UPDATE",project_store::COLUMNS),
        (execution.automation_run_id.as_str(),execution.cloud_project_id.as_str(),execution.loop_item_id.as_str(),public.as_str()),
    ).await?;
    Ok(run.filter(|run| {
        let metadata = &run.metadata.0;
        run.parent_id == context["rule_id"]
            && metadata["trigger"] == "event"
            && metadata["task_origin"] == "existing_issue"
            && metadata["execution_target"]["kind"] == "existing_issue"
            && metadata["execution_target"]["task_id"] == execution.loop_item_id
            && metadata["event"] == context["event"]
    }))
}

async fn original_revision(
    tx: &mut MysqlTransactionService,
    run: &Node,
    issue: &Node,
) -> Result<Option<String>> {
    let event = &run.metadata.0["event"];
    let Some(hook) = event["subscription_id"]
        .as_str()
        .filter(|id| !id.is_empty())
    else {
        return Ok(None);
    };
    let id = automation::public_id(hook, &issue.id);
    if event["type"] != "task.created"
        || event["source"] != "wework"
        || event["subject_type"] != "task"
        || event["subject_id"] != issue.id
        || event["event_id"] != id
    {
        return Ok(None);
    }
    // The unique, original creation receipt is immutable evidence of the
    // revision. A later edit, a synthesized report or another run cannot opt in.
    let row: Option<(String,Json<Value>)> = tx.fetch_optional(format!(
        "SELECT status,metadata FROM loop_items WHERE public_id=? AND cloud_project_id=? AND parent_id=? \
         AND resource_type='incoming_event' AND source='wework' AND title='task.created' \
         AND (status='processed' OR (status IN ('processing','dispatching') AND due_at>UTC_TIMESTAMP(6))) \
         AND {LIVE} AND EXISTS (SELECT 1 FROM loop_items WHERE id=? AND resource_type='incoming_hook' \
         AND source='wework' AND status='active' AND cloud_project_id=? AND {LIVE}) FOR SHARE"),
        (id.as_str(),issue.cloud_project_id.as_str(),hook,hook,issue.cloud_project_id.as_str())
    ).await?;
    let Some((status, Json(original))) = row else {
        return Ok(None);
    };
    // A fast agent can reply before finish() adds matched_runs. The canonical
    // run key above and the live processing lease replace that check only
    // while the original event is still being dispatched.
    let matched =
        original["matched_runs"] == json!([run.id]) && original["reason"] == "unclassified";
    let dispatching = matches!(status.as_str(), "processing" | "dispatching")
        && original.get("matched_runs").is_none()
        && original.get("reason").is_none()
        && original["processing_started_at"].is_string();
    let payload = &original["payload"];
    let normalized = &original["normalized_events"];
    if original["collection_mode"] != "internal"
        || original["automation_id"] != run.parent_id
        || original["actor_user_id"] != event["actor_user_id"]
        || original["actor_user_id"] != issue.created_by_user_id
        || payload["created_by_user_id"] != issue.created_by_user_id
        || !(matched || dispatching)
        || normalized.as_array().map(Vec::len) != Some(1)
        || normalized[0]["event_type"] != "task.created"
        || normalized[0]["subject"]["type"] != "task"
        || normalized[0]["subject"]["id"] != issue.id
        || payload != &event["payload"]
        || payload["id"] != issue.id
        || payload["cloud_project_id"] != issue.cloud_project_id
        || payload["title"]
            .as_str()
            .is_none_or(|title| title.trim().is_empty())
        || !Classification::unclassified(&payload["tags"])
        || issue.metadata.0.get("tags").map_or_else(
            || payload["tags"] != json!([]),
            |tags| tags != &payload["tags"],
        )
    {
        return Ok(None);
    }
    Ok(original["feedback_handoff_revision"]
        .as_str()
        .map(str::to_owned))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classification_is_rust_owned_and_post_only() {
        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .filter(|route| {
            route.path
                == "/api/v1/cloud-projects/:project_id/loop-items/:item_id/feedback-classification"
        })
        .fold(0, |bits, route| bits | route.methods);
        assert_eq!(registered, 1 << 5);
    }

    #[test]
    fn classifier_cannot_override_tags_or_specify_a_destination_or_free_text() {
        let expected = json!({"area":"assistant","symptom":"failed","evidence":"steps",
            "device_id":"device","task_id":"task","execution_id":123});
        for (key, value) in [
            ("execution_id", json!("123")),
            ("description", json!("private")),
            ("project_id", json!("1002")),
            ("automation_id", json!("rule")),
        ] {
            let mut body = expected.clone();
            body[key] = value;
            assert!(serde_json::from_value::<Request>(body).is_err());
        }
        assert!(Classification::from_keys("assistant", "failed", "private").is_none());
        for tags in [
            json!(["feedback:area:assistant"]),
            json!(["feedback:evidence:log", "feedback:evidence:log"]),
            json!(["feedback:unknown:value"]),
            json!(["automation"]),
            json!(["feedback-candidate"]),
            json!([null]),
            Value::Null,
        ] {
            assert!(!Classification::unclassified(&tags));
        }
    }
}
