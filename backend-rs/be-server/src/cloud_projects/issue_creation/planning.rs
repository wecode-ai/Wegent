// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A planner reserves an unassigned native Issue. Dispatch still needs its own authorization.
use super::*;
use crate::auth::RuntimeAccount;
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_project_coordination::{project_group_access as groups, project_store};
use wegent_project_execution::binding::require_execution_binding_on;
use wegent_protocol::initiative::{InitiativeMode, InitiativePolicy};

const RECEIPT: &str = "coordination_creation";

fn field<'a>(body: &'a Value, name: &str, limit: usize) -> Result<&'a str, FastApiError> {
    body[name]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= limit)
        .ok_or_else(|| invalid("Incomplete project creation command"))
}

fn planned_input(body: &Value) -> Result<Input, FastApiError> {
    let title = field(body, "title", 200)?;
    let description = field(body, "description", 4000)?;
    let acceptance = field(body, "acceptance", 2000)?;
    let mut input = Input::decode(json!({
        "title":title,"description":format!("{description}\n\n{acceptance}"),
        "assignment_pending":true,"require_native_project":true,
    }))?;
    input.planned = true;
    Ok(input)
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/coordinator-bindings/:group_id/issues")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn create_planned_issue(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    #[auth] actor: RuntimeAccount,
    project_id: &str,
    group_id: &str,
    body: Value,
) -> Result<Value, FastApiError> {
    let numeric = parse_project_id(project_id)?;
    let input = planned_input(&body)?;
    let batch = field(&body, "batchId", 64)?;
    let user = i64::from(actor.id);
    let context = json!({"projectId":project_id,"groupId":group_id,"userId":user,
        "generation":body["generation"],"deviceId":body["deviceId"]});
    let key = groups::coordination_key(
        RECEIPT,
        &[project_id, group_id, &input.title.to_lowercase()],
    );
    let (receipt, created) = transaction_outcome::run(
        mysql,
        async |tx| {
            let mut project = repository::lock_project(tx, numeric)
                .await
                .map_err(HttpError::internal)?;
            authorize_creation(tx, &project, actor.id, &context, &body).await?;
            let metadata = &project.metadata.as_ref().ok_or_else(stale)?.0;
            input.check_provider(metadata["task_provider"].as_str())?;
            if let Some(previous) = project_store::locked(tx, RECEIPT, &key)
                .await
                .map_err(HttpError::internal)?
            {
                if previous.created_by_user_id != user {
                    return Err(stale());
                }
                return Ok(Completion::Rollback((previous.metadata.0, false)));
            }
            let security = if metadata["default_issue_security"] == "related" {
                "related"
            } else {
                "open"
            };
            let statuses = issue_statuses(&project);
            let (status, bucket) = creation_status(&statuses, None, false)?;
            if status == "completed" {
                return Err(stale());
            }
            let draft = NativeIssue {
                project: &mut project,
                input: &input,
                actor: actor.id,
                security,
            };
            let (issue, schema, _) = draft
                .insert(
                    ResourceLookup {
                        mysql,
                        redis: redis.as_ref(),
                        entity_resolvers: resolvers,
                    },
                    erp,
                    tx,
                    status,
                    bucket,
                )
                .await
                .map_err(HttpError::internal)??;
            let receipt = json!({"batchId":batch,"issueId":issue.id,"issueVersion":1});
            save_receipt(tx, &schema, &key, actor.id, &receipt)
                .await
                .map_err(HttpError::internal)?;
            Ok(Completion::Commit((receipt, true)))
        },
        FastApiError::internal,
    )
    .await?;
    if created {
        crate::socketio::project_chat_snapshot::publish_committed_item_change(
            mysql,
            redis.as_ref(),
            receipt["issueId"].as_str().unwrap(),
            user,
            "project_coordination_creation",
        )
        .await;
    }
    Ok(receipt)
}

async fn authorize_creation(
    tx: &mut brz_mysql::MysqlTransactionService,
    project: &repository::LockedProject,
    actor: i32,
    context: &Value,
    body: &Value,
) -> Result<(), FastApiError> {
    let user = i64::from(actor);
    let numeric = parse_project_id(&project.id)?;
    let permission = project_priority_on(&mut &mut *tx, numeric, actor)
        .await
        .map_err(HttpError::internal)?;
    if !permission.is_some_and(|p| role_at_least(p, "Developer")) {
        return Err(FastApiError::forbidden(
            "Project execution permission is required",
        ));
    }
    let group_id = field(context, "groupId", 64)?;
    let metadata = &project.metadata.as_ref().ok_or_else(stale)?.0;
    let binding = &metadata["projectCoordination"][group_id];
    if project.version != body["projectVersion"]
        || !crate::project_coordination::binding_matches(binding, context, user)
        || !InitiativePolicy::parse(&binding["initiative"])
            .is_ok_and(|p| p.mode == InitiativeMode::Autonomous && p.allow_create_issue)
    {
        return Err(stale());
    }
    require_execution_binding_on(
        &mut &mut *tx,
        &project.id,
        user,
        &json!({"project_coordination":context}),
    )
    .await
    .map_err(|_| FastApiError::forbidden("Project coordination is unavailable"))?;
    // Participant access can change without advancing the group version.
    let group = groups::authorize_on(&mut &mut *tx, &project.id, group_id, user)
        .await
        .map_err(|_| FastApiError::forbidden("Project group unavailable"))?;
    if group["leader"]["kind"] != "agent" || group["version"] != body["groupVersion"] {
        return Err(stale());
    }
    lock_group_version(tx, &group).await
}

async fn lock_group_version(
    tx: &mut brz_mysql::MysqlTransactionService,
    group: &Value,
) -> Result<(), FastApiError> {
    let owner = group["owner_id"].as_i64().ok_or_else(stale)?;
    let namespace = match group["owner_type"].as_str() {
        Some("project") => format!("projects/{owner}"),
        Some("workspace") => format!("workspaces/{owner}"),
        _ => return Err(stale()),
    };
    let id = group["id"].as_i64().ok_or_else(stale)?;
    let author = group["created_by_user_id"].as_i64().ok_or_else(stale)?;
    let name = group["name"].as_str().ok_or_else(stale)?;
    let version:Option<MysqlRow>=tx.fetch_optional(
        "SELECT COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.status.version')) AS SIGNED),1) AS version
         FROM kinds WHERE id=? AND namespace=? AND name=? AND user_id=? AND kind='CollaborationGroup'
         AND is_active=true FOR UPDATE",(id,namespace.as_str(),name,author)
    ).await.map_err(HttpError::internal)?;
    if version
        .map(|row| row.get_required::<i64>("version"))
        .transpose()
        .map_err(HttpError::internal)?
        != group["version"].as_i64()
    {
        return Err(stale());
    }
    Ok(())
}

fn stale() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Project coordination changed before Issue creation",
    )
}

async fn save_receipt(
    tx: &mut impl MysqlTransaction,
    schema: &LoopNodeSchema,
    key: &str,
    actor: i32,
    receipt: &Value,
) -> brz_mysql::MysqlResult<()> {
    use crate::issue_write_schema::json_literal;
    use wegent_backend_persistence::sql_support::quote_sql_literal as q;
    schema
        .insert(
            tx,
            std::collections::BTreeMap::from([
                ("id", q(key)),
                ("resource_type", q(RECEIPT)),
                ("created_by_user_id", actor.to_string()),
                ("metadata", json_literal(receipt)),
            ]),
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn planned_issue_post_is_registered_and_cannot_take_an_assignee_from_model_text() {
        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .any(|route| {
            route.path == "/api/v1/cloud-projects/:project_id/coordinator-bindings/:group_id/issues"
                && route.methods & (1 << 5) != 0
        });
        assert!(registered);
        let body = json!({"title":"Assessment","description":"measure","acceptance":"document",
            "assignee_user_id":4,"assignee_agent_id":"agent","planned":true});
        assert!(
            !Input::decode(json!({"title":"Board","planned":true}))
                .unwrap()
                .planned
        );
        let input = planned_input(&body).unwrap();
        assert!(input.planned && input.assignment_pending && input.require_native_project);
        assert!(!input.is_local_human_assignment());
        assert!(input.assignee_user_id.is_none() && input.assignee_agent_id.is_none());
    }
}
