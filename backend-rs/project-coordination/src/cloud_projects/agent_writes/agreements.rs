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
async fn lock_manager(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project: i64,
    actor: i32,
) -> Result<i64, FastApiError> {
    // Lock the direct and inherited authority sources before the role snapshot.
    let _: Vec<(i64,)> = tx.fetch_all("SELECT parent.id FROM loop_items p
        JOIN resource_members parent ON parent.resource_type='CloudProject' AND parent.resource_id=?
            AND parent.entity_type='workspace' AND parent.status='approved'
        JOIN kinds w ON w.id=CAST(parent.entity_id AS SIGNED)
        LEFT JOIN resource_members direct ON direct.resource_type='CloudProject' AND direct.resource_id=parent.resource_id
            AND direct.entity_type='user' AND direct.entity_id=?
        LEFT JOIN resource_members inherited ON inherited.resource_type='Workspace' AND inherited.resource_id=w.id
            AND inherited.entity_type='user' AND inherited.entity_id=?
        WHERE p.id=? AND p.resource_type='project' FOR SHARE",
        (project,actor.to_string(),actor.to_string(),project.to_string())).await.map_err(internal_error)?;
    manager(tx, state, project, actor).await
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
    Ok(tx
        .fetch_optional(
            format!(
                "SELECT CAST(p.json->>'$.version' AS SIGNED) version,
        CAST(p.json->>'$.automatic' AS SIGNED) automatic,
        CAST(d.id AS CHAR) device,CAST(m.id AS CHAR) model,d.name device_name,m.name model_name
        FROM kinds p JOIN kinds k ON k.id=? AND k.user_id=p.user_id
        LEFT JOIN kinds d ON d.id=p.json->'$.device' AND d.kind='Device' AND {device}
        LEFT JOIN kinds m ON m.id=p.json->'$.model' AND m.kind='Model' AND {model}
        WHERE p.name=? AND p.kind='AgentProjectPolicy' AND p.namespace='agent-project'
        AND p.user_id=? AND p.is_active=1 FOR SHARE"
            ),
            (team, team.to_string(), owner),
        )
        .await
        .map_err(internal_error)?
        .unwrap_or_default())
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
pub(super) mod records;
use records::current;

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
    if let Some(cancellations) = pending
        && let Err(error) = cancellations.publish(state).await
    {
        tracing::error!(%error, "Unable to publish committed agent departure cancellations");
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
    // Withdrawal only needs project authority, even after a personal share is revoked.
    let (owner, name) = if matches!(&cmd.action, Action::Withdraw { .. }) {
        tx.fetch_optional(
            "SELECT user_id,name FROM kinds WHERE id=? AND kind='Team' FOR UPDATE",
            (team,),
        )
        .await
        .map_err(internal_error)?
        .ok_or_else(denied)?
    } else {
        available_team(tx, team, actor, true).await?
    };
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
            let value =
                json!({"version":version+1,"automatic":i32::from(automatic),"device":d,"model":m})
                    .to_string();
            if version == 0 {
                tx.execute("INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at)
                    VALUES (?,'AgentProjectPolicy',?,'agent-project',?,1,NOW(),NOW())",
                    (owner,team.to_string(),value)).await.map_err(internal_error)?;
            } else {
                tx.execute(
                    "UPDATE kinds SET json=?,updated_at=NOW() WHERE user_id=? AND name=?
                    AND namespace='agent-project' AND kind='AgentProjectPolicy' AND is_active=1",
                    (value, owner, team.to_string()),
                )
                .await
                .map_err(internal_error)?;
            }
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
            let workspace = lock_manager(tx, state, project, actor).await?;
            let previous = current(tx, team, project, owner).await?;
            if previous.as_ref().is_some_and(|r| r.0 == "pending") {
                return Err(stale());
            }
            let left = previous.is_some_and(|r| r.1 == 1);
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
            let id = records::start(
                tx,
                team,
                project,
                owner,
                actor,
                json!({"device":d,"model":m,"review":i32::from(left)}),
                false,
            )
            .await?;
            if !immediate {
                return Ok((json!({"status":"pending"}), None));
            }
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
            let r = records::pending(tx, team, owner, id).await?;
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
                    let workspace = lock_manager(tx, state, r.project_id, r.requester_id).await?;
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
            records::decide(tx, id, status, actor, None).await?;
            Ok((json!({"status":status}), None))
        }
    }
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
