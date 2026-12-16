// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The Team row serializes invitations, policy changes, decisions and departures.
//! Only the grant and binding tables confer authority. Agreements record intent.
use super::*;
use crate::{
    agent_authorization::agent_access,
    loop_item_executions::{
        agent_offer::resource_scope_sql,
        revocation::{PendingCancellations, revoke_deleted_agent_work},
    },
};
use brz_http_server::Query;
use serde::{Deserialize, Serialize};
use wegent_identity::auth::SessionUser;
mod grants;
mod lists;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Policy {
        version: i64,
        automatic: bool,
        device: Option<String>,
        model: Option<String>,
    },
    Invite {
        project: String,
        version: i64,
        device: bool,
        model: bool,
    },
    Read {
        id: String,
    },
    Accept {
        id: String,
    },
    Reject {
        id: String,
    },
    Withdraw {
        id: String,
    },
    Leave {
        project: String,
        binding: String,
    },
}
#[derive(Deserialize)]
struct Command {
    team: i64,
    #[serde(flatten)]
    action: Action,
}

#[derive(FromMysqlRow, Serialize, Default)]
struct Policy {
    version: i64,
    automatic: i32,
    device: Option<String>,
    model: Option<String>,
    device_name: Option<String>,
    model_name: Option<String>,
}

fn stale() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Invitation or authority changed. Refresh and review again.",
    )
}
fn denied() -> FastApiError {
    FastApiError::forbidden("Agent agreement access denied")
}
fn number(value: &str) -> Result<i64, FastApiError> {
    value
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == value)
        .ok_or_else(stale)
}
async fn manager(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project: i64,
    actor: i32,
) -> Result<i64, FastApiError> {
    let query = TransactionView::new(tx, &state.mysql);
    BoardSnapshotRepository::new(&query)
        .require_cloud_project_role(project, actor)
        .await
        .map_err(internal_error)?
        .filter(|access| has_permission(&access.role, "Maintainer"))
        .and_then(|a| a.workspace_id)
        .ok_or_else(denied)
}
async fn available_team(
    tx: &mut MysqlTransactionService,
    team: i64,
    actor: i32,
    write: bool,
) -> Result<(i32, String), FastApiError> {
    let lock = if write { "UPDATE" } else { "SHARE" };
    tx.fetch_optional(format!("SELECT k.user_id,k.name FROM kinds k JOIN users u ON u.id=k.user_id AND u.is_active=TRUE JOIN users requester ON requester.id={actor} AND requester.is_active=TRUE WHERE k.id=? AND {} FOR {lock} OF k",agent_access(actor,false)),(team,)).await.map_err(internal_error)?.ok_or_else(denied)
}
async fn policy(
    tx: &mut MysqlTransactionService,
    team: i64,
    owner: i32,
) -> Result<Policy, FastApiError> {
    let device = resource_scope_sql("k", "d");
    let model = resource_scope_sql("k", "m");
    Ok(tx.fetch_optional(format!("SELECT p.version,CAST(p.automatic AS SIGNED) AS automatic,CAST(d.id AS CHAR) AS device,CAST(m.id AS CHAR) AS model,d.name AS device_name,m.name AS model_name
        FROM agent_project_policies p JOIN kinds k ON k.id=p.team_id AND k.user_id=p.owner_id
        LEFT JOIN kinds d ON d.id=p.device_id AND d.kind='Device' AND {device}
        LEFT JOIN kinds m ON m.id=p.model_id AND m.kind='Model' AND {model}
        WHERE p.team_id=? AND p.owner_id=? FOR SHARE"),(team,owner)).await.map_err(internal_error)?.unwrap_or_default())
}
struct Agent {
    owner: i32,
    team: i64,
    name: String,
}

#[derive(FromMysqlRow)]
struct Request {
    id: i64,
    project_id: i64,
    requester_id: i32,
    device_id: Option<i64>,
    model_id: Option<i64>,
}
fn matches_terms(p: &Policy, r: &Request) -> bool {
    let allowed = |id: Option<i64>, value: &Option<String>| {
        id.is_none_or(|v| value.as_deref().and_then(|s| number(s).ok()) == Some(v))
    };
    allowed(r.device_id, &p.device) && allowed(r.model_id, &p.model)
}
fn auto(p: &Policy, owner: i32, actor: i32, left: bool) -> bool {
    owner == actor || (p.automatic == 1 && !left)
}
const BOUND:&str="a.resource_type='chat_agent' AND CAST(JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.wegent_team_id')) AS CHAR(24))=? AND a.status='active'
 AND (a.deleted_at IS NULL OR a.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))";
const REQUEST: &str =
    "SELECT id,project_id,requester_id,device_id,model_id FROM agent_project_agreements";

#[brz_http_server::post("/api/v1/agent-project-agreements",group=project_coordination)]
async fn change_agreement(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] actor: SessionUser,
    body: Command,
) -> Result<Value, FastApiError> {
    let (result, pending) = transaction_outcome::run(
        &mysql,
        async |tx| {
            let result = change(tx, state, &actor.0, body).await?;
            Ok::<_, FastApiError>(Completion::Commit(result))
        },
        FastApiError::internal,
    )
    .await?;
    if let Some(p) = pending {
        p.publish(state).await.map_err(internal_error)?;
    }
    Ok(result)
}
type Outcome = Result<(Value, Option<PendingCancellations>), FastApiError>;
async fn change(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    user: &UserRow,
    cmd: Command,
) -> Outcome {
    let team = cmd.team;
    let actor = user.id;
    let (owner, name) = available_team(tx, team, actor, true).await?;
    match cmd.action {
        Action::Policy {
            version,
            automatic,
            device,
            model,
        } => {
            if actor != owner || version != policy(tx, team, owner).await?.version {
                return Err(stale());
            }
            let d = device.as_deref().map(number).transpose()?;
            let m = model.as_deref().map(number).transpose()?;
            tx.execute("INSERT INTO agent_project_policies (team_id,owner_id,automatic,device_id,model_id,version) VALUES (?,?,?,?,?,1)
        ON DUPLICATE KEY UPDATE owner_id=VALUES(owner_id),automatic=VALUES(automatic),device_id=VALUES(device_id),model_id=VALUES(model_id),version=version+1",(team,owner,i32::from(automatic),d,m)).await.map_err(internal_error)?;
            let saved = policy(tx, team, owner).await?;
            if saved.device != device || saved.model != model {
                return Err(stale());
            }
            Ok((json!(saved), None))
        }
        Action::Leave { project, binding } => {
            if owner != actor {
                return Err(denied());
            }
            grants::leave(tx, state, team, owner, number(&project)?, binding).await
        }
        Action::Invite {
            project,
            version,
            device,
            model,
        } => {
            let project = number(&project)?;
            let p = policy(tx, team, owner).await?;
            if p.version != version {
                return Err(stale());
            }
            let workspace = manager(tx, state, project, actor).await?;
            let previous: Option<(String, i32, i32)> = tx.fetch_optional("SELECT status,owner_id,CAST(review_required AS SIGNED) FROM agent_project_agreements WHERE team_id=? AND project_id=? AND latest=1 FOR UPDATE",(team,project)).await.map_err(internal_error)?;
            if previous
                .as_ref()
                .is_some_and(|r| r.0 == "pending" && r.1 == owner)
            {
                return Err(stale());
            }
            let left = previous.is_some_and(|(_, id, review)| id == owner && review == 1);
            let immediate = auto(&p, owner, actor, left);
            let select = |want: bool, offered: Option<String>| {
                if want {
                    number(&offered.ok_or_else(stale)?).map(Some)
                } else {
                    Ok(None)
                }
            };
            let d = select(device, p.device)?;
            let m = select(model, p.model)?;
            grants::unbound(tx, team, project).await?;
            supersede(tx, team, project).await?;
            let inserted=tx.execute("INSERT INTO agent_project_agreements(team_id,project_id,owner_id,requester_id,device_id,model_id,status,unread,review_required) VALUES (?,?,?,?,?,?,'pending',1,?)",(team,project,owner,actor,d,m,i32::from(left))).await.map_err(internal_error)?;
            if !immediate {
                return Ok((json!({"status":"pending"}), None));
            }
            let id = i64::try_from(inserted.last_insert_id).map_err(|_| stale())?;
            let request = Request {
                id,
                project_id: project,
                requester_id: actor,
                device_id: d,
                model_id: m,
            };
            grants::accept(
                tx,
                state,
                user,
                Agent { owner, team, name },
                workspace,
                request,
            )
            .await
        }
        action => {
            let id = match &action {
                Action::Accept { id }
                | Action::Read { id }
                | Action::Reject { id }
                | Action::Withdraw { id } => number(id)?,
                _ => unreachable!(),
            };
            let r: Request = tx.fetch_optional(format!("{REQUEST} WHERE team_id=? AND id=? AND owner_id=? AND status='pending' AND latest=1 FOR UPDATE"),(team,id,owner)).await.map_err(internal_error)?.ok_or_else(stale)?;
            if matches!(action, Action::Withdraw { .. }) {
                manager(tx, state, r.project_id, actor).await?;
            } else if actor != owner {
                return Err(denied());
            }
            let status = match action {
                Action::Accept { .. } => {
                    if !matches_terms(&policy(tx, team, owner).await?, &r) {
                        return Err(stale());
                    }
                    available_team(tx, team, r.requester_id, true).await?;
                    let workspace = manager(tx, state, r.project_id, r.requester_id).await?;
                    grants::unbound(tx, team, r.project_id).await?;
                    return grants::accept(
                        tx,
                        state,
                        user,
                        Agent { owner, team, name },
                        workspace,
                        r,
                    )
                    .await;
                }
                Action::Reject { .. } => "rejected",
                Action::Withdraw { .. } => "withdrawn",
                _ => "pending",
            };
            tx.execute(
                "UPDATE agent_project_agreements SET status=?,unread=0 WHERE id=?",
                (status, id),
            )
            .await
            .map_err(internal_error)?;
            Ok((json!({"status":status}), None))
        }
    }
}

async fn exited(
    tx: &mut MysqlTransactionService,
    team: i64,
    project: i64,
    owner: i32,
) -> Result<bool, FastApiError> {
    let last: Option<(i64,)> = tx.fetch_optional("SELECT id FROM agent_project_agreements WHERE team_id=? AND project_id=? AND owner_id=? AND latest=1 AND review_required=1 FOR SHARE",(team,project,owner)).await.map_err(internal_error)?;
    Ok(last.is_some())
}
async fn supersede(
    tx: &mut MysqlTransactionService,
    team: i64,
    project: i64,
) -> Result<(), FastApiError> {
    tx.execute("UPDATE agent_project_agreements SET latest=NULL WHERE team_id=? AND project_id=? AND latest=1",(team,project)).await.map_err(internal_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn agreements_require_consent_after_departure_and_exact_resource_identity() {
        let mut p = Policy::default();
        assert!(!auto(&p, 7, 8, false));
        p.automatic = 1;
        assert!(auto(&p, 7, 8, false));
        assert!(!auto(&p, 7, 8, true));
        let r = Request {
            id: 1,
            project_id: 1001,
            requester_id: 8,
            device_id: Some(15),
            model_id: None,
        };
        assert!(!matches_terms(&p, &r));
        p.device = Some("15".into());
        assert!(matches_terms(&p, &r));
        p.device = Some("16".into());
        assert!(!matches_terms(&p, &r));
        assert!(
            serde_json::from_value::<Command>(
                json!({"action":"accept","id":"1","team":5,"model":"12"})
            )
            .is_err()
        );
        assert!(serde_json::from_value::<Command>(json!({"action":"invite","team":5,"version":0,"device":false,"model":true,"project":"1001"})).is_ok());
    }
}
