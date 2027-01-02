// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::config::AuthConfig;
use crate::task_store::TaskStore;
use brz_mysql::Json;
use brz_mysql::MysqlService;
use std::sync::Arc;
use wegent_identity::task_token::{extract_token_from_header, verify_mcp_task_token};
const REVOKED: &str = "Issue dispatch is no longer current";
#[derive(Deserialize)]
pub(super) struct Identity {
    pub user_id: i32,
    pub task_id: i64,
    pub subtask_id: i64,
    #[serde(default)]
    pub project_group_execution: bool,
    #[serde(default)]
    pub manager_comment_event: bool,
    pub device_manager_execution_id: Option<i64>,
    pub shared_task: Option<crate::background_jobs::project::runtime_rpc::SharedTask>,
    dispatch_id: Option<String>,
    dispatch_role: Option<String>,
    manager_agent_id: Option<String>,
}
pub(super) fn identity(auth_config: &AuthConfig, header: Option<&str>) -> Option<Identity> {
    let (v, _) = verify_mcp_task_token(auth_config, extract_token_from_header(header?)?).ok()?;
    serde_json::from_value(v).ok()
}
pub(super) fn is_executor(l: &Value) -> bool {
    matches!(
        l["dispatchRole"].as_str().unwrap_or("").trim(),
        "worker" | "member" | "executor"
    )
}
fn string(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        crate::json_compat::python_str(v)
    }
}
pub(super) async fn resolve(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    t: &Identity,
    manager: bool,
) -> ToolResult<Context> {
    if t.task_id == 0 && !manager {
        return Ok(Context::default());
    }
    let row = task_store
        .get_active_task_owned(t.task_id, t.user_id)
        .await
        .map_err(unavailable)?
        .ok_or(AUTH)?;
    let Json(task): Json<Value> = row
        .get_at(crate::task_store::task_column_index("json").ok_or(AUTH)?)
        .map_err(unavailable)?;
    let mut l = task["metadata"]["labels"].clone();
    let signed = [
        ("dispatchRole", &t.dispatch_role),
        ("managerAgentId", &t.manager_agent_id),
        ("dispatchId", &t.dispatch_id),
    ];
    if !manager
        && !t.project_group_execution
        && !signed.iter().any(|(_, v)| v.is_some())
        && (l["source"] != "project_automation"
            || (l["dispatchRole"].is_null() && l["projectGroupExecution"] != true))
    {
        return Ok(Context::from_labels(&l));
    }
    if Context::from_labels(&l).project.is_none()
        || (t.project_group_execution && l["projectGroupExecution"] == false)
    {
        return Err(REVOKED);
    }
    if crate::json_compat::python_truthy(&l["projectRobotExecutionId"]) {
        bind(mysql, task_store, t, &task, &mut l, manager).await?;
    } else {
        let turn = l
            .get("projectAutomationManagerSubtaskId")
            .or_else(|| l.get("projectAutomationSubtaskId"));
        if t.project_group_execution && t.dispatch_role.is_none()
            || turn.is_some_and(|v| string(v) != t.subtask_id.to_string())
        {
            return Err(REVOKED);
        }
    }
    if signed
        .iter()
        .any(|(k, v)| v.as_ref().is_some_and(|s| l[*k] != *s))
        || !(is_executor(&l)
            || matches!(
                l["dispatchRole"].as_str(),
                Some("manager" | "leader" | "manager_review")
            ))
    {
        return Err(REVOKED);
    }
    Ok(Context::from_labels(&l))
}
async fn bind(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    t: &Identity,
    task: &Value,
    l: &mut Value,
    manager: bool,
) -> ToolResult<()> {
    let id = string(&l["projectRobotExecutionId"])
        .parse::<i64>()
        .map_err(|_| REVOKED)?;
    let (payload,env,status,team,runtime):(String,String,String,i64,String)=mysql.fetch_optional("SELECT execution_payload,execution_environment,status,team_id,runtime_task_id FROM loop_item_executions WHERE id=? AND backend_task_id=? AND executor_owner_user_id=? AND cloud_project_id=? AND loop_item_id=?",(id,t.task_id,t.user_id,string(&l["weworkSpaceProjectId"]),string(&l["weworkSpaceTaskId"]))).await.map_err(unavailable)?.ok_or(REVOKED)?;
    let intent: Value = serde_json::from_str(&payload).map_err(|_| REVOKED)?;
    let o = &intent["origin_context"];
    let role = o["dispatch_role"].as_str().ok_or(REVOKED)?;
    for (key, field) in [
        ("dispatchRole", "dispatch_role"),
        ("dispatchId", "dispatch_id"),
        ("managerAgentId", "manager_agent_id"),
    ] {
        if key == "dispatchRole" && role == "member" && is_executor(l) {
            continue;
        }
        if crate::json_compat::python_truthy(&l[key]) && l[key] != o[field] {
            return Err(REVOKED);
        }
        l[key] = o[field].clone();
    }
    if manager && env == "wegent" {
        return Ok(());
    }
    if !matches!(status.as_str(), "claimed" | "running") {
        return Err(REVOKED);
    }
    let first = string(&l["projectAutomationSubtaskId"]);
    let managed = &intent["managed_task"];
    if !managed.is_null()
        && (managed["assistant_subtask_id"].as_i64().unwrap_or_default() <= 0
            || string(&managed["assistant_subtask_id"]) != first
            || [
                ("task_id", t.task_id),
                ("user_id", i64::from(t.user_id)),
                ("team_id", team),
            ]
            .iter()
            .any(|(k, v)| managed.get(*k).is_some_and(|x| x != v)))
    {
        return Err(REVOKED);
    }
    let stage = task["spec"]["currentStage"].as_i64().unwrap_or_default();
    let current = t.subtask_id.to_string();
    if stage > 0 {
        let team_label = team.to_string();
        if env != "wegent"
            || runtime != t.task_id.to_string()
            || team <= 0
            || l["projectAutomationTeamId"] != team_label
            || !t.project_group_execution
            || l["projectGroupExecution"] != true
            || o["dispatch_protocol_version"] != 2
            || managed["task_id"] != t.task_id
            || !matches!(
                task["status"]["status"].as_str(),
                Some("PENDING" | "RUNNING")
            )
        {
            return Err(REVOKED);
        }
        match role {
            "manager" if l["projectAutomationManagerSubtaskId"] == current => {}
            "member"
                if l["dispatchRole"] == "executor"
                    && l.get("projectAutomationManagerSubtaskId").is_none() => {}
            _ => return Err(REVOKED),
        }
        if let Some(marker) = l.get("pipelinePendingHandoff") {
            let parts = marker
                .as_str()
                .ok_or(REVOKED)?
                .split(':')
                .collect::<Vec<_>>();
            if parts.len() != 3
                || parts.iter().any(|p| {
                    p.is_empty() || p.starts_with('0') || !p.bytes().all(|b| b.is_ascii_digit())
                })
                || parts[2] != current
                || stage == 1 && parts[0] != first
            {
                return Err(REVOKED);
            }
        }
    } else if l["projectAutomationManagerSubtaskId"]
        .as_str()
        .unwrap_or(&first)
        != current
        || !managed.is_null() && first != current
    {
        return Err(REVOKED);
    }
    let store = task_store;
    let db = store
        .with_task_routing(mysql.clone())
        .route(crate::task_routing::ByTaskId(t.task_id as u64));
    let table = store.table_templates().subtasks;
    let mut sql = format!(
        "SELECT id FROM {table} WHERE id=? AND task_id=? AND user_id=? AND role='ASSISTANT' AND status IN ('PENDING','RUNNING')"
    );
    if team > 0 {
        sql += &format!(" AND team_id={team}")
    }
    if stage > 0 {
        sql += &format!(
            " AND id=(SELECT id FROM {table} WHERE task_id={} AND role='ASSISTANT' ORDER BY message_id DESC,id DESC LIMIT 1)",
            t.task_id
        );
        if first != current {
            let source = managed["assistant_subtask_id"].as_i64().ok_or(REVOKED)?;
            sql += &format!(
                " AND EXISTS(SELECT 1 FROM {table} WHERE id={source} AND task_id={} AND user_id={} AND team_id={team} AND role='ASSISTANT' AND status='COMPLETED')",
                t.task_id, t.user_id
            )
        }
    }
    let _: (i64,) = db
        .fetch_optional(sql, (t.subtask_id, t.task_id, t.user_id))
        .await
        .map_err(unavailable)?
        .ok_or(REVOKED)?;
    if o["dispatch_protocol_version"] == 2 {
        use wegent_project_coordination::{
            project_group_access::current_dispatch_id, project_store::LIVE,
        };
        let sql = format!(
            "SELECT metadata FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='task' AND {LIVE}"
        );
        let (Json(meta),): (Json<Value>,) = mysql
            .fetch_optional(
                sql,
                (
                    string(&l["weworkSpaceTaskId"]),
                    string(&l["weworkSpaceProjectId"]),
                ),
            )
            .await
            .map_err(unavailable)?
            .ok_or(REVOKED)?;
        if current_dispatch_id(&meta).is_none_or(|id| l["dispatchId"] != id) {
            return Err(REVOKED);
        }
    }
    Ok(())
}
