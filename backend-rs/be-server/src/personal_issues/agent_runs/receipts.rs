// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Private readback of exact run receipts. A runtime poll never posts the
//! result to the Issue and never needs a project or a comment subscription.
use super::*;
use crate::collaboration_agent_access::authorization::agent_access;
use crate::sql_support::{
    StatementArg::{Int, Str},
    placeholders,
};
use std::collections::HashMap;

#[derive(Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
struct Key {
    issue_id: String,
    team_id: i64,
    run_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    runs: Vec<Key>,
}

#[derive(FromMysqlRow)]
struct Entry {
    issue_id: String,
    team_id: i64,
    run_id: String,
    status: String,
    output: String,
    metadata: Json<Value>,
}

// Run history is the actor's own record. Automated handoff additionally
// requires live Team access and a current invitation for that agent.
async fn load(
    state: &AppState,
    actor: i32,
    keys: &[Key],
    handoff: bool,
) -> Result<HashMap<Key, Value>, FastApiError> {
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    let invited = collaborator_exists("loop_items.id", "?");
    let output = if handoff {
        "LEFT(r.description,4096)"
    } else {
        "r.description"
    };
    let access = if handoff {
        let agent = agent_access(actor, false);
        format!(
            "AND JSON_CONTAINS(loop_items.metadata,
            JSON_OBJECT('kind','agent','id',r.assignee_team_id),'$.resource_participants')
            AND EXISTS (SELECT 1 FROM kinds k JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
                WHERE k.id=r.assignee_team_id AND {agent})"
        )
    } else {
        String::new()
    };
    let ids = placeholders(keys.len());
    let mut args: Vec<_> = keys.iter().map(|key| Str(key.run_id.clone())).collect();
    args.extend((0..3).map(|_| Int(i64::from(actor))));
    let rows:Vec<Entry> = state.mysql.fetch_all(
        format!("SELECT r.id AS run_id,r.loop_item_id AS issue_id,r.assignee_team_id AS team_id,
            IF(r.status='running' AND r.updated_at<{DATABASE_NOW_SQL} - INTERVAL 6 MINUTE,'failed',r.status) AS status,
            {output} AS output,r.metadata FROM loop_items r
            WHERE r.id IN ({ids}) AND r.resource_type='agent_run' AND r.created_by_user_id=?
            AND EXISTS (SELECT 1 FROM loop_items WHERE loop_items.id=r.loop_item_id AND {LIVE}
                AND (created_by_user_id=? OR {invited}) {access})"),
        args).await.map_err(internal)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let key = Key {
                issue_id: row.issue_id,
                team_id: row.team_id,
                run_id: row.run_id,
            };
            let meta = row.metadata.0;
            let mut data = json!({"run_id":key.run_id,"status":row.status,"output":row.output});
            if meta["instance_id"].is_string() {
                data["instance_id"] = meta["instance_id"].clone();
                data["previous_run_id"] = meta["previous_run_id"].clone();
            }
            (key, data)
        })
        .collect())
}

pub(super) async fn receipt(
    state: &AppState,
    actor: i32,
    issue_id: &str,
    team_id: i64,
    run_id: &str,
) -> Result<Value, FastApiError> {
    let key = Key {
        issue_id: issue_id.into(),
        team_id,
        run_id: run_id.into(),
    };
    load(state, actor, std::slice::from_ref(&key), false)
        .await?
        .remove(&key)
        .ok_or_else(missing)
}

#[brz_http_server::post("/api/v1/personal-issues/agent-run-receipts", api_log = false)]
async fn batch_receipts(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    body: Batch,
) -> Result<Value, FastApiError> {
    if body.runs.len() > 32
        || body.runs.iter().any(|key| {
            key.issue_id.is_empty()
                || key.issue_id.len() > 64
                || key.team_id <= 0
                || key.run_id.is_empty()
                || key.run_id.len() > 64
        })
    {
        return Err(invalid("Invalid Issue run receipt request"));
    }
    let rows = load(state, user.id, &body.runs, true).await?;
    let runs = body
        .runs
        .into_iter()
        .map(|key| {
            let mut value = rows
                .get(&key)
                .cloned()
                .unwrap_or_else(|| json!({"run_id":key.run_id,"status":"unavailable"}));
            value["issue_id"] = json!(key.issue_id);
            value["team_id"] = json!(key.team_id);
            value
        })
        .collect::<Vec<_>>();
    Ok(json!({"runs":runs}))
}

#[cfg(test)]
#[test]
fn only_post_is_registered_for_private_run_readback() {
    let methods =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path == "/api/v1/personal-issues/agent-run-receipts")
            .fold(0, |methods, route| methods | route.methods);
    assert_eq!(methods, 1 << 5);
}

#[cfg(test)]
pub(super) async fn verify(state: &AppState, issue: &str, run: &str, user: fn(i32) -> SessionUser) {
    let request = |team_id| Key {
        issue_id: issue.into(),
        team_id,
        run_id: run.into(),
    };
    let batch = || Batch {
        runs: vec![request(3102), request(3101)],
    };
    let data = batch_receipts(state, user(7), batch()).await.unwrap();
    assert_eq!(data["runs"][0]["status"], "completed");
    assert_eq!(data["runs"][0]["output"], "need logs");
    assert_eq!(data["runs"][1]["status"], "unavailable");
    let outsider = batch_receipts(state, user(8), batch()).await.unwrap();
    assert_eq!(outsider["runs"][0]["status"], "unavailable");
    assert!(outsider["runs"][0].get("output").is_none());
}
