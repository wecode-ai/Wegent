// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A history read is private to its initiator. An active delivery also checks
//! the current grant and exact publication generation, independently of comments.
use super::*;
use crate::collaboration_agent_access::{
    authorization::agent_access,
    instance::{SLOT, SLOT_KEY},
};
use brz_mysql::MysqlService;

fn status_sql() -> String {
    format!(
        "IF(r.status='running' AND r.updated_at<{DATABASE_NOW_SQL} - INTERVAL 6 MINUTE,'failed',r.status)"
    )
}

#[derive(Default, Deserialize)]
pub(super) struct ReceiptQuery {
    #[serde(default)]
    pub(super) history: bool,
}

pub(super) async fn receipt(
    mysql: &MysqlService,
    actor: i32,
    issue_id: &str,
    team_id: i64,
    run_id: &str,
    query: ReceiptQuery,
) -> Result<Value, FastApiError> {
    let invited = collaborator_exists("loop_items.id", "?");
    let row:Option<(String,String,Json<Value>)> = mysql.fetch_optional(
        format!("SELECT {},r.description,r.metadata FROM loop_items r WHERE r.id=? AND r.resource_type='agent_run'
        AND r.created_by_user_id=? AND r.assignee_team_id=? AND r.loop_item_id=?
        AND EXISTS (SELECT 1 FROM loop_items WHERE loop_items.id=r.loop_item_id AND {LIVE}
            AND (created_by_user_id=? OR {invited}))",status_sql()),
        (run_id,actor,team_id,issue_id,actor,actor)).await.map_err(internal)?;
    let (status, output, Json(meta)) = row.ok_or_else(missing)?;
    let mut data = json!({"run_id":run_id,"status":status,"output":output});
    if query.history
        && let Some(previous) = meta["previous_receipt_id"].as_str()
    {
        data["previous_receipt_id"] = json!(previous);
    }
    if meta["instance_id"].is_string() {
        data["instance_id"] = meta["instance_id"].clone();
        data["previous_run_id"] = meta["previous_run_id"].clone();
    }
    Ok(data)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    issue_id: String,
    team_id: i64,
    run_id: Option<String>,
    instance_id: Option<String>,
    request_id: Option<String>,
}

impl Reference {
    fn resolve(self, actor: i32) -> Result<Value, FastApiError> {
        let invalid_key = || invalid("Invalid Issue run reference");
        if self.issue_id.is_empty() || self.issue_id.len() > 64 || self.team_id <= 0 {
            return Err(invalid_key());
        }
        let scope = Scope {
            actor,
            team: self.team_id,
            issue: self.issue_id,
            instance: self.instance_id,
        };
        let run = match (
            self.run_id,
            scope.instance.as_ref(),
            self.request_id.as_deref(),
        ) {
            (Some(id), None, None) if !id.is_empty() && id.len() <= 64 => id,
            (None, Some(_), Some(id)) => scope.run_id(Some(id))?,
            _ => return Err(invalid_key()),
        };
        let mut key = json!({"run_id":run,"issue_id":scope.issue,"team_id":scope.team,"status":"unavailable"});
        if let Some(request) = self.request_id {
            key["instance_id"] = json!(scope.instance);
            key["request_id"] = json!(request);
        }
        Ok(key)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    runs: Vec<Reference>,
}

#[derive(FromMysqlRow)]
struct Entry {
    position: i64,
    instance_id: String,
    status: String,
    output: String,
    truncated: i32,
}

// The caller can persist a wait before dispatch. Only a currently authorized
// address can report 'pending' while the new receipt is not yet committed.
async fn read_batch(
    mysql: &MysqlService,
    actor: i32,
    runs: &[Value],
) -> Result<Vec<Entry>, FastApiError> {
    let invited = collaborator_exists("loop_items.id", "?");
    let access = agent_access(actor, false);
    let status = status_sql();
    mysql.fetch_all(
        format!("SELECT CAST(c.ord AS SIGNED) AS position,i.task_id AS instance_id,
            IF(r.id IS NULL,'pending',{status}) AS status,
            LEFT(COALESCE(r.description,''),4096) AS output,
            IF(CHAR_LENGTH(LEFT(r.description,4097))>4096,1,0) AS truncated
        FROM JSON_TABLE(?, '$[*]' COLUMNS(
            ord FOR ORDINALITY, issue_id VARCHAR(64) PATH '$.issue_id', team_id BIGINT PATH '$.team_id',
            run_id VARCHAR(64) PATH '$.run_id',instance_id VARCHAR(128) PATH '$.instance_id')) c
        JOIN kinds k ON k.id=c.team_id
        JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
        JOIN loop_items i ON i.id=SHA2(CONCAT('{SLOT_KEY}:',k.id),256) AND {SLOT}
        LEFT JOIN loop_items r ON r.id=JSON_UNQUOTE(c.run_id)
        WHERE {access}
          AND EXISTS(SELECT 1 FROM loop_items WHERE loop_items.id=JSON_UNQUOTE(c.issue_id)
            AND CAST(loop_items.id AS BINARY)=CAST(c.issue_id AS BINARY) AND {LIVE}
            AND (created_by_user_id=? OR {invited})
            AND JSON_CONTAINS(loop_items.metadata,JSON_OBJECT('kind','agent','id',k.id),'$.resource_participants'))
          AND (c.instance_id IS NULL OR CAST(i.task_id AS BINARY)=CAST(c.instance_id AS BINARY))
          AND ((r.id IS NULL AND c.instance_id IS NOT NULL) OR (
            r.resource_type='agent_run' AND r.created_by_user_id=? AND r.assignee_team_id=k.id
            AND CAST(r.id AS BINARY)=CAST(c.run_id AS BINARY)
            AND CAST(r.loop_item_id AS BINARY)=CAST(c.issue_id AS BINARY)
            AND CAST(r.metadata->>'$.instance_id' AS BINARY)=CAST(i.task_id AS BINARY)))"),
        (Json(runs),actor,actor,actor)).await.map_err(internal)
}

#[brz_http_server::post("/api/v1/personal-issues/agent-run-receipts", api_log = false)]
async fn batch_receipts(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    body: Batch,
) -> Result<Value, FastApiError> {
    if body.runs.len() > 32 {
        return Err(invalid("Too many Issue run receipts"));
    }
    let mut runs = body
        .runs
        .into_iter()
        .map(|key| key.resolve(user.id))
        .collect::<Result<Vec<_>, _>>()?;
    if !runs.is_empty() {
        for row in read_batch(mysql, user.id, &runs).await? {
            let item = &mut runs[row.position as usize - 1];
            item["instance_id"] = json!(row.instance_id);
            item["status"] = json!(row.status);
            item["output"] = json!(row.output);
            item["output_truncated"] = json!(row.truncated != 0);
        }
    }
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
pub(super) async fn verify(
    state: &crate::AppState,
    issue: &str,
    run: &str,
    address: &str,
    user: fn(i32) -> SessionUser,
) {
    let request = |team_id| json!({"issue_id":issue,"team_id":team_id,"run_id":run});
    let pending = |request| json!({"issue_id":issue,"team_id":3102,"instance_id":address,"request_id":request});
    let batch = || {
        serde_json::from_value(
            json!({"runs":[request(3102),request(3101),pending("first"),pending("future")]}),
        )
        .unwrap()
    };
    for invalid in [
        json!({"issue_id":issue,"team_id":3102,"request_id":"first"}),
        json!({"issue_id":issue,"team_id":3102,"request_id":"first","instance_id":address,"run_id":run}),
    ] {
        let mixed = serde_json::from_value(json!({"runs":[invalid]})).unwrap();
        assert!(batch_receipts(&state.mysql, user(7), mixed).await.is_err());
    }
    let data = batch_receipts(&state.mysql, user(7), batch())
        .await
        .unwrap();
    assert_eq!(data["runs"][0]["status"], "completed");
    assert_eq!(data["runs"][0]["output"], "need logs");
    assert_eq!(data["runs"][1]["status"], "unavailable");
    assert_eq!(data["runs"][2]["run_id"], run);
    assert_eq!(data["runs"][2]["request_id"], "first");
    assert_eq!(data["runs"][2]["status"], "completed");
    assert_eq!(data["runs"][3]["status"], "pending");
    let outsider = batch_receipts(&state.mysql, user(8), batch())
        .await
        .unwrap();
    assert_eq!(outsider["runs"][0]["status"], "unavailable");
    assert!(outsider["runs"][0].get("output").is_none());
}

#[cfg(test)]
pub(super) async fn verify_retired(
    state: &crate::AppState,
    issue: &str,
    run: &str,
    user: SessionUser,
) {
    let batch =
        serde_json::from_value(json!({"runs":[{"issue_id":issue,"team_id":3102,"run_id":run}]}))
            .unwrap();
    let historical = receipt(
        &state.mysql,
        user.id,
        issue,
        3102,
        run,
        ReceiptQuery::default(),
    )
    .await
    .unwrap();
    assert_eq!(historical["output"], "need logs");
    let data = batch_receipts(&state.mysql, user, batch).await.unwrap();
    assert_eq!(data["runs"][0]["status"], "unavailable");
    assert!(data["runs"][0].get("output").is_none());
}
