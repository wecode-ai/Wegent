// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    view: String,
    team: Option<i64>,
    project: Option<i64>,
    before: Option<String>,
}

#[derive(FromMysqlRow, Serialize)]
struct Card {
    id: String,
    team: i64,
    agent: String,
    project: String,
    project_name: String,
    requester: String,
    status: String,
    unread: i32,
    device: Option<String>,
    model: Option<String>,
}
const LIVE: &str = "p.resource_type='project' AND p.status='active' AND (p.deleted_at IS NULL OR p.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))";
const PAGE: usize = 25;

#[brz_http_server::get("/api/v1/agent-project-agreements",group=project_coordination)]
async fn agreements(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: SessionUser,
    query: Query<List>,
) -> Result<Value, FastApiError> {
    transaction_outcome::run(
        &mysql,
        async |tx| {
            let result = list(tx, state, user.id, query.0).await?;
            Ok::<_, FastApiError>(Completion::Commit(result))
        },
        FastApiError::internal,
    )
    .await
}

async fn list(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    user: i32,
    q: List,
) -> Result<Value, FastApiError> {
    let team = q.team.unwrap_or_default();
    let project = q.project.unwrap_or_default();
    if q.view == "count" {
        let rows:Vec<(i64,)>=tx.fetch_all(format!("SELECT r.id FROM agent_project_agreements r JOIN kinds k ON k.id=r.team_id AND k.user_id=r.owner_id AND k.is_active=TRUE AND k.kind='Team'
        JOIN loop_items p ON p.id=CAST(r.project_id AS CHAR) AND {LIVE} WHERE r.owner_id=? AND r.status='pending' AND r.latest=1 AND r.unread=1 LIMIT 100"),(user,)).await.map_err(internal_error)?;
        return Ok(json!({"count":rows.len()}));
    }
    let filter = match q.view.as_str() {
        "terms" | "policy" | "joined" | "team" => {
            let (owner, _) = available_team(tx, team, user, false).await?;
            if q.view == "terms" {
                manager(tx, state, project, user).await?;
                let mut p = policy(tx, team, owner).await?;
                if owner == user {
                    p.automatic = 1
                } else {
                    p.device = None;
                    p.model = None;
                    if exited(tx, team, project, owner).await? {
                        p.automatic = 0
                    }
                }
                return Ok(json!(p));
            }
            if owner != user {
                return Err(denied());
            }
            if q.view == "policy" {
                return Ok(json!(policy(tx, team, owner).await?));
            }
            if q.view == "joined" {
                return joined(tx, team, owner, q.before).await;
            }
            format!("r.team_id={team} AND r.owner_id={user} AND r.status='pending' AND r.latest=1")
        }
        "inbox" => format!("r.owner_id={user} AND r.status='pending' AND r.latest=1"),
        "project" => {
            manager(tx, state, project, user).await?;
            format!("r.project_id={project} AND r.latest=1 AND r.status IN ('pending','rejected')")
        }
        _ => return Err(denied()),
    };
    let before = q
        .before
        .as_deref()
        .map(number)
        .transpose()?
        .unwrap_or(i64::MAX);
    let index = match q.view.as_str() {
        "inbox" => "owner_queue",
        "team" => "team_inbox",
        _ => "project_inbox",
    };
    let rows:Vec<Card>=tx.fetch_all(format!("SELECT CAST(r.id AS CHAR) id,r.team_id team,k.name agent,p.id project,COALESCE(p.name,p.title,p.id) project_name,u.user_name requester,r.status,CAST(r.unread AS SIGNED) unread,d.name device,m.name model
 FROM agent_project_agreements r FORCE INDEX ({index}) JOIN kinds k ON k.id=r.team_id AND k.user_id=r.owner_id AND k.is_active=TRUE AND k.kind='Team'
 JOIN users u ON u.id=r.requester_id JOIN loop_items p ON p.id=CAST(r.project_id AS CHAR) AND {LIVE}
 LEFT JOIN kinds d ON d.id=r.device_id LEFT JOIN kinds m ON m.id=r.model_id
 WHERE {filter} AND r.id<? ORDER BY r.id DESC LIMIT {}",PAGE+1),(before,)).await.map_err(internal_error)?;
    Ok(page(rows))
}
fn page(mut rows: Vec<Card>) -> Value {
    let more = rows.len() > PAGE;
    rows.truncate(PAGE);
    json!({"items":rows,"next":if more{rows.last().map(|v|&v.id)}else{None}})
}
async fn joined(
    tx: &mut MysqlTransactionService,
    team: i64,
    owner: i32,
    before: Option<String>,
) -> Result<Value, FastApiError> {
    let device = resource_scope_sql("k", "d");
    let model = resource_scope_sql("k", "m");
    let rows:Vec<Card>=tx.fetch_all(format!("SELECT a.id,k.id team,k.name agent,p.id project,COALESCE(p.name,p.title,p.id) project_name,'' requester,'joined' status,0 unread,d.name device,m.name model
 FROM loop_items a FORCE INDEX (idx_agent_projects) JOIN kinds k ON k.id=? JOIN loop_items p ON p.id=a.cloud_project_id AND {LIVE}
 LEFT JOIN resource_members g ON g.resource_type='CollaborationAgent' AND g.resource_id=k.id AND g.entity_type='project' AND g.entity_id=p.id COLLATE utf8mb4_unicode_ci AND g.invited_by_user_id=? AND g.status='approved'
 LEFT JOIN resource_members dr FORCE INDEX (idx_resource_members_entity_lookup) ON dr.entity_type='agent_grant' AND dr.entity_id=CAST(g.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AND dr.resource_type='CollaborationAgentDevice' AND dr.status='approved'
 LEFT JOIN resource_members mr FORCE INDEX (idx_resource_members_entity_lookup) ON mr.entity_type='agent_grant' AND mr.entity_id=CAST(g.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AND mr.resource_type='CollaborationAgentModel' AND mr.status='approved'
 LEFT JOIN kinds d ON d.id=dr.resource_id AND dr.invited_by_user_id=k.user_id AND d.kind='Device' AND {device}
 LEFT JOIN kinds m ON m.id=mr.resource_id AND mr.invited_by_user_id=k.user_id AND m.kind='Model' AND {model}
 WHERE {BOUND} AND (? IS NULL OR a.id<?) ORDER BY a.id DESC LIMIT {}",PAGE+1),(team,owner,team.to_string(),before.as_deref(),before.as_deref())).await.map_err(internal_error)?;
    Ok(page(rows))
}
