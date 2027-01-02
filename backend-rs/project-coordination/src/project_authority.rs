// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Revalidation uses the shared project role query and the current revocable
//! workspace resource grants. Definition ownership never grants project use.

use crate::board_snapshot::permissions::PROJECT_TEAM_GRANT;
use crate::cloud_projects::members::{MEMBERSHIP_COLUMNS, MembershipRow as Grant};
use crate::project_store::{COLUMNS, LIVE, Node};
use anyhow::{Context, Result, bail};
use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Mysql, MysqlRow};
use tokio::sync::OnceCell;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

mod group;
mod inference;
pub(crate) use group::authorized_teams;
pub use inference::{execution_device_on, execution_issue_metadata_on};

pub(crate) const SUPPORTED_TEAM: &str = include_str!("../../../shared/data/collaboration-team.sql");

pub(crate) fn collaboration_team_statement() -> String {
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = ? AND kinds.kind = 'Team' \
         AND kinds.is_active AND {SUPPORTED_TEAM}"
    )
}

#[derive(FromMysqlRow)]
struct Parent {
    workspace_id: i64,
}

/// The project row the second permission check loads
/// (`require_cloud_project_role`'s `db.get(CloudProject, ...)`); only the
/// fields `_execution_permission` reads are kept.
#[derive(FromMysqlRow)]
struct ProjectRow {
    id: String,
    /// `loop_items.project_key`: the prefix `issues::load` parses external
    /// provider issue ids with, so the loaded project must keep it. The
    /// column is nullable (local projects store NULL); an absent key keeps
    /// the previous empty-string behaviour.
    project_key: Option<String>,
    /// `loop_items.metadata` is nullable too (the previous store rendered it
    /// as `JSON_OBJECT()`); an absent document becomes `{}`.
    metadata: Option<brz_mysql::Json<serde_json::Value>>,
}

/// Project data for one project during candidate selection. Permission checks
/// and device grants are read separately for each candidate.
#[derive(Default)]
pub struct ProjectReads {
    node: OnceCell<Node>,
    record: OnceCell<ProjectRecord>,
}

/// One project's current execution authority.
pub struct ProjectAccess {
    pub project: Node,
    pub workspace_id: i64,
    pub priority: i64,
}

#[derive(FromMysqlRow)]
struct Aggregate {
    workspace_id: Option<i64>,
    priority: Option<i64>,
}

#[derive(FromMysqlRow)]
struct WorkspaceState {
    kind: String,
    is_active: i8,
}

/// The point query checks active users, the unique active workspace, and
/// current grants. Execution authorization only needs its effective priority
/// and workspace ID.
async fn permission_check_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    user_id: i64,
) -> Result<Option<(i64, Option<i64>)>> {
    let statement = crate::cloud_projects::project_permission_statement(
        i32::try_from(user_id)?,
        project_id.parse()?,
    );
    let aggregate: Option<Aggregate> = query.fetch_optional(statement, ()).await?;
    Ok(aggregate.and_then(|row| row.priority.map(|priority| (priority, row.workspace_id))))
}

/// `require_cloud_project_role`'s `db.get(CloudProject, str(project_id))`
/// (`cloud_projects/access.py:144`).
async fn load_project_on(query: &mut impl MysqlExecutor, project_id: &str) -> Result<Node> {
    let row: Option<ProjectRow> = query
        .fetch_optional(project_load_statement(project_id), ())
        .await?;
    Ok(project_node(row.context("Cloud project not found")?))
}

fn project_load_statement(project_id: &str) -> String {
    format!(
        "SELECT id, project_key, metadata FROM loop_items \
         WHERE id = '{project_id}' AND resource_type = 'project'"
    )
}

/// The loaded project row as the `Node` the issue/group/agent checks read.
fn project_node(row: ProjectRow) -> Node {
    Node {
        id: row.id,
        project_key: row.project_key.unwrap_or_default(),
        metadata: brz_mysql::Json(
            row.metadata
                .map(|metadata| metadata.0)
                .unwrap_or_else(|| serde_json::json!({})),
        ),
        resource_type: "project".into(),
        cloud_project_id: String::new(),
        parent_id: String::new(),
        loop_item_id: String::new(),
        name: String::new(),
        next_item_number: 1,
        local_project_id: 0,
        assignee_user_id: 0,
        assignee_team_id: 0,
        priority: String::new(),
        title: String::new(),
        description: String::new(),
        status: String::new(),
        source: String::new(),
        created_by_user_id: 0,
        user_id: 0,
        task_user_id: 0,
        task_id: String::new(),
        task_title: String::new(),
        device_id: String::new(),
        backend_task_id: 0,
        assignee_agent_id: String::new(),
        due_at: None,
        version: 1,
    }
}

/// The Agent fields needed for execution authorization.
#[derive(FromMysqlRow)]
struct ExecutionAgentRow {
    enabled: bool,
    created_by_user_id: Option<i64>,
    metadata: Option<brz_mysql::Json<serde_json::Value>>,
}

#[derive(FromMysqlRow)]
struct LegacyAgentRow {
    created_by_user_id: Option<i64>,
    metadata: Option<brz_mysql::Json<serde_json::Value>>,
}

/// `require_project_team` (`collaboration_permissions.py:305-374`) for the
/// execution path: the parent workspace Kind, the team grant, the team Kind
/// and the legacy-binding probe, using the project's already-known workspace
/// instead of a fresh parent aggregate.
pub async fn team_execution_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    workspace_id: i64,
    team_id: i64,
) -> Result<KindRow> {
    scoped_team_execution_on(query, project_id, workspace_id, team_id, false).await
}

async fn scoped_team_execution_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    workspace_id: i64,
    team_id: i64,
    project_only: bool,
) -> Result<KindRow> {
    let workspace: Option<WorkspaceState> = query
        .fetch_optional(
            "SELECT kind, is_active FROM kinds WHERE id = ?",
            (workspace_id,),
        )
        .await?;
    let workspace = workspace.context("Project not found")?;
    if workspace.kind != "CollaborationWorkspace" || workspace.is_active == 0 {
        bail!("Project not found");
    }
    let grant = scoped_grant(query, project_id, workspace_id, team_id, project_only).await?;
    let team: KindRow = query
        .fetch_optional(collaboration_team_statement(), (team_id,))
        .await?
        .context("Agent resource authorization is revoked or unavailable")?;
    if grant.is_none() {
        let bindings: Vec<LegacyAgentRow> = query
            .fetch_all(legacy_bindings_statement(project_id, team_id), ())
            .await?;
        let legacy_ok = bindings.iter().any(|binding| {
            let metadata = binding
                .metadata
                .as_ref()
                .map(|metadata| metadata.0.clone())
                .unwrap_or_else(|| serde_json::json!({}));
            !truthy(&metadata["authorization_version"])
                && (team.user_id == 0 || binding.created_by_user_id == Some(team.user_id))
        });
        if !legacy_ok {
            bail!("Agent resource authorization is revoked or unavailable");
        }
        return Ok(team);
    }
    if !grant.as_ref().is_some_and(approved) {
        bail!("Agent resource authorization is revoked or unavailable");
    }
    // A v3 call already loaded the exact active binding by ID. A bare Team
    // request must find an independently authorized pre-v3 installation.
    if project_only {
        return Ok(team);
    }
    let binding: Option<MysqlRow> = query
        .fetch_optional(binding_probe_statement(project_id, team_id), ())
        .await?;
    if binding.is_none() {
        bail!("Agent is not enabled in this project");
    }
    Ok(team)
}

async fn scoped_grant(
    query: &mut impl MysqlExecutor,
    project: &str,
    workspace: i64,
    team: i64,
    project_only: bool,
) -> Result<Option<Grant>> {
    if project_only {
        let grant: Option<Grant> = query
            .fetch_optional(PROJECT_TEAM_GRANT, (team, project, project))
            .await?;
        return grant
            .map(Some)
            .context("Agent resource authorization is revoked or unavailable");
    }
    Ok(query
        .fetch_optional(team_grant_statement(workspace, team), ())
        .await?)
}

fn team_grant_statement(workspace_id: i64, team_id: i64) -> String {
    format!(
        "SELECT {MEMBERSHIP_COLUMNS} \nFROM resource_members \n\
         WHERE resource_members.resource_type = 'Team' \
         AND resource_members.resource_id = {team_id} \
         AND resource_members.entity_type = 'workspace' \
         AND resource_members.entity_id = '{workspace_id}' \n LIMIT 1"
    )
}

fn project_agent_grant_statement(workspace_id: i64, agent_id: &str) -> String {
    format!(
        "SELECT {MEMBERSHIP_COLUMNS} \nFROM resource_members \n\
         WHERE resource_members.resource_type = 'Workspace' \
         AND resource_members.resource_id = {workspace_id} \
         AND resource_members.entity_type = 'project_agent' \
         AND resource_members.entity_id = '{agent_id}' \n LIMIT 1"
    )
}

fn binding_probe_statement(project_id: &str, team_id: i64) -> String {
    format!(
        "SELECT loop_items.id AS loop_items_id \nFROM loop_items \n\
         WHERE loop_items.cloud_project_id = '{project_id}' \
         AND loop_items.status = 'active' \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND CAST(CASE JSON_EXTRACT(loop_items.metadata, '$.\\\"wegent_team_id\\\"') \
         WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata, \
         '$.\\\"wegent_team_id\\\"')) END AS SIGNED INTEGER) = {team_id} \
         AND NOT (JSON_EXTRACT(loop_items.metadata,'$.authorization_version') <=> 3) AND loop_items.resource_type IN ('chat_agent') \n LIMIT 1"
    )
}

fn legacy_bindings_statement(project_id: &str, team_id: i64) -> String {
    format!(
        "SELECT created_by_user_id, metadata \nFROM loop_items \n\
         WHERE loop_items.cloud_project_id = '{project_id}' \
         AND loop_items.status = 'active' \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND CAST(CASE JSON_EXTRACT(loop_items.metadata, '$.\\\"wegent_team_id\\\"') \
         WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata, \
         '$.\\\"wegent_team_id\\\"')) END AS SIGNED INTEGER) = {team_id} \
         AND loop_items.resource_type IN ('chat_agent')"
    )
}

pub struct AuthorizedAgent {
    pub metadata: serde_json::Value,
    pub team: Option<KindRow>,
}

/// `_require_agent_use` (`collaboration_revocation.py:68-108`) for the
/// execution path: the agent Kind point read, its visibility, and the team
/// authorization with the project's already-resolved workspace.
pub async fn agent_execution_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    workspace_id: i64,
    agent_id: &str,
    user_id: i64,
) -> Result<Option<AuthorizedAgent>> {
    let agent: Option<ExecutionAgentRow> = query
        .fetch_optional(
            format!("SELECT COALESCE(cloud_project_id = ? AND status='active' AND {LIVE}, FALSE) AS enabled, created_by_user_id, metadata FROM loop_items WHERE id=? AND resource_type='chat_agent'"),
            (project_id, agent_id),
        ).await?;
    let Some(agent) = agent else {
        return Ok(None);
    };
    if !agent.enabled {
        bail!("Agent is not enabled in this project");
    }
    let metadata = agent
        .metadata
        .map(|metadata| metadata.0)
        .unwrap_or_else(|| serde_json::json!({}));
    if metadata["visibility"] == "private" && agent.created_by_user_id != Some(user_id) {
        bail!("Private Agent is not shared with this member");
    }
    let team = if let Some(team_id) = integer(&metadata["wegent_team_id"]).filter(|v| *v != 0) {
        Some(
            scoped_team_execution_on(
                query,
                project_id,
                workspace_id,
                team_id,
                metadata["authorization_version"] == 3,
            )
            .await?,
        )
    } else {
        let grant: Option<Grant> = query
            .fetch_optional(project_agent_grant_statement(workspace_id, agent_id), ())
            .await?;
        require_agent_grant(&metadata, grant.as_ref())?;
        None
    };
    Ok(Some(AuthorizedAgent { metadata, team }))
}

#[derive(FromMysqlRow)]
struct ProjectRecord {
    workspace_id: Option<i64>,
    status: String,
    metadata: Option<brz_mysql::Json<serde_json::Value>>,
}

#[derive(FromMysqlRow)]
struct DeviceGrantRow {
    resource_id: i64,
}

fn project_record_statement(project_id: &str) -> String {
    let workspace = crate::cloud_projects::WORKSPACE_ID_EXPRESSION;
    format!(
        "SELECT {workspace} AS workspace_id, status, metadata FROM loop_items \
         WHERE id = '{project_id}' AND resource_type = 'project'"
    )
}

async fn load_project_record_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
) -> Result<ProjectRecord> {
    query
        .fetch_optional(project_record_statement(project_id), ())
        .await?
        .context("Project not found")
}

/// Devices need an approved grant in both the workspace and the project.
macro_rules! device_grants_query {
    ($filter:literal) => {
        concat!(
            "SELECT resource_id \nFROM resource_members \
    WHERE ",
            $filter,
            "resource_type = 'Device' AND status = 'approved' \
    AND `role` IN ('Owner', 'Maintainer', 'Developer') \
    AND ((entity_type = 'workspace' AND entity_id = ?) \
      OR (entity_type = 'project' AND entity_id = ?)) \
    GROUP BY resource_id HAVING COUNT(DISTINCT entity_type) = 2"
        )
    };
}
const DEVICE_GRANTS_QUERY: &str = device_grants_query!("");
const DEVICE_GRANT_QUERY: &str = device_grants_query!("resource_id = ? AND ");

/// `execution_environment_ids` (`runner_routing.py:81-87`): the explicit
/// project/workspace device consent plus, for one agent, its legacy
/// owner-installed device reference.
pub async fn execution_environment_ids_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    agent_id: &str,
) -> Result<std::collections::BTreeSet<i64>> {
    execution_environment_ids_with_reads_on(query, project_id, agent_id, None).await
}

pub async fn execution_environment_ids_with_reads_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    agent_id: &str,
    reads: Option<&ProjectReads>,
) -> Result<std::collections::BTreeSet<i64>> {
    let fresh;
    let project = match reads {
        Some(reads) => {
            reads
                .record
                .get_or_try_init(|| load_project_record_on(query, project_id))
                .await?
        }
        None => {
            fresh = load_project_record_on(query, project_id).await?;
            &fresh
        }
    };
    let Some(workspace_id) = project.workspace_id else {
        return Ok(std::collections::BTreeSet::new());
    };

    let grants: Vec<DeviceGrantRow> = query
        .fetch_all(DEVICE_GRANTS_QUERY, (workspace_id.to_string(), project_id))
        .await?;
    let mut ids: std::collections::BTreeSet<_> =
        grants.into_iter().map(|grant| grant.resource_id).collect();
    if !agent_id.is_empty() && project.status == "active" {
        ids.extend(
            legacy_project_environment_ids_on(query, project_id, agent_id, workspace_id, project)
                .await?,
        );
    }
    Ok(ids)
}

fn legacy_agents_statement(project_id: &str, agent_id: &str) -> String {
    format!(
        "SELECT created_by_user_id, metadata \nFROM loop_items \n\
         WHERE loop_items.cloud_project_id = '{project_id}' \
         AND loop_items.status = 'active' \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.id = '{agent_id}' \
         AND loop_items.resource_type IN ('chat_agent')"
    )
}

// A legacy installation can have a single grant. A refusal at either scope overrides it.
fn legacy_device_grant_statement(workspace_id: i64, project_id: &str, device_id: i64) -> String {
    format!(
        "SELECT 1 \nFROM resource_members \n\
         WHERE resource_members.resource_type = 'Device' \
         AND resource_members.resource_id = {device_id} \
         AND ((resource_members.entity_type = 'workspace' \
         AND resource_members.entity_id = '{workspace_id}') \
         OR (resource_members.entity_type = 'project' \
         AND resource_members.entity_id = '{project_id}')) \
         GROUP BY resource_members.resource_id \
         HAVING MIN(CASE WHEN resource_members.status = 'approved' \
         AND resource_members.`role` IN ('Owner', 'Maintainer', 'Developer') \
         THEN 1 ELSE 0 END) = 1"
    )
}

async fn legacy_project_environment_ids_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    agent_id: &str,
    workspace_id: i64,
    record: &ProjectRecord,
) -> Result<std::collections::BTreeSet<i64>> {
    let revoked = record
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.0["legacy_device_revocations"].as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(integer)
                .collect::<std::collections::BTreeSet<_>>()
        })
        .unwrap_or_default();
    let agents: Vec<LegacyAgentRow> = query
        .fetch_all(legacy_agents_statement(project_id, agent_id), ())
        .await?;
    let mut ids = std::collections::BTreeSet::new();
    for agent in agents {
        let agent_metadata = agent
            .metadata
            .as_ref()
            .map(|metadata| metadata.0.clone())
            .unwrap_or_else(|| serde_json::json!({}));
        let device_id = agent_metadata["device_id"].as_str().unwrap_or("");
        let created_by = agent.created_by_user_id.unwrap_or(0);
        if truthy(&agent_metadata["authorization_version"])
            || device_id.is_empty()
            || created_by == 0
        {
            continue;
        }
        let Some(device) =
            wegent_device_identity::resolve_owned_device_alias_on(query, created_by, device_id)
                .await?
        else {
            continue;
        };
        if revoked.contains(&device.id) {
            continue;
        }
        let grant: Option<(i64,)> = query
            .fetch_optional(
                legacy_device_grant_statement(workspace_id, project_id, device.id),
                (),
            )
            .await?;
        if grant.is_some() {
            ids.insert(device.id);
        }
    }
    Ok(ids)
}

/// Resolve the current role for execution, then load the authorized project.
pub async fn execution_access_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    user_id: i64,
) -> Result<ProjectAccess> {
    execution_access_with_reads_on(query, project_id, user_id, None).await
}

pub async fn execution_access_with_reads_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    user_id: i64,
    reads: Option<&ProjectReads>,
) -> Result<ProjectAccess> {
    // Execute access also satisfies the read threshold for the same role.
    let (priority, workspace_id) = permission_check_on(query, project_id, user_id)
        .await?
        .context("Project not found or membership revoked")?;
    if priority > 2 {
        bail!("Insufficient permission to execute in this project");
    }
    let project = match reads {
        Some(reads) => reads
            .node
            .get_or_try_init(|| load_project_on(query, project_id))
            .await?
            .clone(),
        None => load_project_on(query, project_id).await?,
    };
    Ok(ProjectAccess {
        project,
        workspace_id: workspace_id.context("Project has no unique active Workspace parent")?,
        priority,
    })
}

pub async fn require(mut mysql: &impl Mysql, project_id: &str, user_id: i64) -> Result<i64> {
    require_on(&mut mysql, project_id, user_id).await
}

pub async fn require_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    user_id: i64,
) -> Result<i64> {
    execution_priority_on(query, project_id, user_id).await?;
    parent_on(query, project_id).await
}

pub async fn execution_priority(mysql: &impl Mysql, project_id: &str, user_id: i64) -> Result<i64> {
    let mut query = mysql;
    execution_priority_on(&mut query, project_id, user_id).await
}

pub async fn execution_priority_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    user_id: i64,
) -> Result<i64> {
    let statement = crate::cloud_projects::collaboration_access::access_sql_for_project_ids(
        i32::try_from(user_id)?,
        &[project_id.parse()?],
    );
    let access: Option<MysqlRow> = query.fetch_optional(statement, ()).await?;
    let priority: i64 = access
        .context("Project not found or membership revoked")?
        .get_required("anon_1_priority")?;
    if priority > 2 {
        bail!("Insufficient permission to execute in this project");
    }
    Ok(priority)
}

pub async fn require_issue(
    mysql: &impl Mysql,
    project: &Node,
    issue: &Node,
    user: i64,
) -> Result<()> {
    let priority = execution_priority(mysql, &project.id, user).await?;
    require_issue_with_priority(mysql, project, issue, user, priority).await
}

/// `_require_issue` with the priority `_execution_permission` already
/// resolved, so the check does not repeat the permission aggregate.
pub async fn require_issue_with_priority(
    mut mysql: &impl Mysql,
    project: &Node,
    issue: &Node,
    user: i64,
    priority: i64,
) -> Result<()> {
    require_issue_with_priority_on(&mut mysql, project, issue, user, priority).await
}

/// Shared read rule for a bounded set of current Issue rows.
pub fn issue_visibility_filter(project: &Node, actor: i32, priority: i64) -> String {
    if priority <= 1 {
        return String::new();
    }
    let default = default_issue_scope(project);
    let related = crate::loop_tasks::loop_repository::related_item_predicate_sql(actor);
    format!(
        " AND (CASE JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata,'$.security_level')) \
           WHEN 'open' THEN 'open' WHEN 'related' THEN 'related' ELSE '{default}' END = 'open' \
           OR ({related}))"
    )
}

fn default_issue_scope(project: &Node) -> &'static str {
    if project.metadata.0["default_issue_security"] == "related" {
        "related"
    } else {
        "open"
    }
}

pub async fn require_issue_with_priority_on(
    query: &mut impl MysqlExecutor,
    project: &Node,
    issue: &Node,
    user: i64,
    priority: i64,
) -> Result<()> {
    if issue.cloud_project_id != project.id {
        bail!("Issue is not in this project")
    }
    require_issue_reader_on(
        query,
        project,
        &issue.id,
        &issue.metadata.0,
        user,
        priority,
        issue.created_by_user_id == user || issue.assignee_user_id == user,
    )
    .await
}

async fn require_issue_reader_on(
    query: &mut impl MysqlExecutor,
    project: &Node,
    id: &str,
    metadata: &serde_json::Value,
    user: i64,
    priority: i64,
    participant: bool,
) -> Result<()> {
    let security = metadata["security_level"]
        .as_str()
        .filter(|v| matches!(*v, "open" | "related"))
        .unwrap_or_else(|| default_issue_scope(project));
    if priority <= 1 || security == "open" || participant {
        return Ok(());
    }
    let related =
        crate::loop_tasks::loop_repository::is_related_item_on(query, id, i32::try_from(user)?)
            .await?;
    if !related {
        bail!("Issue is not accessible")
    }
    Ok(())
}

pub async fn parent(mut mysql: &impl Mysql, project_id: &str) -> Result<i64> {
    parent_on(&mut mysql, project_id).await
}

pub async fn parent_on(query: &mut impl MysqlExecutor, project_id: &str) -> Result<i64> {
    let row:Option<Parent>=query.fetch_optional("SELECT CAST(MIN(grant_row.entity_id) AS SIGNED) AS workspace_id FROM resource_members grant_row JOIN kinds workspace ON workspace.id=CAST(grant_row.entity_id AS SIGNED) AND workspace.kind='CollaborationWorkspace' AND workspace.is_active=true WHERE grant_row.resource_type='CloudProject' AND grant_row.resource_id=CAST(? AS SIGNED) AND grant_row.entity_type='workspace' AND grant_row.status='approved' GROUP BY grant_row.resource_id HAVING COUNT(DISTINCT grant_row.entity_id)=1",(project_id,)).await?;
    Ok(row
        .context("Project has no unique active Workspace parent")?
        .workspace_id)
}

pub async fn team(mut mysql: &impl Mysql, project_id: &str, team_id: i64) -> Result<KindRow> {
    team_on(&mut mysql, project_id, team_id).await
}

/// Compile a freshly loaded Project Agent under its own definition grant.
pub async fn team_for_agent(mut mysql: &impl Mysql, agent: &Node, team_id: i64) -> Result<KindRow> {
    if agent.resource_type != "chat_agent"
        || agent.status != "active"
        || integer(&agent.metadata.0["wegent_team_id"]) != Some(team_id)
    {
        bail!("Agent is not enabled in this project");
    }
    require_bound_team(&mut mysql, &agent.cloud_project_id, team_id, Some(agent)).await
}

pub async fn team_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    team_id: i64,
) -> Result<KindRow> {
    require_bound_team(query, project_id, team_id, None).await
}

async fn require_bound_team(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    team_id: i64,
    binding: Option<&Node>,
) -> Result<KindRow> {
    let workspace = parent_on(query, project_id).await?;
    require_bound_team_in(query, project_id, workspace, team_id, binding).await
}

async fn require_bound_team_in(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    workspace: i64,
    team_id: i64,
    binding: Option<&Node>,
) -> Result<KindRow> {
    let team: KindRow = query
        .fetch_optional(collaboration_team_statement(), (team_id,))
        .await?
        .context("Agent resource authorization is revoked or unavailable")?;
    let grant = scoped_grant(
        query,
        project_id,
        workspace,
        team_id,
        binding.is_some_and(|a| a.metadata.0["authorization_version"] == 3),
    )
    .await?;
    if let Some(grant) = grant {
        if !approved(&grant) {
            bail!("Agent resource authorization is revoked or unavailable")
        }
        if binding.is_none() {
            let found: Option<i64> = query.fetch_optional(format!("SELECT 1 FROM loop_items WHERE resource_type='chat_agent' AND cloud_project_id=? AND status='active' AND {LIVE} AND NOT (JSON_EXTRACT(metadata,'$.authorization_version') <=> 3) AND CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS SIGNED)=? LIMIT 1"),(project_id,team_id)).await?;
            if found.is_none() {
                bail!("Agent is not enabled in this project")
            }
        }
        return Ok(team);
    }
    // Legacy Teams may have a project binding older than explicit workspace grants.
    // Reuse the exact active binding when it proves the same legacy condition.
    if binding.is_some_and(|binding| legacy_team_binding(binding, team.user_id)) {
        return Ok(team);
    }
    let bindings:Vec<Node>=query.fetch_all(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='chat_agent' AND cloud_project_id=? AND status='active' AND {LIVE} AND CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS SIGNED)=?"),(project_id,team_id)).await?;
    if bindings.is_empty() {
        bail!("Agent is not enabled in this project")
    }
    if !bindings
        .iter()
        .any(|binding| legacy_team_binding(binding, team.user_id))
    {
        bail!("Agent resource authorization is revoked or unavailable")
    }
    Ok(team)
}

fn legacy_team_binding(binding: &Node, team_owner: i64) -> bool {
    legacy_owner_matches(
        &binding.metadata.0["authorization_version"],
        binding.created_by_user_id,
        team_owner,
    )
}

fn legacy_owner_matches(version: &serde_json::Value, creator: i64, owner: i64) -> bool {
    !truthy(version) && (owner == 0 || creator == owner)
}

fn approved(grant: &Grant) -> bool {
    grant.status == "approved"
        && matches!(grant.role.as_str(), "Owner" | "Maintainer" | "Developer")
}

pub async fn agent(
    mut mysql: &impl Mysql,
    project_id: &str,
    agent_id: &str,
    user_id: i64,
    check_visibility: bool,
) -> Result<Node> {
    agent_on(&mut mysql, project_id, agent_id, user_id, check_visibility).await
}

pub async fn agent_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    agent_id: &str,
    user_id: i64,
    check_visibility: bool,
) -> Result<Node> {
    let agent:Option<Node>=query.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND resource_type='chat_agent' AND cloud_project_id=? AND status='active' AND {LIVE}"),(agent_id,project_id)).await?;
    let agent = agent.context("Agent is not enabled in this project")?;
    if check_visibility {
        require_visibility(&agent, user_id)?;
    }
    if let Some(team_id) = integer(&agent.metadata.0["wegent_team_id"]).filter(|v| *v != 0) {
        require_bound_team(query, project_id, team_id, Some(&agent)).await?;
    } else {
        let workspace = parent_on(query, project_id).await?;
        let grant: Option<Grant> = query
            .fetch_optional(project_agent_grant_statement(workspace, agent_id), ())
            .await?;
        require_agent_grant(&agent.metadata.0, grant.as_ref())?;
    }
    Ok(agent)
}

pub(crate) fn require_visibility(agent: &Node, user_id: i64) -> Result<()> {
    if agent.metadata.0["visibility"] == "private" && agent.created_by_user_id != user_id {
        bail!("Private Agent is not shared with this member")
    }
    Ok(())
}

pub(crate) fn require_agent_grant(
    metadata: &serde_json::Value,
    grant: Option<&Grant>,
) -> Result<()> {
    if !grant.is_some_and(approved)
        && (grant.is_some() || truthy(&metadata["authorization_version"]))
    {
        bail!("Agent resource authorization is revoked or unavailable")
    }
    Ok(())
}

pub fn integer(value: &serde_json::Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|v| v.parse().ok()))
}
pub fn truthy(value: &serde_json::Value) -> bool {
    wegent_python_compat::json_compat::python_truthy(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn revoked_and_view_only_resource_grants_do_not_authorize_execution() {
        assert!(approved(&Grant {
            status: "approved".into(),
            role: "Developer".into()
        }));
        assert!(!approved(&Grant {
            status: "pending".into(),
            role: "Owner".into()
        }));
        assert!(!approved(&Grant {
            status: "approved".into(),
            role: "Viewer".into()
        }));
    }

    /// The project load feeds `issues::load`, whose GitHub/GitLab branch
    /// parses issue ids with the project's `project_key`
    /// (`project_issues.rs:424-438`), so the loaded row must keep the key from
    /// the project projection instead of an empty default.
    #[test]
    fn the_loaded_project_keeps_its_project_key() {
        let node = project_node(ProjectRow {
            id: "1112169888680727447".into(),
            project_key: Some("PRJ4011FD".into()),
            metadata: Some(brz_mysql::Json(
                serde_json::json!({"task_provider": "github"}),
            )),
        });
        assert_eq!(node.project_key, "PRJ4011FD");
        assert_eq!(node.id, "1112169888680727447");
        assert_eq!(node.metadata.0["task_provider"], "github");

        // A local project stores NULL in both columns: the row decodes and the
        // Node keeps the previous empty-string / `JSON_OBJECT()` defaults.
        let local = project_node(ProjectRow {
            id: "1112169888680727448".into(),
            project_key: None,
            metadata: None,
        });
        assert_eq!(local.project_key, "");
        assert_eq!(local.metadata.0, serde_json::json!({}));
    }

    /// `execution_environment_ids`' statements must be real SQL — the
    /// use narrow projections and preserve the predicates, with no literal escape sequences
    /// (a doubled-escaped builder once sent literal `\n` and `\` to MySQL).
    #[test]
    fn environment_grant_statements_preserve_filters_and_use_narrow_projections() {
        let statements = [
            DEVICE_GRANTS_QUERY.to_owned(),
            legacy_agents_statement("1112169888680727447", "621861176787721835"),
            legacy_device_grant_statement(2462052, "1112169888680727447", 267143),
        ];
        for sql in &statements {
            assert!(!sql.contains('\\'), "no literal backslash: {sql}");
            assert!(!sql.contains("\\n"), "no literal escape: {sql}");
            assert!(sql.contains("\nFROM "), "real newline before FROM: {sql}");
        }
        let grant = DEVICE_GRANTS_QUERY;
        assert!(grant.starts_with("SELECT resource_id \n"));
        assert!(statements[2].starts_with("SELECT 1 \n"));
        let expected = "SELECT resource_members.status AS resource_members_status, \
            resource_members.`role` AS resource_members_role";
        assert_eq!(
            team_grant_statement(2462052, 1)
                .split_once(" \nFROM")
                .unwrap()
                .0,
            expected
        );
        let project_agent = project_agent_grant_statement(353932, "6047433574573527341");
        assert_eq!(project_agent.split_once(" \nFROM").unwrap().0, expected);
        assert!(project_agent.contains(
            "resource_members.resource_type = 'Workspace' AND resource_members.resource_id = 353932 \
             AND resource_members.entity_type = 'project_agent' AND resource_members.entity_id = '6047433574573527341'"
        ));
        assert!(grant.contains("resource_type = 'Device' AND status = 'approved'"));
        assert!(grant.contains("entity_type = 'workspace' AND entity_id = ?"));
        assert!(grant.contains("entity_type = 'project' AND entity_id = ?"));
        assert!(grant.contains("`role` IN ('Owner', 'Maintainer', 'Developer')"));
        assert!(grant.contains("COUNT(DISTINCT entity_type) = 2"));
        let agents = legacy_agents_statement("1112169888680727447", "621861176787721835");
        assert!(agents.starts_with("SELECT created_by_user_id, metadata \n"));
        assert!(agents.contains("loop_items.id = '621861176787721835'"));
        assert!(agents.contains("loop_items.resource_type IN ('chat_agent')"));
        assert!(agents.contains("loop_items.deleted_at IS NULL"));
    }

    #[test]
    fn project_point_reads_select_only_their_required_fields() {
        let predicate = "WHERE id = '1112169888680727447' AND resource_type = 'project'";
        assert_eq!(
            project_load_statement("1112169888680727447"),
            format!("SELECT id, project_key, metadata FROM loop_items {predicate}"),
        );
        let record = project_record_statement("1112169888680727447");
        assert!(record.starts_with(
            "SELECT (SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1)"
        ));
        assert!(record.ends_with(&format!(
            "AS workspace_id, status, metadata FROM loop_items {predicate}"
        )));
    }
}
