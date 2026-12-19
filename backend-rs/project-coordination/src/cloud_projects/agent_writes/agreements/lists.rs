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
    #[serde(skip)]
    page_id: String,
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
// Numeric project keys must use the indexed column's collation, even when the
// connection has another default. Reject noncanonical text after the lookup.
const PROJECT_KEY: &str = "p.id=CONCAT(CAST(r.entity_id AS SIGNED))
    AND CAST(p.id AS BINARY)=CAST(r.entity_id AS BINARY)";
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
    let relation = records::RELATION;
    let terms = records::TERMS;
    let live = "JOIN kinds k ON k.id=r.resource_id AND k.user_id=c.user_id AND k.is_active=1 AND k.kind='Team'";
    if q.view == "count" {
        let rows:Vec<(i64,)>=tx.fetch_all(format!("SELECT c.id FROM kinds c FORCE INDEX (ix_kinds_user_kind_ns_active)
          JOIN resource_members r ON r.id=CAST(c.name AS SIGNED) AND {relation} AND r.status='pending'
          {live} JOIN loop_items p ON {PROJECT_KEY} AND {LIVE}
          WHERE c.user_id=? AND c.kind='AgentProjectTerms' AND c.namespace='unread' AND c.is_active=1 LIMIT 100"),(user,)).await.map_err(internal_error)?;
        return Ok(json!({"count":rows.len()}));
    }
    match q.view.as_str() {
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
                    if current(tx, team, project, owner)
                        .await?
                        .is_some_and(|r| r.1 == 1)
                    {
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
        }
        "inbox" => (),
        "project" => {
            manager(tx, state, project, user).await?;
        }
        _ => return Err(denied()),
    }
    let before = q
        .before
        .as_deref()
        .map(number)
        .transpose()?
        .unwrap_or(i64::MAX);
    let limit = PAGE + 1;
    let inbox = q.view == "inbox";
    let cursor = if inbox { "c.id" } else { "r.id" };
    let columns = format!(
        "CAST(c.id AS CHAR) id,{cursor} cursor_id,k.id team,k.name agent,p.id project,
        COALESCE(p.name,p.title,p.id) project_name,u.user_name requester,r.status,
        CAST(c.namespace='unread' AS SIGNED) unread,d.name device,m.name model"
    );
    let joins = format!(
        "{live} JOIN loop_items p ON {PROJECT_KEY} AND {LIVE}
        JOIN users u ON u.id=r.invited_by_user_id
        LEFT JOIN kinds d ON d.id=CAST(NULLIF(c.json->>'$.device','null') AS SIGNED)
        LEFT JOIN kinds m ON m.id=CAST(NULLIF(c.json->>'$.model','null') AS SIGNED)"
    );
    let queue = |state: &str| {
        let (from,filter)=match q.view.as_str(){
            "inbox"=>("kinds c FORCE INDEX (ix_kinds_user_kind_ns_active) JOIN resource_members r ON r.id=CAST(c.name AS SIGNED)".to_owned(),
                format!("c.user_id={user} AND c.namespace='{state}' AND r.status='pending'")),
            "team"=>(format!("resource_members r FORCE INDEX (idx_resource_members_resource_status) JOIN kinds c ON {terms}"),
                format!("r.resource_id={team} AND c.user_id={user} AND r.status='pending'")),
            _=>(format!("resource_members r FORCE INDEX (idx_resource_members_entity_lookup) JOIN kinds c ON {terms}"),
                format!("r.entity_id='{project}' AND r.status='{state}'")),
        };
        format!("(SELECT {columns} FROM {from} {joins} WHERE {relation} AND c.kind='AgentProjectTerms' AND c.is_active=1
            AND {filter} AND {cursor}<{before} ORDER BY {cursor} DESC LIMIT {limit})")
    };
    // Each range has an equality prefix followed by the implicit primary key.
    let ranges = match q.view.as_str() {
        "inbox" => vec![queue("unread"), queue("read")],
        "project" => vec![queue("pending"), queue("rejected")],
        _ => vec![queue("pending")],
    }
    .join(" UNION ALL ");
    let rows:Vec<Card>=tx.fetch_all(format!("SELECT id,CAST(cursor_id AS CHAR) page_id,team,agent,project,project_name,requester,status,unread,device,model FROM ({ranges}) cards ORDER BY cursor_id DESC LIMIT {limit}"),()).await.map_err(internal_error)?;
    Ok(page(rows))
}
fn page(mut rows: Vec<Card>) -> Value {
    let more = rows.len() > PAGE;
    rows.truncate(PAGE);
    json!({"items":rows,"next":if more{rows.last().map(|v|&v.page_id)}else{None}})
}
async fn joined(
    tx: &mut MysqlTransactionService,
    team: i64,
    owner: i32,
    before: Option<String>,
) -> Result<Value, FastApiError> {
    let device = resource_scope_sql("k", "d");
    let model = resource_scope_sql("k", "m");
    let rows:Vec<Card>=tx.fetch_all(format!("SELECT a.id,a.id page_id,k.id team,k.name agent,p.id project,COALESCE(p.name,p.title,p.id) project_name,'' requester,'joined' status,0 unread,d.name device,m.name model
 FROM loop_items a FORCE INDEX (idx_agent_projects) JOIN kinds k ON k.id=? JOIN loop_items p ON p.id=a.cloud_project_id AND {LIVE}
 LEFT JOIN resource_members g ON g.resource_type='CollaborationAgent' AND g.resource_id=k.id AND g.entity_type='project' AND g.entity_id=p.id COLLATE utf8mb4_unicode_ci AND g.invited_by_user_id=? AND g.status='approved'
 LEFT JOIN resource_members dr FORCE INDEX (idx_resource_members_entity_lookup) ON dr.entity_type='agent_grant' AND dr.entity_id=CAST(g.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AND dr.resource_type='CollaborationAgentDevice' AND dr.status='approved'
 LEFT JOIN resource_members mr FORCE INDEX (idx_resource_members_entity_lookup) ON mr.entity_type='agent_grant' AND mr.entity_id=CAST(g.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AND mr.resource_type='CollaborationAgentModel' AND mr.status='approved'
 LEFT JOIN kinds d ON d.id=dr.resource_id AND dr.invited_by_user_id=k.user_id AND d.kind='Device' AND {device}
 LEFT JOIN kinds m ON m.id=mr.resource_id AND mr.invited_by_user_id=k.user_id AND m.kind='Model' AND {model}
 WHERE {BOUND} AND (? IS NULL OR a.id<?) ORDER BY a.id DESC LIMIT {}",PAGE+1),(team,owner,team.to_string(),before.as_deref(),before.as_deref())).await.map_err(internal_error)?;
    Ok(page(rows))
}
