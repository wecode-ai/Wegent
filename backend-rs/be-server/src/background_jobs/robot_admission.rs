//! Prepare committed assignment intents; configuration failures belong to that run.

use anyhow::{Context, Result, bail};
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};

use super::super::project::{
    assignments, authority as grants, profile, queue,
    store::{self, Node},
};
use super::{
    authority,
    model::{COLUMNS, Execution},
    projection, state,
};
use crate::AppState;

const MAX_ATTEMPTS: usize = 100;
// A continuation may still be waiting. Look past one full page of those rows
// without allowing one worker pass to plan the entire backlog.
const MAX_PAGES: usize = 2;
const PENDING: &str = "status='queued' AND JSON_TYPE(JSON_EXTRACT(CASE WHEN JSON_VALID(execution_payload) THEN execution_payload ELSE '{}' END,'$.runtime_selection.assignment_request'))='OBJECT'";

pub(super) async fn prepare_one(app: &AppState, id: i64) -> Result<()> {
    let row = app
        .mysql
        .fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? AND {PENDING}"),
            (id,),
        )
        .await?;
    if let Some(row) = row {
        prepare_row(app, row).await?;
    }
    Ok(())
}

/// Each backend rotates over a finite snapshot of execution IDs. Losing the
/// cursor on restart only repeats work; assignment authority lives in MySQL.
#[derive(Default)]
pub(crate) struct AdmissionCursor {
    after: i64,
    high_water: Option<i64>,
}

/// Reserve the page while holding the cursor, then release it before planning.
/// Slow or cancelled planners never write back an older scan position.
async fn reserve_page(app: &AppState, limit: usize) -> Result<(Vec<Execution>, bool)> {
    let mut cursor = app.robot_admission_cursor.lock().await;
    let rows: Vec<Execution> = app.mysql.fetch_all(
        format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id>? AND id<=? AND {PENDING} ORDER BY id LIMIT ?"),
        (cursor.after, cursor.high_water.unwrap_or(i64::MAX), limit as i64),
    ).await?;
    if let Some(last) = rows.last().filter(|_| rows.len() == limit) {
        let high_water = match cursor.high_water {
            Some(id) => id,
            None => {
                let (id,): (i64,) = app
                    .mysql
                    .fetch_one("SELECT COALESCE(MAX(id),0) FROM loop_item_executions", ())
                    .await?;
                id
            }
        };
        if last.id < high_water {
            cursor.after = last.id;
            cursor.high_water = Some(high_water);
            return Ok((rows, true));
        }
    }
    *cursor = AdmissionCursor::default();
    Ok((rows, false))
}

enum Preparation {
    Waiting,
    Attempted,
}

pub(super) async fn prepare(app: &AppState) -> Result<()> {
    let mut attempts_left = MAX_ATTEMPTS;
    for _ in 0..MAX_PAGES {
        let (rows, more) = reserve_page(app, attempts_left).await?;
        // The cursor has already reserved this page. Finish it even when one
        // row fails, then surface the first error before reserving another.
        let mut first_error = None;
        for row in rows {
            match prepare_row(app, row).await {
                Ok(Preparation::Waiting) => continue,
                Ok(Preparation::Attempted) => {}
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
            attempts_left -= 1;
        }
        if let Some(error) = first_error {
            return Err(error);
        }
        if attempts_left == 0 || !more {
            break;
        }
    }
    Ok(())
}

async fn prepare_row(app: &AppState, row: Execution) -> Result<Preparation> {
    if !authority::authorized(app, &row).await? {
        tracing::info!(
            execution_id = row.id,
            item_id = row.loop_item_id,
            "Queued assignment authorization revoked"
        );
        state::cancel(app, &row, "Execution authorization revoked").await?;
        return Ok(Preparation::Attempted);
    }
    match plan(app, &row).await {
        Ok(None) => return Ok(Preparation::Waiting),
        Ok(Some(plan)) => {
            let messages=app.mysql.with_transaction(async|tx|{
                    // Preserve the Issue -> execution lock order used by claims.
                    let issue:Option<Node>=tx.fetch_optional(format!("SELECT {} FROM loop_items WHERE id=? AND resource_type='task' FOR UPDATE SKIP LOCKED",store::COLUMNS),(row.loop_item_id.as_str(),)).await?;
                    let Some(issue) = issue else { return Ok(None) };
                    let current:Option<Execution>=tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? AND status='queued' FOR UPDATE"),(row.id,)).await?;
                    let Some(current)=current.filter(|current|current.version==row.version&&current.assignment_pending())else{return Ok(None);};
                    let authorized = authority::authorized_on(app, &mut &mut *tx, &current, Some(&issue))
                        .await
                        .map_err(|error| brz_mysql::MysqlError::InvalidQuery { reason: error.to_string() })?;
                    if !authorized {
                        return Ok(None);
                    }
                    let valid = super::super::project::runner_recovery::revalidate_on(
                        &mut &mut *tx, &issue, &plan.payload["runtime_selection"], current.id,
                    ).await.map_err(|error| brz_mysql::MysqlError::InvalidQuery { reason: error.to_string() })?;
                    if !valid {
                        return Ok(None);
                    }
                    let mut update=current;
                    if let Some(runtime)=plan.runtime_device.as_ref(){update.runtime_device_id=runtime.clone();}
                    let message=state::prepared_on(tx,app,&update,&plan.status,&plan.payload,plan.owner,plan.team,&plan.environment,&plan.device).await?;
                    Ok(Some(message))
                }).await?;
            if let Some(messages) = messages {
                projection::publish(app, messages).await?;
            }
        }
        Err(error) => {
            if authority::infrastructure(&error) {
                return Err(error);
            }
            tracing::info!(
                execution_id = row.id,
                item_id = row.loop_item_id,
                "Queued assignment configuration unavailable"
            );
            state::fail_preparation(app, &row, &error.to_string()).await?;
        }
    }
    Ok(Preparation::Attempted)
}

struct Plan {
    owner: i64,
    team: i64,
    environment: String,
    device: String,
    status: String,
    payload: Value,
    runtime_device: Option<String>,
}

async fn plan(app: &AppState, row: &Execution) -> Result<Option<Plan>> {
    let selection = row.selection();
    let request = &selection["assignment_request"];
    let issue = store::get(&app.mysql, "task", &row.loop_item_id)
        .await?
        .context("Issue unavailable")?;
    let agent = grants::agent(
        &app.mysql,
        &row.cloud_project_id,
        &row.agent_id,
        row.assigner_user_id,
        true,
    )
    .await?;
    if agent.metadata.0["execution_mode"] == "manual_approval" && row.approval_status != "approved"
    {
        return Ok(Some(Plan {
            owner: row.executor_owner_user_id,
            team: row.team_id,
            environment: row.execution_environment.clone(),
            device: row.execution_device_id.clone(),
            status: "pending_approval".to_owned(),
            payload: row.intent(),
            runtime_device: None,
        }));
    }
    let mut context = row.context();
    let managed_source = super::managed::continuation(app, row, &request["continuation"]).await?;
    let managed_continuation = match managed_source {
        super::managed::Continuation::Waiting => return Ok(None),
        super::managed::Continuation::Native => false,
        super::managed::Continuation::Ready(task, owner) => {
            if let Some(task) = task {
                context["comment_continue_backend_task_id"] = json!(task);
            }
            context["runtime_subject_user_id"] = json!(owner);
            true
        }
    };
    let continuation = if managed_continuation || request["continuation"].is_null() {
        None
    } else {
        let Some(source) =
            continuation(app, row, &agent, &request["continuation"], &mut context).await?
        else {
            return Ok(None);
        };
        Some(source)
    };
    let instruction = context["execution_prompt"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let mut plan = assignments::agent_admission(
        app,
        &issue,
        &agent,
        row.assigner_user_id,
        context,
        &instruction,
        continuation
            .as_ref()
            .map(|source| source.environment_id.as_str()),
    )
    .await?;
    if let Some(source) = &continuation {
        plan.runtime_selection["resolved_environment_id"] = json!(source.environment_id);
        plan.owner = source.owner;
        plan.device_id.clone_from(&source.device);
        plan.environment = profile::environment(&app.mysql, source.owner, &source.device).await?;
    } else if plan.device_id.is_empty()
        && !plan.runtime_selection["runner_routing"].is_object()
        && plan.environment != "wegent"
    {
        if let Some(device) = request["execution_device_id"]
            .as_str()
            .filter(|device| !device.is_empty())
        {
            plan.device_id = device.to_owned();
            plan.environment = profile::environment(&app.mysql, plan.owner, device).await?;
        } else if let Some(environment) = request["environment"].as_str() {
            plan.environment = environment.to_owned();
        }
    }
    queue::prepare(app, &issue, &mut plan).await?;
    if !plan.device_id.is_empty()
        && let Some(identity) = crate::device_identity::resolve_runtime_route_identity(
            &app.mysql,
            plan.owner,
            &plan.device_id,
        )
        .await?
    {
        plan.device_id = identity.runtime_device_id;
    }
    if continuation.is_some()
        && plan.context["dispatch_role"] == "manager"
        && plan.context["dispatch_protocol_version"] != 2
    {
        plan.runtime_selection["group_runner_requirements"] =
            super::super::project::groups::runner_requirements(
                app,
                &row.cloud_project_id,
                &issue,
                &plan.context["collaboration_group"],
                row.assigner_user_id,
                &plan.context["runner_selection"],
                false,
                continuation
                    .as_ref()
                    .map(|source| source.environment_id.as_str()),
            )
            .await?;
    }
    let status = if plan.waiting_runtime {
        "waiting_runtime"
    } else {
        "queued"
    };
    let mut payload = json!({"schema_version":2,"runtime_selection":plan.runtime_selection,"origin_context":plan.context});
    let mut runtime_device = None;
    if let Some(mut source) = continuation {
        runtime_device = Some(source.device.clone());
        if source.compile_member_profile {
            source.request = profile::build(&app.mysql, &issue, row.id, &plan).await?;
        }
        payload["runtime_request"] = continued_request(row.id, &source, &plan.context)?;
    } else if !plan.device_id.is_empty() {
        let existing = row.intent()["runtime_request"].clone();
        payload["runtime_request"] =
            if existing.is_object() && !existing.as_object().unwrap().is_empty() {
                existing
            } else {
                profile::build(&app.mysql, &issue, row.id, &plan).await?
            };
    }
    Ok(Some(Plan {
        owner: plan.owner,
        team: plan.team_id,
        environment: plan.environment,
        device: plan.device_id,
        status: status.to_owned(),
        payload,
        runtime_device,
    }))
}

struct Continuation {
    owner: i64,
    device: String,
    environment_id: String,
    task: String,
    request: Value,
    compile_member_profile: bool,
}

async fn continuation(
    app: &AppState,
    row: &Execution,
    agent: &Node,
    source: &Value,
    context: &mut Value,
) -> Result<Option<Continuation>> {
    let mut source = source.clone();
    if let Some(id) = grants::integer(&source["execution_id"]).filter(|id| *id != 0) {
        let original: Execution = app
            .mysql
            .fetch_optional(
                format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
                (id,),
            )
            .await?
            .context("The original execution is unavailable")?;
        if original.cloud_project_id != row.cloud_project_id
            || original.loop_item_id != row.loop_item_id
        {
            bail!("The original session belongs to another Issue")
        }
        if original.runtime_device_id.is_empty()
            && matches!(
                original.status.as_str(),
                "queued" | "pending_approval" | "waiting_runtime"
            )
        {
            return Ok(None);
        }
        source["owner_user_id"] = json!(original.executor_owner_user_id);
        source["runtime_device_id"] = json!(original.runtime_device_id);
        source["runtime_request"] = original.intent()["runtime_request"].clone();
        source["runtime_selection"] = original.selection();
    }
    let owner = grants::integer(&source["owner_user_id"]).context("Original owner unavailable")?;
    let device = source["runtime_device_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .context("Original environment unavailable")?;
    let active = crate::device_identity::resolve_owned_device_alias(&app.mysql, owner, device)
        .await?
        .context("Original environment unavailable")?;
    let binding = active.id.to_string();
    let request = &source["runtime_request"];
    let compile_member_profile = source["compile_member_profile"] == true
        && context["dispatch_kind"] == "collaboration_group"
        && context["dispatch_role"] == "member";
    if !compile_member_profile && request.as_object().is_none_or(serde_json::Map::is_empty) {
        bail!("The original execution configuration is unavailable")
    }
    context["runtime_subject_user_id"] = json!(owner);
    if !context["runner_selection"].is_object() {
        context["runner_selection"] = json!({});
    }
    let config = &agent.metadata.0;
    if config["execution_policy"]["mode"] == "user_select"
        && context["runner_selection"]["execution_policy"].is_null()
    {
        context["runner_selection"]["execution_policy"] =
            json!({"mode":"fixed","environment_id":binding});
    }
    if config["model_policy"]["mode"] == "user_select"
        && context["runner_selection"]["model"].is_null()
    {
        context["runner_selection"]["model"] =
            source["runtime_selection"]["runner_routing"]["model"].clone();
    }
    if context["dispatch_kind"] == "collaboration_group"
        && context["dispatch_protocol_version"] != 2
    {
        let id = grants::integer(&context["collaboration_dispatch_execution_id"])
            .context("The collaboration dispatch is unavailable")?;
        let dispatch: Execution = app
            .mysql
            .fetch_optional(
                format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
                (id,),
            )
            .await?
            .context("The collaboration dispatch is unavailable")?;
        if dispatch.selection()["executor_kind"] != "collaboration_group_dispatch"
            || dispatch.cloud_project_id != row.cloud_project_id
            || dispatch.loop_item_id != row.loop_item_id
            || dispatch.context()["dispatch_id"] != context["dispatch_id"]
        {
            bail!("The collaboration dispatch is unavailable")
        }
        if !authority::authorized(app, &dispatch).await? {
            bail!("The collaboration dispatch authorization was revoked")
        }
    }
    Ok(Some(Continuation {
        owner,
        device: device.to_owned(),
        environment_id: binding,
        task: source["runtime_task_id"]
            .as_str()
            .context("Original session identity unavailable")?
            .to_owned(),
        request: request.clone(),
        compile_member_profile,
    }))
}

fn continued_request(execution_id: i64, source: &Continuation, context: &Value) -> Result<Value> {
    let mut request = source.request.clone();
    // Preserve the materialized model/workspace identity of the original session.
    let message = context["comment_prompt"]
        .as_str()
        .filter(|value| !value.is_empty())
        .context("Comment message unavailable")?;
    request["message"] = json!(message);
    request["newSession"] = json!(false);
    request["deviceId"] = json!(source.device);
    request["taskId"] = json!(source.task);
    request["attachmentIds"] = json!([]);
    request["attachments"] = context.get("attachments").cloned().unwrap_or(json!([]));
    let mut origin = request["origin"].as_object().cloned().unwrap_or_default();
    if let Some(context) = context.as_object() {
        origin.extend(context.clone());
    }
    origin.insert("type".into(), json!("board_comment"));
    origin.insert("executionId".into(), json!(execution_id));
    request["origin"] = json!(origin);
    Ok(request)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) async fn verify_bounded_scan(app: &AppState) -> Result<()> {
        app.mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.execution_mode','manual_approval') WHERE id='101'", ()).await?;
        verify_row_error_isolated_to_execution(app).await?;
        // Unapproved rows reach the Issue lock. Approved rows wait on the
        // same unfinished continuation without opening a preparation transaction.
        app.mysql.execute(
            "INSERT INTO loop_item_executions (id,status,cloud_project_id,loop_item_id,agent_id,assigner_user_id,execution_environment,approval_status,execution_payload,version)
             WITH RECURSIVE seq(id) AS (SELECT 100 UNION ALL SELECT id+1 FROM seq WHERE id<402)
             SELECT id,IF(id=100,'running','queued'),'1001','issue-4','101',7,'wegent',IF(id BETWEEN 201 AND 300,'approved',''),
                    JSON_OBJECT('runtime_selection',JSON_OBJECT('assignment_request',JSON_OBJECT('continuation',JSON_OBJECT('execution_id',100)))),1 FROM seq",
            (),
        ).await?;

        let (schema,): (String,) = app.mysql.fetch_one("SELECT DATABASE()", ()).await?;
        let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")?;
        let locker = brz_mysql::MysqlService::connect(&format!(
            "mysql://root@{address}/{schema}?ssl-mode=disabled"
        ))
        .await?;
        locker
            .with_transaction(async |tx| {
                let _: (String,) = tx
                    .fetch_one(
                        "SELECT id FROM loop_items WHERE id='issue-4' FOR UPDATE",
                        (),
                    )
                    .await?;
                super::super::prepare_queued_assignments(app).await.unwrap();
                assert_eq!(app.robot_admission_cursor.lock().await.after, 200);
                super::super::prepare_queued_assignments(app).await.unwrap();
                assert_eq!(app.robot_admission_cursor.lock().await.after, 400);
                Ok(())
            })
            .await?;
        locker.close().await;
        let (pending,): (i64,) = app.mysql.fetch_one("SELECT COUNT(*) FROM loop_item_executions WHERE id>=101 AND status='queued' AND version=1", ()).await?;
        assert_eq!(pending, 302);

        app.mysql.execute("INSERT INTO loop_item_executions (id,status,execution_payload) SELECT 403,status,execution_payload FROM loop_item_executions WHERE id=402", ()).await?;
        let (tail, more) = reserve_page(app, MAX_ATTEMPTS).await?;
        assert_eq!(tail.iter().map(|r| r.id).collect::<Vec<_>>(), [401, 402]);
        assert!(!more);

        // A fresh instance has independent progress. Simultaneous callers on
        // this instance reserve disjoint pages even before either planner finishes.
        let (a, b) = tokio::try_join!(
            reserve_page(app, MAX_ATTEMPTS),
            reserve_page(app, MAX_ATTEMPTS)
        )?;
        let mut ids: Vec<_> = a.0.into_iter().chain(b.0).map(|r| r.id).collect();
        ids.sort_unstable();
        assert_eq!(ids, (101..=300).collect::<Vec<_>>());
        let restarted = crate::app_test_support::app(app.mysql.clone());
        assert!(restarted.redis.is_none());
        app.mysql.execute("UPDATE loop_item_executions SET approval_status='approved' WHERE id BETWEEN 101 AND 402", ()).await?;
        super::super::prepare_queued_assignments(&restarted).await?;
        assert_eq!(restarted.robot_admission_cursor.lock().await.after, 300);
        assert_eq!(reserve_page(app, MAX_ATTEMPTS).await?.0[0].id, 301);
        let (last, more) = reserve_page(app, MAX_ATTEMPTS).await?;
        assert_eq!(last.last().unwrap().id, 403);
        assert!(!more);
        Ok(())
    }

    async fn verify_row_error_isolated_to_execution(app: &AppState) -> Result<()> {
        app.mysql
            .execute(crate::app_test_support::PROJECT_CHAT_MESSAGES_DDL, ())
            .await?;
        for id in [98, 99] {
            app.mysql.execute(
                "INSERT INTO loop_item_executions
                 (id,status,cloud_project_id,loop_item_id,agent_id,assigner_user_id,execution_environment,execution_payload,version)
                 VALUES (?,'queued','1001','issue-4','101',7,'wegent',
                         JSON_OBJECT('runtime_selection',JSON_OBJECT('assignment_request',JSON_OBJECT())),1)",
                (id,),
            ).await?;
        }
        app.mysql
            .execute(
                "CREATE TRIGGER fail_first_preparation BEFORE UPDATE ON loop_item_executions
             FOR EACH ROW BEGIN IF OLD.id = 98 THEN
             SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'first preparation unavailable';
             END IF; END",
                (),
            )
            .await?;
        let error = prepare(app).await.unwrap_err();
        assert!(format!("{error:#}").contains("first preparation unavailable"));
        let rows: Vec<(i64, String)> = app
            .mysql
            .fetch_all(
                "SELECT id,status FROM loop_item_executions WHERE id IN (98,99) ORDER BY id",
                (),
            )
            .await?;
        assert_eq!(
            rows,
            [(98, "queued".into()), (99, "pending_approval".into())]
        );
        app.mysql
            .execute("DROP TRIGGER fail_first_preparation", ())
            .await?;
        prepare(app).await?;
        let (status,): (String,) = app
            .mysql
            .fetch_one("SELECT status FROM loop_item_executions WHERE id=98", ())
            .await?;
        assert_eq!(status, "pending_approval");
        Ok(())
    }

    #[test]
    fn reply_reuses_the_original_session_and_configuration_with_fresh_comment_input() {
        let source = Continuation {
            owner: 7,
            environment_id: "17".into(),
            device: "original-device".into(),
            task: "original-task".into(),
            compile_member_profile: false,
            request: json!({"schemaVersion":2,"runtime":"codex","message":"old prompt","newSession":true,
                "modelSelection":{"modelName":"model-a"},"workspacePath":"/project","attachmentIds":[4],
                "origin":{"cloudProjectId":"9","type":"board_task"}}),
        };
        let context = json!({"comment_prompt":"new reply","attachments":[{"id":5}],"comment_trigger_message_id":"comment-1"});
        let request = continued_request(23, &source, &context).unwrap();
        assert_eq!(request["taskId"], "original-task");
        assert_eq!(request["deviceId"], "original-device");
        assert_eq!(request["newSession"], false);
        assert_eq!(request["message"], "new reply");
        assert_eq!(request["modelSelection"]["modelName"], "model-a");
        assert_eq!(request["workspacePath"], "/project");
        assert_eq!(request["attachmentIds"], json!([]));
        assert_eq!(request["attachments"], json!([{"id":5}]));
        assert_eq!(request["origin"]["cloudProjectId"], "9");
        assert_eq!(request["origin"]["executionId"], 23);
        assert_eq!(request["origin"]["type"], "board_comment");
    }
}
