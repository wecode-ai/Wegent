// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Private actor/Issue preferences keyed by Team, separate from run receipts. They grant no authority.
use super::*;
use crate::sql_support::{
    StatementArg::{Int, Str},
    placeholders,
};
use brz_mysql::MysqlService;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Binding {
    execution_device_id: String,
    model: Option<Value>,
    personal_device: bool,
    personal_model: bool,
}

impl Binding {
    fn normalized(self) -> Result<Value, FastApiError> {
        if self.execution_device_id.len() > 255
            || self.execution_device_id.chars().any(char::is_control)
        {
            return Err(invalid("Invalid device identifier"));
        }
        let mut selection = json!({"model":self.model});
        wegent_project_coordination::cloud_projects::normalize_runner_selection(
            &mut selection,
            "binding",
        )?;
        Ok(
            json!({"executionDeviceId":self.execution_device_id,"model":selection["model"],
            "personalDevice":self.personal_device,"personalModel":self.personal_model}),
        )
    }
}

#[brz_http_server::get(
    "/api/v1/personal-issues/:issue_id/agents/:team_id/binding",
    api_log = false
)]
async fn read_binding(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    issue_id: &str,
    team_id: i64,
) -> Result<Value, FastApiError> {
    let actor = user.id;
    mysql.with_transaction(async |tx| {
        if !participates(tx,actor,issue_id,&[team_id],false).await? {return Ok(None);}
        let Some(mut data)=crate::collaboration_agent_access::routing::issue_offers(tx,team_id,actor).await? else {return Ok(None)};
        let path=format!(r#"$."{team_id}""#);
        let row: Option<(Option<Json<Value>>,)> = tx.fetch_optional(
            "SELECT JSON_EXTRACT(metadata,?) FROM loop_items WHERE id=? AND resource_type='issue_agent_bindings' AND created_by_user_id=? AND loop_item_id=?",
            (path, key(actor,issue_id),actor,issue_id)).await?;
        data["binding"]=row.and_then(|(value,)|value).map_or(Value::Null,|v|v.0);
        Ok(Some(data))
    }).await.map_err(internal)?.ok_or_else(missing)
}

fn key(actor: i32, issue: &str) -> String {
    wegent_project_participation::assignment_index::index_id(
        "issue-agent-bindings",
        &format!("{actor}:{issue}"),
    )
}

pub(super) async fn participates(
    tx: &mut impl MysqlTransaction,
    actor: i32,
    issue: &str,
    teams: &[i64],
    for_execution: bool,
) -> brz_mysql::MysqlResult<bool> {
    let invited = collaborator_exists("loop_items.id", "?");
    let agents: Vec<_> = teams
        .iter()
        .map(|id| ResourceInvitation {
            kind: "agent".into(),
            id: *id,
        })
        .collect();
    let row:Option<(i32,)> = tx.fetch_optional(format!(
        "SELECT 1 FROM loop_items WHERE id=? AND {LIVE}
         AND (? = 0 OR status<>'completed') AND COALESCE(JSON_EXTRACT(metadata,'$.archived'),false)=false
         AND (created_by_user_id=? OR {invited}) AND JSON_CONTAINS(metadata,?,'$.resource_participants') FOR SHARE"
    ),(issue,for_execution,actor,actor,Json(&agents))).await?;
    Ok(row.is_some())
}

#[brz_http_server::patch("/api/v1/personal-issues/:issue_id/agent-bindings", api_log = false)]
async fn save_bindings(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    issue_id: &str,
    body: std::collections::BTreeMap<i64, Binding>,
) -> Result<Value, FastApiError> {
    let teams: Vec<_> = body.keys().copied().collect();
    if teams.is_empty() || teams[0] <= 0 {
        return Err(invalid("Invalid agent binding"));
    }
    let actor = user.id;
    let id = key(actor, issue_id);
    let mut args = Vec::with_capacity(2 * teams.len() + 3);
    for (team, value) in body {
        args.push(Str(format!(r#"$."{team}""#)));
        args.push(Str(value.normalized()?.to_string()));
    }
    args.extend([Str(id.clone()), Int(i64::from(actor)), Str(issue_id.into())]);
    let paths = vec!["?, CAST(? AS JSON)"; teams.len()].join(",");
    let sql = format!("UPDATE loop_items SET metadata=JSON_SET(metadata,{paths})
         WHERE id=? AND resource_type='issue_agent_bindings' AND created_by_user_id=? AND loop_item_id=?");
    let saved = mysql.with_transaction(async |tx| {
        if !participates(tx,actor,issue_id,&teams,false).await?
            || !participants::agents_allowed(tx,actor,teams.iter().copied()).await? {
            return Ok(false);
        }
        let entry = json!({"id":id,"created_by_user_id":actor,"loop_item_id":issue_id,"cloud_project_id":""});
        wegent_project_coordination::project_store::insert_once(tx,"issue_agent_bindings",entry).await?;
        tx.execute(sql,args).await?;
        Ok(true)
    }).await.map_err(internal)?;
    saved.then(|| json!({"saved":true})).ok_or_else(missing)
}

// Removing an agent clears its preferences without scanning unrelated Issues.
pub(in crate::personal_issues) async fn remove_departed(
    tx: &mut impl MysqlTransaction,
    issue: &str,
    creator: i32,
    before: &Metadata,
    after: &Metadata,
) -> brz_mysql::MysqlResult<()> {
    if before.resource_participants.is_empty() {
        return Ok(());
    }
    let current: std::collections::HashSet<_> = after
        .resource_participants
        .iter()
        .filter(|r| r.kind == "agent")
        .map(|r| r.id)
        .collect();
    let mut args: Vec<_> = before
        .resource_participants
        .iter()
        .filter(|r| r.kind == "agent" && !current.contains(&r.id))
        .map(|r| Str(format!(r#"$."{}""#, r.id)))
        .collect();
    if args.is_empty() {
        return Ok(());
    }
    let paths = placeholders(args.len());
    let ids = placeholders(1 + before.participants.len());
    args.extend(
        std::iter::once(creator)
            .chain(before.participants.iter().copied())
            .map(|actor| Str(key(actor, issue))),
    );
    args.push(Str(issue.into()));
    tx.execute(
        format!(
            "UPDATE loop_items SET metadata=JSON_REMOVE(metadata,{paths})
        WHERE id IN ({ids}) AND resource_type='issue_agent_bindings' AND loop_item_id=?"
        ),
        args,
    )
    .await?;
    Ok(())
}

#[cfg(test)]
pub(in crate::personal_issues) mod tests {
    use super::*;
    pub(in crate::personal_issues) async fn verify(
        state: &crate::AppState,
        issue: &str,
        user: fn(i32) -> SessionUser,
    ) {
        let choice = json!({"executionDeviceId":"device","personalDevice":true,"personalModel":true,"model":null});
        let input = |second: i64| {
            serde_json::from_value(json!({"3101":choice,(second.to_string()):choice})).unwrap()
        };
        assert!(
            save_bindings(&state.mysql, user(7), issue, input(3103))
                .await
                .is_err()
        );
        assert!(
            read_binding(&state.mysql, user(7), issue, 3101)
                .await
                .unwrap()["binding"]
                .is_null()
        );
        save_bindings(&state.mysql, user(7), issue, input(3102))
            .await
            .unwrap();
        assert_eq!(
            read_binding(&state.mysql, user(7), issue, 3101)
                .await
                .unwrap()["binding"],
            choice
        );
        assert!(
            read_binding(&state.mysql, user(8), issue, 3101)
                .await
                .is_err()
        );
    }
    #[test]
    fn preferences_cannot_carry_credentials_or_authority() {
        let mut value = json!({"executionDeviceId":"local","personalDevice":true,"personalModel":true,
            "model":{"provider":"native","runtime":"codex","model_id":"review"}});
        assert_eq!(
            serde_json::from_value::<Binding>(value.clone())
                .unwrap()
                .normalized()
                .unwrap(),
            value
        );
        value["model"]["api_key"] = json!("forbidden");
        assert!(
            serde_json::from_value::<Binding>(value.clone())
                .unwrap()
                .normalized()
                .is_err()
        );
        value["deviceGrantId"] = json!("1");
        assert!(serde_json::from_value::<Binding>(value).is_err());
    }
}
