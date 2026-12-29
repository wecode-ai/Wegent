// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Automation writes share the authentication session and lock project before rule.
use super::{
    ApiResult, FastApiError, RECENT_RUNS, RULE_COLUMNS, Rule, StatusCode, Value,
    cloud_project_not_found, datetime_is_unset, input, internal_error, json, literal, mutation,
    parse_project_id, require_role, rule_view,
};
use crate::{
    ProjectState,
    auth::{TransactionSessionUser, session_auth_error, session_user_in_transaction},
    loop_item_executions::TransactionView,
};
use brz_http_server::Response;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction, RequestMysql};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

enum Operation<'a> {
    Create(Value),
    Patch(&'a str, Value),
    Delete(&'a str),
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/automations", group = project_coordination)]
async fn create_automation(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> ApiResult<Response> {
    mutate(
        state,
        &mysql,
        project_id,
        principal,
        Operation::Create(body),
    )
    .await
}

#[brz_http_server::patch("/api/v1/cloud-projects/:project_id/automations/:automation_id", group = project_coordination)]
async fn update_automation(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    automation_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> ApiResult<Response> {
    mutate(
        state,
        &mysql,
        project_id,
        principal,
        Operation::Patch(automation_id, body),
    )
    .await
}

#[brz_http_server::delete("/api/v1/cloud-projects/:project_id/automations/:automation_id", group = project_coordination)]
async fn delete_automation(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    automation_id: &str,
    #[auth] principal: TransactionSessionUser,
) -> ApiResult<Response> {
    mutate(
        state,
        &mysql,
        project_id,
        principal,
        Operation::Delete(automation_id),
    )
    .await
}

#[derive(FromMysqlRow)]
pub(super) struct Project {
    #[mysql(rename = "loop_items_version")]
    pub version: i64,
    #[mysql(rename = "loop_items_metadata")]
    pub metadata: Json<Value>,
}

pub(super) async fn project_row(
    tx: &mut impl MysqlTransaction,
    id: i64,
    lock: bool,
) -> ApiResult<Project> {
    let suffix = if lock { " FOR UPDATE" } else { "" };
    tx.fetch_optional(format!("SELECT version AS loop_items_version, metadata AS loop_items_metadata \nFROM loop_items \nWHERE loop_items.id = '{id}' AND loop_items.resource_type IN ('project'){suffix}"),()).await.map_err(internal_error)?.ok_or_else(cloud_project_not_found)
}

async fn locked_rule(tx: &mut impl MysqlTransaction, project: i64, id: &str) -> ApiResult<Rule> {
    let missing = || FastApiError::not_found("Automation not found");
    let row=tx.fetch_optional(format!("SELECT {RULE_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {} AND loop_items.resource_type IN ('automation_rule') FOR UPDATE", literal(id)),()).await.map_err(internal_error)?.ok_or_else(missing)?;
    let rule = Rule::from_row(row).map_err(internal_error)?;
    if rule.project_id != project.to_string()
        || rule.deleted_at.is_some_and(|v| !datetime_is_unset(v))
    {
        return Err(missing());
    }
    Ok(rule)
}

async fn mutate(
    state: &ProjectState,
    mysql: &RequestMysql<'_>,
    project_id: &str,
    principal: TransactionSessionUser,
    op: Operation<'_>,
) -> ApiResult<Response> {
    let status = if matches!(op, Operation::Create(_)) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let (project, saved) = transaction_outcome::run(
        mysql,
        async move |tx| {
            let user = session_user_in_transaction(tx, &principal.user_name)
                .await
                .map_err(session_auth_error)?;
            let values = match &op {
                Operation::Create(body) => input::parse(body, true)?,
                Operation::Patch(_, body) => input::parse(body, false)?,
                Operation::Delete(_) => Value::Null,
            };
            let project = parse_project_id(project_id)?;
            let access = require_role(
                &TransactionView::new(tx, &state.mysql),
                project,
                user.id,
                "Maintainer",
            )
            .await?;
            let parent = project_row(tx, project, true).await?;
            let id = match op {
                Operation::Delete(id) => {
                    let rule = locked_rule(tx, project, id).await?;
                    mutation::delete(tx, parent, rule, user.id).await?;
                    None
                }
                Operation::Patch(id, _) => {
                    let rule = locked_rule(tx, project, id).await?;
                    if values["version"] != rule.version {
                        return Err(FastApiError::detail(
                            StatusCode::CONFLICT,
                            "Automation version conflict",
                        ));
                    }
                    Some(
                        mutation::save(
                            tx,
                            state,
                            project,
                            &access.project,
                            &user,
                            values,
                            Some(rule),
                        )
                        .await?,
                    )
                }
                Operation::Create(_) => Some(
                    mutation::save(tx, state, project, &access.project, &user, values, None)
                        .await?,
                ),
            };
            Ok(Completion::Commit((project, id)))
        },
        FastApiError::internal,
    )
    .await?;
    let (body,lease)=transaction_outcome::run_until_response(&state.mysql,move |tx|Box::pin(async move{
        let body=if let Some(id)=saved{
            let row=tx.fetch_one(format!("SELECT {RULE_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {} AND loop_items.resource_type IN ('automation_rule')",literal(&id)),()).await.map_err(internal_error)?;
            let rule=Rule::from_row(row).map_err(internal_error)?;
            let recent=tx.fetch_all(RECENT_RUNS,(id,)).await.map_err(internal_error)?;
            serde_json::to_vec(&rule_view(rule,recent)?)
        }else{
            let row=project_row(tx,project,false).await?;
            serde_json::to_vec(&json!({"projectVersion":row.version,"workflowAutomationId":super::text(&row.metadata.0["workflow_automation_id"])}))
        }.map_err(|_|FastApiError::internal())?;
        Ok(Completion::Rollback(body))
    }),FastApiError::internal).await;
    Ok(Response::owned_bytes(status, lease.hold(body?)).content_type("application/json"))
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/automations/migrate-workflow",group=project_coordination)]
async fn promote_workflow(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> ApiResult<Response> {
    let version = body
        .get("projectVersion")
        .unwrap_or(&body["project_version"])
        .as_i64()
        .filter(|v| *v >= 1)
        .ok_or_else(|| super::invalid("Invalid project version"))?;
    let definition = body
        .get("workflowDefinition")
        .unwrap_or(&body["workflow_definition"]);
    let workflow = crate::cloud_projects::update::workflow_definition_value(definition)?;
    let mut values = input::parse(&body["automation"], true)?;
    prepare_workflow(&mut values, &workflow)?;
    let project = parse_project_id(project_id)?;
    let response=transaction_outcome::run(&mysql,async move |tx|{
        let user=session_user_in_transaction(tx,&principal.user_name).await.map_err(session_auth_error)?;
        let access=require_role(&TransactionView::new(tx,&state.mysql),project,user.id,"Maintainer").await?;
        let parent=project_row(tx,project,true).await?;
        if parent.version!=version{return Err(FastApiError::detail(StatusCode::CONFLICT,"Cloud project changed"));}
        if let Some(previous)=super::text(&parent.metadata.0["workflow_automation_id"]){
            let active:Option<(i32,)>=tx.fetch_optional(format!("SELECT 1 FROM loop_items WHERE id=? AND resource_type='automation_rule' AND {} FOR UPDATE",crate::project_store::LIVE),(previous,)).await.map_err(internal_error)?;
            if active.is_some(){return Err(FastApiError::detail(StatusCode::CONFLICT,"Project workflow has already been promoted"));}
        }
        let id=mutation::save(tx,state,project,&access.project,&user,values,None).await?;
        let reset=json!({"version":workflow["version"],"stage_mode":"none","advancement_policy":"manual","coordinator_prompt":"","approval_policy":"required","ai_automation_rule_id":null,"execution_config":null,"nodes":[]});
        tx.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.workflow_automation_id',?,'$.workflow_definition',CAST(? AS JSON)),version=version+1,updated_at=now() WHERE id=? AND resource_type='project'",(id.as_str(),Json(reset),project.to_string())).await.map_err(internal_error)?;
        let rule=locked_rule(tx,project,&id).await?;
        let response=json!({"automation":rule_view(rule,vec![])?,"projectVersion":version+1,"workflowAutomationId":id});
        Ok(Completion::Commit(response))
    },FastApiError::internal).await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&response).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

fn prepare_workflow(values: &mut Value, workflow: &Value) -> ApiResult<()> {
    let event = values["eventType"].as_str().unwrap_or_default().to_owned();
    let mut cfg = values["eventConfig"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if cfg.contains_key("feedback_handoff_grant")
        || cfg.remove("feedback_handoff").is_some_and(|v| !v.is_null())
    {
        return Err(super::invalid(
            "Feedback handoff cannot be bound to a migrated workflow",
        ));
    }
    if event.starts_with("change_request.") {
        for key in ["priorities", "tags"] {
            if cfg
                .get(key)
                .is_some_and(|v| !v.is_null() && v != &json!([]))
            {
                return Err(super::invalid(format!(
                    "Change request events do not carry {key}"
                )));
            }
        }
    }
    if event == "change_request.checks_completed" {
        cfg.insert("require_head_match".into(), json!(true));
        cfg.entry("execution_target")
            .or_insert(json!("continue_binding"));
    }
    cfg.insert("runtime_workflow_definition".into(), workflow.clone());
    values["eventConfig"] = Value::Object(cfg);
    Ok(())
}

#[test]
fn promotion_route_registered() {
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(path, methods)| *path
                == "/api/v1/cloud-projects/:project_id/automations/migrate-workflow"
                && methods & 32 != 0)
    );
}
