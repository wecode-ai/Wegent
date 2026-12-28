// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Mutations of a project-owned collaboration group. The project lock is
//! shared with Agent removal and the group lock protects its version check.
mod bindings;
mod input;
#[cfg(test)]
mod tests;
mod workspace;

use brz_http_server::{Response, StatusCode};
use brz_mysql::{
    FromMysqlRow, Json, Mysql, MysqlResult, MysqlRow, MysqlTransaction, MysqlTransactionService,
    RequestMysql,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use wegent_backend_persistence::{
    sql_support::{
        StatementArg::{Int, Str},
        quote_sql_literal as literal,
    },
    transaction_outcome::{self, Completion},
};
use wegent_identity::auth::{
    TransactionSessionUser, session_auth_error, session_user_in_transaction,
};
use wegent_python_compat::py_str_set_order::PyStrPairSetOrder;

use super::{
    WORKSPACE_ID_COLUMN, cloud_project_not_found,
    collaboration_groups::{CollaborationGroupItem, CollaborationGroupRow, group_response},
    internal_error, members,
};
use crate::{
    ProjectState,
    board_snapshot::repository::{BoardSnapshotRepository, has_permission},
    http_compat::FastApiError,
    json_compat::python_json_value,
    loop_item_executions::{
        PendingCancellations, TransactionView, revoke_unauthorized_project_work,
    },
};
use input::{Document, Input, Member};

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/collaboration-groups", group = project_coordination)]
async fn create_project_collaboration_group(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    write_group(state, &mysql, project_id, None, user, body).await
}

#[brz_http_server::patch("/api/v1/cloud-projects/:project_id/collaboration-groups/:group_id", group = project_coordination)]
async fn update_project_collaboration_group(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    group_id: &str,
    #[auth] user: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    write_group(state, &mysql, project_id, Some(group_id), user, body).await
}

struct Saved {
    project: i64,
    workspace: i64,
    id: i64,
    before_commit: Option<CollaborationGroupItem>,
    pending: PendingCancellations,
}

async fn write_group(
    state: &ProjectState,
    mysql: &RequestMysql<'_>,
    path: &str,
    group: Option<&str>,
    user: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let saved = transaction_outcome::run(
        mysql,
        async |tx| save_on(tx, state, path, group, user, body).await,
        FastApiError::internal,
    )
    .await?;
    saved.pending.publish(state).await.map_err(internal_error)?;
    let status = if saved.before_commit.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    // Use the writer for the refresh even when read replicas lag.
    let (refreshed, lease) = transaction_outcome::run_until_response(
        &state.mysql,
        move |tx| {
            Box::pin(async move {
                let item = refresh(tx, saved.id, saved.workspace, saved.project).await?;
                Ok(Completion::Rollback(item))
            })
        },
        FastApiError::internal,
    )
    .await;
    let result = saved.before_commit.unwrap_or(refreshed?);
    Ok(Response::owned_bytes(
        status,
        lease.hold(serde_json::to_vec(&result).map_err(|_| FastApiError::internal())?),
    )
    .content_type("application/json"))
}

fn parse_path_id(value: &str, field: &str) -> Result<i64, FastApiError> {
    value.parse().map_err(|_| {
        FastApiError::request_validation(json!([{
            "type":"int_parsing",
            "loc":["path",field],
            "msg":"Input should be a valid integer, unable to parse string as an integer",
            "input":value
        }]))
    })
}

async fn save_on(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    path: &str,
    group: Option<&str>,
    user: TransactionSessionUser,
    body: Value,
) -> Result<Completion<Saved>, FastApiError> {
    let caller = session_user_in_transaction(tx, &user.user_name)
        .await
        .map_err(session_auth_error)?;
    let project = parse_path_id(path, "project_id")?;
    let id = group.map(|v| parse_path_id(v, "group_id")).transpose()?;
    let (input, version) = Input::parse(body, id.is_some())?;
    let db = TransactionView::new(tx, &state.mysql);
    let workspace = authorize_and_lock(&db, project, caller.id).await?;
    let current = if let Some(id) = id {
        Some(owned_group(&db, project, id).await?)
    } else {
        None
    };
    let previous = current
        .as_ref()
        .and_then(|r| r.json.as_ref())
        .map(|v| v.0.to_value())
        .unwrap_or_default();
    let item = current
        .as_ref()
        .map(|r| group_response(r, workspace, &project.to_string()))
        .transpose()?;
    if item.as_ref().is_some_and(|x| x.version != version) {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Collaboration group was updated by another request",
        ));
    }
    let rename = input
        .name
        .as_ref()
        .filter(|name| item.as_ref().is_none_or(|it| it.name != **name));
    if let Some(name) = rename {
        check_available(&db, project, name, id).await?;
    }
    let rename = rename.is_some();
    let mut doc = input.merge(item.as_ref(), &previous, version)?;
    if doc.validate_roster {
        validate_members(
            &db,
            state,
            project,
            workspace,
            &doc,
            caller.id,
            item.as_ref(),
        )
        .await?;
    }
    doc.capture_template_source();
    drop(db);
    let saved = if let Some(id) = id {
        update(tx, id, rename, &doc).await.map_err(internal_error)?;
        let before_commit = refresh(tx, id, workspace, project).await?;
        let pending = revoke_unauthorized_project_work(tx, state, project, caller.id, None, None)
            .await
            .map_err(internal_error)?;
        Saved {
            project,
            workspace,
            id,
            before_commit: Some(before_commit),
            pending,
        }
    } else {
        let id = insert(tx, "project", project, caller.id, &doc)
            .await
            .map_err(internal_error)?;
        Saved {
            project,
            workspace,
            id,
            before_commit: None,
            pending: PendingCancellations::default(),
        }
    };
    Ok(Completion::Commit(saved))
}

async fn authorize_and_lock(
    mysql: &impl Mysql,
    project: i64,
    user_id: i32,
) -> Result<i64, FastApiError> {
    let repo = BoardSnapshotRepository::new(mysql);
    let access = repo
        .require_cloud_project_role(project, user_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    if !has_permission(&access.role, "Maintainer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    let lock_sql = format!(
        "SELECT {WORKSPACE_ID_COLUMN} FROM loop_items WHERE loop_items.id = \
         '{project}' AND loop_items.resource_type IN ('project') LIMIT 1 FOR UPDATE"
    );
    let locked: Option<MysqlRow> = mysql
        .fetch_optional(lock_sql, ())
        .await
        .map_err(internal_error)?;
    locked
        .ok_or_else(|| FastApiError::not_found("Project not found"))?
        .get("anon_1")
        .map_err(internal_error)?
        .ok_or_else(|| invalid("Project is not attached to a Workspace"))
}

const JOIN_GRANT: &str = "FROM kinds INNER JOIN resource_members ON resource_members.resource_id = kinds.id AND \
         resource_members.resource_type = 'CollaborationGroup'";
fn approved(project: i64) -> String {
    format!(
        "kinds.is_active IS true AND resource_members.entity_type = 'project' AND \
         resource_members.entity_id = '{project}' AND resource_members.status = 'approved'"
    )
}

async fn owned_group(
    mysql: &impl Mysql,
    project: i64,
    id: i64,
) -> Result<CollaborationGroupRow, FastApiError> {
    mysql
        .fetch_optional(
            format!(
                "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at {JOIN_GRANT} WHERE kinds.id = {id} AND kinds.kind = \
         'CollaborationGroup' AND kinds.namespace = 'projects/{project}' AND {} LIMIT 1 FOR \
         UPDATE",
                approved(project)
            ),
            (),
        )
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::NOT_FOUND,
                "Project-owned collaboration group not found",
            )
        })
}

async fn check_available(
    mysql: &impl Mysql,
    project: i64,
    name: &str,
    exclude: Option<i64>,
) -> Result<(), FastApiError> {
    let except = exclude
        .map(|id| format!(" AND kinds.id != {id}"))
        .unwrap_or_default();
    let sql = format!(
        "SELECT kinds.id AS kinds_id {JOIN_GRANT} WHERE kinds.kind = 'CollaborationGroup' AND \
         kinds.name = {} AND {}{except} LIMIT 1",
        literal(name),
        approved(project)
    );
    let found: Option<(i64,)> = mysql
        .fetch_optional(sql, ())
        .await
        .map_err(internal_error)?;
    if found.is_some() {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Collaboration group name already exists in this owner scope",
        ));
    }
    Ok(())
}

fn invalid(msg: &str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, msg)
}
fn identity(m: &Member) -> (&str, &str) {
    (&m.kind, &m.id)
}

fn identities(doc: &Document) -> Result<Vec<(String, String)>, FastApiError> {
    let ids: HashSet<_> = doc.members.iter().map(identity).collect();
    if ids.len() != doc.members.len() {
        return Err(invalid("Collaboration group members must be unique"));
    }
    let leader = identity(&doc.leader);
    if !ids.contains(&leader) {
        return Err(invalid(
            "Leader must be a member of the collaboration group",
        ));
    }
    let mut assignees = doc
        .stages
        .iter()
        .filter_map(|s| s.assignee.as_ref())
        .map(identity);
    if assignees.clone().any(|a| !ids.contains(&a)) {
        return Err(invalid(
            "Collaboration group stage assignee must be a group member",
        ));
    }
    if assignees.any(|a| a == leader) {
        return Err(invalid("Collaboration group leader cannot execute a stage"));
    }
    let mut order = PyStrPairSetOrder::new();
    for (kind, id) in doc.members.iter().map(identity) {
        order.add(kind, id);
    }
    Ok(order.order())
}

async fn validate_members(
    mysql: &impl Mysql,
    state: &ProjectState,
    project: i64,
    workspace: i64,
    doc: &Document,
    actor: i32,
    previous: Option<&CollaborationGroupItem>,
) -> Result<(), FastApiError> {
    let old: std::collections::HashMap<_, _> = previous
        .into_iter()
        .flat_map(|g| &g.members)
        .filter(|m| m["kind"] == "agent")
        .filter_map(|m| Some((m["id"].as_str()?, m.get("model_override")?)))
        .collect();
    let changed: HashSet<_> = doc
        .members
        .iter()
        .filter(|m| {
            m.kind == "agent" && old.get(m.id.as_str()).copied() != m.model_override.as_ref()
        })
        .map(|m| m.id.as_str())
        .collect();
    let ids = identities(doc)?;
    let agents = ids
        .iter()
        .filter_map(|(kind, id)| (kind == "agent").then_some(id.as_str()))
        .collect::<Vec<_>>();
    if !changed.is_empty() {
        check_model_edits(mysql, state, project, actor, &changed).await?;
    }
    let available = available_agents(mysql, project, workspace, &agents)
        .await
        .map_err(internal_error)?;
    let users = if ids.iter().any(|(kind, _)| kind == "human") {
        let row = members::project_entity(mysql, project)
            .await
            .map_err(internal_error)?
            .ok_or_else(cloud_project_not_found)?;
        let mode = row
            .metadata
            .as_ref()
            .and_then(|m| m.0.value.as_ref())
            .map_or("inherit", |m| m.membership_mode());
        members::active_project_participant_ids(mysql, project, row.workspace_id, mode, "Developer")
            .await
            .map_err(internal_error)?
    } else {
        HashSet::new()
    };
    for (kind, id) in ids {
        if kind == "agent" {
            if !available.contains(&id) {
                return Err(invalid("Agent is not available in this Project"));
            }
        } else if !id
            .trim()
            .parse::<i32>()
            .is_ok_and(|user| users.contains(&user))
        {
            return Err(invalid("Human is not available in this Project"));
        }
    }
    Ok(())
}

async fn check_model_edits(
    mysql: &impl Mysql,
    state: &ProjectState,
    project: i64,
    actor: i32,
    changed: &HashSet<&str>,
) -> Result<(), FastApiError> {
    // Only project agent IDs can bind a model. A workspace Team grant alone is insufficient.
    let params = changed
        .iter()
        .map(|id| Str((*id).to_owned()))
        .collect::<Vec<_>>();
    let keys = vec!["?"; params.len()].join(",");
    let edits:Vec<ModelEditor> = mysql.fetch_all(format!(
        "SELECT a.team,t.user_id AS owner,t.namespace,a.visible FROM (SELECT \
         NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')),'null') AS team, \
         IF(created_by_user_id={actor} OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.visibility')),'') <> 'private',1,0) AS visible \
         FROM loop_items WHERE id IN ({keys}) AND cloud_project_id='{project}' AND status='active' AND resource_type='chat_agent' FOR UPDATE) a \
         LEFT JOIN kinds t ON t.id=a.team AND t.kind='Team' AND t.is_active=1"),params).await.map_err(internal_error)?;
    let names = required_namespaces(edits, changed.len(), actor)?;
    if !names.is_empty() {
        let roles = state
            .team_group_roles
            .effective_roles(i64::from(actor), &names)
            .await
            .map_err(internal_error)?;
        if roles.len() != names.len()
            || roles
                .iter()
                .any(|(_, role)| !has_permission(role, "Developer"))
        {
            return Err(model_denied());
        }
    }
    Ok(())
}

fn model_denied() -> FastApiError {
    FastApiError::forbidden("Cannot edit this project agent's model")
}

#[derive(FromMysqlRow)]
struct ModelEditor {
    team: Option<String>,
    owner: Option<i32>,
    namespace: Option<String>,
    visible: i64,
}

// Inline agents already require project Maintainer access. Team definitions
// additionally require ownership or the effective Developer role.
fn required_namespaces(
    edits: Vec<ModelEditor>,
    expected: usize,
    actor: i32,
) -> Result<Vec<String>, FastApiError> {
    if edits.len() != expected {
        return Err(model_denied());
    }
    let mut namespaces = HashSet::new();
    for edit in edits {
        if edit.visible != 1 {
            return Err(model_denied());
        }
        if edit.team.is_none() {
            continue;
        }
        let owner = edit.owner.ok_or_else(model_denied)?;
        let name = edit.namespace.ok_or_else(model_denied)?;
        if name == "default" {
            if actor != owner {
                return Err(model_denied());
            }
        } else {
            namespaces.insert(name);
        }
    }
    Ok(namespaces.into_iter().collect())
}

fn team_id(id: &str) -> Option<i64> {
    id.bytes()
        .all(|c| c.is_ascii_digit())
        .then(|| id.parse().ok())
        .flatten()
}

/// Load workspace Team grants once, then lock the active agent set only
/// when a reference still needs project-local resolution.
async fn available_agents(
    mysql: &impl Mysql,
    project: i64,
    workspace: i64,
    ids: &[&str],
) -> MysqlResult<HashSet<String>> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let teams: Vec<i64> = ids.iter().filter_map(|id| team_id(id)).collect();
    let mut available = HashSet::new();
    let mut grants = HashSet::new();
    if !teams.is_empty() {
        let (predicate, params) =
            wegent_backend_persistence::sql_support::id_in_clause("resource_id", &teams);
        let rows:Vec<(i64,)>=mysql.fetch_all(format!("SELECT resource_id FROM resource_members WHERE \
            resource_type='Team' AND {predicate} AND entity_type='workspace' AND entity_id='{workspace}' AND status='approved'"),params).await?;
        grants.extend(rows.into_iter().map(|(id,)| id));
    }
    if ids
        .iter()
        .any(|id| !team_id(id).is_some_and(|id| grants.contains(&id)))
    {
        #[derive(FromMysqlRow)]
        struct Agent {
            id: String,
            team: Option<Json<Value>>,
        }
        let rows:Vec<Agent>=mysql.fetch_all(format!(
            "SELECT id,JSON_EXTRACT(metadata,'$.wegent_team_id') AS team FROM loop_items \
            WHERE cloud_project_id='{project}' AND status='active' AND resource_type='chat_agent' FOR UPDATE"
        ),()).await?;
        for agent in rows {
            available.insert(agent.id);
            if let Some(team) = agent.team.and_then(|t| t.0.as_i64()) {
                grants.insert(team);
            }
        }
    }
    available.extend(
        ids.iter()
            .filter(|id| team_id(id).is_some_and(|id| grants.contains(&id)))
            .map(|id| id.to_string()),
    );
    Ok(available)
}

async fn insert(
    tx: &mut MysqlTransactionService,
    scope: &'static str,
    project: i64,
    user: i32,
    doc: &Document,
) -> MysqlResult<i64> {
    let inserted = tx
        .execute(
            "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, \
         updated_at) VALUES (?, ?, ?, ?, ?, 1, now(), now())",
            vec![
                Int(user.into()),
                Str("CollaborationGroup".into()),
                Str(doc.name.clone()),
                Str(format!("{scope}s/{project}")),
                Str(python_json_value(&doc.payload)),
            ],
        )
        .await?;
    let id = i64::try_from(inserted.last_insert_id).map_err(|_| {
        brz_mysql::MysqlError::InvalidQuery {
            reason: "Invalid collaboration group id".into(),
        }
    })?;
    grant_group(tx, id, scope, project, user).await?;
    Ok(id)
}

async fn grant_group(
    tx: &mut MysqlTransactionService,
    id: i64,
    scope: &'static str,
    project: i64,
    user: i32,
) -> MysqlResult<()> {
    let requested = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S%.6f");
    tx.execute(
        format!(
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, \
         entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, \
         reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, \
         updated_at) VALUES ('CollaborationGroup', {id}, '{scope}', '{project}', '', 0, \
         'Developer', 'approved', {user}, 0, 0, '1970-01-01 00:00:00', 0, '{requested}', now(), \
         now())"
        ),
        (),
    )
    .await?;
    Ok(())
}

async fn update(
    tx: &mut MysqlTransactionService,
    id: i64,
    rename: bool,
    doc: &Document,
) -> MysqlResult<()> {
    let mut args = vec![];
    let name = if rename {
        args.push(Str(doc.name.clone()));
        "name=?, "
    } else {
        ""
    };
    args.extend([Str(python_json_value(&doc.payload)), Int(id)]);
    tx.execute(
        format!("UPDATE kinds SET {name}json=?, updated_at=now() WHERE kinds.id = ?"),
        args,
    )
    .await?;
    Ok(())
}

async fn refresh(
    tx: &mut MysqlTransactionService,
    id: i64,
    workspace: i64,
    project: i64,
) -> Result<CollaborationGroupItem, FastApiError> {
    let row: MysqlRow = tx
        .fetch_one(
            format!(
                "SELECT kinds.id, kinds.user_id, kinds.name, kinds.namespace, kinds.json, \
         kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = {id}"
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    let group = CollaborationGroupRow {
        id: row.get_required("id").map_err(internal_error)?,
        user_id: row.get_required("user_id").map_err(internal_error)?,
        name: row.get_required("name").map_err(internal_error)?,
        namespace: row.get_required("namespace").map_err(internal_error)?,
        json: row.get("json").map_err(internal_error)?,
        created_at: row.get_required("created_at").map_err(internal_error)?,
        updated_at: row.get_required("updated_at").map_err(internal_error)?,
    };
    group_response(&group, workspace, &project.to_string())
}
