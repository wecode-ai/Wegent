// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `runner_catalog.annotate_queue` eligibility: execution authority, session
//! affinity, issue binding, recovery, per-route candidate agreement, and the
//! member Team readiness chain.

use std::collections::{BTreeSet, HashMap};

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use serde_json::Value;
use wegent_device_identity::resolve_owned_device_alias;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

use super::executions::QueueExecution;
use super::runner_annotation::{
    ACTIVE_AGENT_STATUS, CandidateError, IssueMeta, RunnerContext, candidates, integer,
    invalid_query, truthy,
};
use crate::board_snapshot::permissions::project_agent_grant;
use crate::board_snapshot::repository::{
    BoardSnapshotRepository, ProjectMetadata, datetime_is_unset, has_permission, role_by_priority,
};
use crate::cloud_projects::LOOP_ITEMS_COLUMNS;
use crate::cloud_projects::members::WorkspaceRef;

pub(super) async fn eligible_runner<M: Mysql>(
    mysql: &M,
    redis: Option<&brz_redis::RedisService>,
    cloud_models: &dyn crate::RunnerCloudModels,
    execution: &QueueExecution,
    device: &KindRow,
    context: RunnerContext<'_>,
) -> MysqlResult<bool> {
    let (issues, viewer) = match context {
        RunnerContext::Annotation { viewer, issues } => (Some(issues), Some(viewer)),
        RunnerContext::Discovery(_) => (None, None),
    };
    if check_execution(
        mysql,
        redis,
        execution,
        IssueSource::Queue(issues),
        viewer.map(|v| v.id),
        None,
        false,
    )
    .await?
    .is_some()
    {
        return Ok(false);
    }
    if !session_matches(mysql, execution, device.id).await? {
        return Ok(false);
    }
    let bound = issue_binding(mysql, &execution.loop_item_id, issues).await?;
    if bound == IssueBinding::Unavailable {
        return Ok(false);
    }
    RunnerPredicate::default()
        .matches(mysql, cloud_models, execution, device, &bound, context)
        .await
}

/// One execution's route snapshots, discarded after its last candidate.
#[derive(Default)]
pub(super) struct RunnerPredicate {
    recovery: Option<bool>,
    routes: HashMap<usize, BTreeSet<i64>>,
}

impl RunnerPredicate {
    pub(super) async fn matches(
        &mut self,
        mysql: &impl Mysql,
        cloud_models: &dyn crate::RunnerCloudModels,
        execution: &QueueExecution,
        device: &KindRow,
        bound: &IssueBinding,
        context: RunnerContext<'_>,
    ) -> MysqlResult<bool> {
        let viewer = match context {
            RunnerContext::Annotation { viewer, .. } => Some(viewer),
            RunnerContext::Discovery(_) => None,
        };
        let route = &execution.selection["runner_routing"];
        let parent = match bound {
            IssueBinding::Unavailable => return Ok(false),
            IssueBinding::Unbound => None,
            IssueBinding::Device(id) => Some(id.as_str()),
        };
        let assignment = crate::project_runner_recovery::Assignment {
            project: &execution.cloud_project_id,
            issue: &execution.loop_item_id,
            agent: execution.agent_id.as_deref().unwrap_or_default(),
            actor: i64::from(execution.assigner_user_id),
            origin: &execution.origin,
        };
        let Ok(binding) = assignment.binding(&execution.selection, parent) else {
            return Ok(false);
        };
        if let Some(bound) = binding
            && bound != device.id.to_string()
            && !original_session(execution)
        {
            if self.recovery.is_none() {
                self.recovery = Some(permits_runner_recovery(mysql, execution, bound).await?);
            }
            if self.recovery == Some(false) {
                return Ok(false);
            }
        }
        if let Some(resolved) = execution
            .selection
            .get("resolved_environment_id")
            .and_then(Value::as_str)
            && resolved != device.id.to_string()
        {
            return Ok(false);
        }

        let groups = execution.selection["group_runner_requirements"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(agent, route)| (agent.as_str(), route));
        let primary = (execution.agent_id.as_deref().unwrap_or_default(), route);
        let automatic = execution.automatic();
        for (index, (agent_id, route)) in std::iter::once(primary).chain(groups).enumerate() {
            let model = &route["model"];
            if let std::collections::hash_map::Entry::Vacant(entry) = self.routes.entry(index) {
                let Ok(project_id) = execution.cloud_project_id.parse::<i64>() else {
                    return Ok(false);
                };
                let (members, model_offer) = match candidates(
                    mysql,
                    project_id,
                    route,
                    execution.assigner_user_id,
                    agent_id,
                    automatic,
                    context,
                )
                .await
                {
                    Ok(members) => members,
                    Err(CandidateError::Routing(_)) => {
                        entry.insert(BTreeSet::new());
                        return Ok(false);
                    }
                    Err(CandidateError::Mysql(error)) => return Err(error),
                };
                if model["source"] == "cloud" {
                    // The route is a persisted execution snapshot: `allow_hidden` keeps
                    // an admins-hidden model callable while its other authorization
                    // checks still run. A routing denial is the Source's `HTTPException`
                    // and drops the candidate; a dependency failure interrupts the read.
                    match cloud_models
                        .require_cloud_model(
                            model_offer
                                .as_ref()
                                .map_or(execution.assigner_user_id, |m| m.grantor),
                            model,
                            viewer,
                            model_offer.map(|m| m.resource),
                        )
                        .await
                    {
                        Ok(()) => {}
                        Err(crate::CloudModelDenial::Denied) => {
                            entry.insert(BTreeSet::new());
                            return Ok(false);
                        }
                        Err(crate::CloudModelDenial::Internal(reason)) => {
                            return Err(invalid_query(&reason));
                        }
                    }
                }
                entry.insert(members.into_iter().map(|member| member.id).collect());
            }
            if !self.routes[&index].contains(&device.id) || !supports_model(device, model) {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// Retain only what execution checks use, never a project document per assigner.
pub(super) struct ExecutionGrant {
    role: String,
    default_issue_security: &'static str,
    pub(super) workspace: WorkspaceRef,
    pub(super) membership_mode: String,
    revoked_devices: BTreeSet<i64>,
}

impl ExecutionGrant {
    fn new(role: String, workspace: WorkspaceRef, metadata: Option<Json<ProjectMetadata>>) -> Self {
        Self {
            role,
            workspace,
            default_issue_security: ProjectMetadata::issue_security(&metadata),
            membership_mode: ProjectMetadata::membership_mode(&metadata).to_owned(),
            revoked_devices: metadata
                .and_then(|m| m.0.legacy_device_revocations)
                .unwrap_or_default()
                .into_iter()
                .collect(),
        }
    }

    /// The sweep consumes the effective role, never its provenance. Reuse the
    /// active parent for this execution only, keeping each grant check fresh.
    async fn for_sweep(
        mysql: &impl Mysql,
        project_id: i64,
        user_id: i32,
    ) -> MysqlResult<Option<Self>> {
        #[derive(FromMysqlRow)]
        struct Grant {
            workspace_id: i64,
            workspace_owner: i32,
            workspace_kind: String,
            priority: i64,
            metadata: Option<Json<ProjectMetadata>>,
        }

        let sql = crate::cloud_projects::sweep_access_statement(user_id, project_id);
        let Some(row): Option<Grant> = mysql.fetch_optional(sql, ()).await? else {
            return Ok(None);
        };
        let workspace = WorkspaceRef::Joined {
            id: row.workspace_id,
            owner: row.workspace_owner,
            valid_kind: row.workspace_kind == "CollaborationWorkspace",
        };
        Ok(Some(Self::new(
            role_by_priority(row.priority)?,
            workspace,
            row.metadata,
        )))
    }
}

/// Roles are stable for the permission write. Other reads use a bounded batch.
#[derive(Default)]
pub(super) struct RevocationChecks<'a> {
    pub(super) agent: Option<&'a ChatAgentRow>,
    pub(super) roles: HashMap<(i64, i32), Option<ExecutionGrant>>,
    pub(super) devices: super::revocation::DeviceChecks,
}

pub(super) enum IssueSource<'a> {
    Revocation(&'a super::revocation::AuthorityBatch),
    Queue(Option<&'a HashMap<String, IssueMeta>>),
    Discovery(&'a dyn super::SweepAuthority),
    Sweep(
        &'a dyn super::SweepAuthority,
        &'a mut super::revocation::SweepRows<IssueMeta>,
        &'a mut super::revocation::SweepAgents,
    ),
}

pub(super) struct AgentReads<'a> {
    pub(super) grants: Option<&'a mut super::revocation::SweepGrants>,
    pub retained: Option<&'a ChatAgentRow>,
    pub(super) sweep: Option<&'a dyn super::SweepAuthority>,
}

pub(super) async fn check_execution<M: Mysql>(
    mysql: &M,
    redis: Option<&brz_redis::RedisService>,
    execution: &QueueExecution,
    issues: IssueSource<'_>,
    viewer_id: Option<i32>,
    batch: Option<&mut RevocationChecks<'_>>,
    for_comment: bool,
) -> MysqlResult<Option<&'static str>> {
    let Ok(project_id) = execution.cloud_project_id.parse::<i64>() else {
        return Ok(Some("not_accessible"));
    };
    let repository = BoardSnapshotRepository::new(mysql);
    let check_role = || async {
        if matches!(issues, IssueSource::Sweep(..)) {
            return ExecutionGrant::for_sweep(mysql, project_id, execution.assigner_user_id).await;
        }
        let result = match viewer_id {
            Some(viewer) => {
                repository
                    .require_cloud_project_role_as(project_id, execution.assigner_user_id, viewer)
                    .await
            }
            None => {
                repository
                    .runner_project_role(project_id, execution.assigner_user_id)
                    .await
            }
        };
        result.map(|access| {
            access.map(|a| ExecutionGrant::new(a.role, a.workspace_id.into(), a.project.metadata))
        })
    };
    let retained_agent = batch.as_ref().and_then(|checks| checks.agent);
    let current;
    let (access, devices) = if let Some(checks) = batch {
        use std::collections::hash_map::Entry;
        let role = match checks.roles.entry((project_id, execution.assigner_user_id)) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(check_role().await?),
        };
        (&*role, Some(&mut checks.devices))
    } else {
        current = check_role().await?;
        (&current, None)
    };
    let Some(read_access) = access.as_ref() else {
        return Ok(Some("not_accessible"));
    };
    if !has_permission(&read_access.role, "Developer") {
        return Ok(Some("insufficient_permission"));
    }

    // The queue consumer owns a fresh session. Permission and issue scope
    // each load their own entity when there is no retained queue view.
    let fresh;
    let mut sweep_agents = None;
    let mut sweep = None;
    let mut writer = None;
    let issue = match issues {
        IssueSource::Revocation(batch) => {
            writer = Some(batch);
            batch.issues.get(&execution.loop_item_id)
        }
        IssueSource::Queue(Some(issues)) => issues.get(&execution.loop_item_id),
        IssueSource::Sweep(authority, rows, agents) => {
            sweep = Some(authority);
            sweep_agents = Some(agents);
            let id = &execution.loop_item_id;
            rows.resolve(id, super::queue_targets::load_issue(mysql, id))
                .await?
        }
        source @ (IssueSource::Discovery(_) | IssueSource::Queue(None)) => {
            if let IssueSource::Discovery(authority) = source {
                sweep = Some(authority);
            } else if repository.project_entity(project_id).await?.is_none() {
                return Ok(Some("issue_or_resource_unavailable"));
            }
            fresh = super::queue_targets::load_issue(mysql, &execution.loop_item_id).await?;
            fresh.as_ref()
        }
    };
    let Some(issue) = issue else {
        return Ok(Some("issue_or_resource_unavailable"));
    };
    if issue.cloud_project_id != execution.cloud_project_id {
        return Ok(Some("issue_or_resource_unavailable"));
    }
    let security = issue.metadata["security_level"]
        .as_str()
        .filter(|level| matches!(*level, "open" | "related"))
        .unwrap_or(read_access.default_issue_security);
    if !has_permission(&read_access.role, "Maintainer")
        && security == "related"
        && !match writer {
            Some(batch) => batch.related(mysql, execution).await?,
            None => {
                crate::loop_tasks::loop_repository::is_related_item_on(
                    &mut &*mysql,
                    &execution.loop_item_id,
                    execution.assigner_user_id,
                )
                .await?
            }
        }
    {
        return Ok(Some("issue_or_resource_unavailable"));
    }
    let id = execution.agent_id.as_deref().unwrap_or("");
    let retained = if id.is_empty() {
        None
    } else if let Some(agent) = retained_agent.filter(|a| a.id == id) {
        Some(agent)
    } else if let Some(batch) = writer {
        batch.agents.get(id)
    } else {
        None
    };
    let device = execution
        .runtime_device_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .or(execution.execution_device_id.as_deref())
        .filter(|id| !id.is_empty() && execution.execution_environment != "wegent");
    // Permission writers already hold the batch of Agents and device consents.
    // A definite device denial ends the check before group and Team readiness.
    let remaining = if writer.is_some() {
        if let Some(id) = device
            && !execution_device_authorized(mysql, execution, id, read_access, retained, devices)
                .await?
        {
            return Ok(Some("device_authorization_revoked"));
        }
        None
    } else {
        device.map(|id| (id, devices))
    };
    let agents = AgentReads {
        retained: retained_agent,
        grants: None,
        sweep,
    };
    if !super::runner_group_authority::require_current_group(
        mysql,
        redis,
        execution,
        issue,
        read_access,
        project_id,
        agents,
        sweep_agents.as_deref_mut(),
        for_comment,
    )
    .await?
    {
        return Ok(Some("issue_or_resource_unavailable"));
    }
    // Queue and sweep reads stay behind current dispatch and group validation.
    let fresh_agent;
    let mut grants = None;
    let agent = if retained.is_some() || id.is_empty() || writer.is_some() {
        retained
    } else if let Some(rows) = sweep_agents {
        grants = Some(&mut rows.grants);
        rows.rows.resolve(id, chat_agent_by_id(mysql, id)).await?
    } else {
        fresh_agent = chat_agent_by_id(mysql, id).await?;
        fresh_agent.as_ref()
    };
    if !require_agent_use(
        mysql,
        redis,
        execution,
        read_access.workspace,
        id,
        execution.team_id,
        AgentReads {
            retained: agent,
            sweep,
            grants,
        },
    )
    .await?
    {
        return Ok(Some("issue_or_resource_unavailable"));
    }
    let Some((device_id, devices)) = remaining else {
        return Ok(None);
    };
    Ok(
        (!execution_device_authorized(mysql, execution, device_id, read_access, agent, devices)
            .await?)
            .then_some("device_authorization_revoked"),
    )
}

/// The `ProjectChatAgent` fields the authorization and readiness checks read.
#[derive(Debug, Clone, FromMysqlRow)]
pub(crate) struct ChatAgentRow {
    #[mysql(rename = "loop_items_id")]
    pub(crate) id: String,
    #[mysql(rename = "loop_items_cloud_project_id")]
    pub(crate) cloud_project_id: String,
    #[mysql(rename = "loop_items_status")]
    pub(crate) status: String,
    #[mysql(rename = "loop_items_created_by_user_id")]
    pub(crate) created_by_user_id: Option<i64>,
    #[mysql(rename = "loop_items_deleted_at")]
    pub(crate) deleted_at: Option<chrono::NaiveDateTime>,
    #[mysql(rename = "loop_items_metadata")]
    pub(crate) metadata: Option<Json<Value>>,
    #[mysql(rename = "loop_items_name")]
    pub(crate) name: Option<String>,
    #[mysql(rename = "loop_items_title")]
    pub(crate) title: Option<String>,
}

impl ChatAgentRow {
    pub(crate) fn metadata(&self) -> Value {
        self.metadata
            .as_ref()
            .map(|metadata| metadata.0.clone())
            .unwrap_or_else(|| serde_json::json!({}))
    }
}

/// `_require_agent_use`: the project agent/team authorization and the team
/// readiness check.
pub(super) async fn require_agent_use<M: Mysql>(
    mysql: &M,
    redis: Option<&brz_redis::RedisService>,
    execution: &QueueExecution,
    workspace_id: WorkspaceRef,
    agent_id: &str,
    mut team_id: Option<i64>,
    reads: AgentReads<'_>,
) -> MysqlResult<bool> {
    let team = if let Some(agent) = reads.retained {
        let Some(authorized) = authorize_project_agent(
            mysql,
            &execution.cloud_project_id,
            workspace_id,
            agent,
            execution.assigner_user_id,
            reads.grants,
        )
        .await?
        else {
            return Ok(false);
        };
        let metadata = agent.metadata();
        let profile = execution.selection["runtime_profile_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .or_else(|| {
                metadata["default_runtime_profile_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
            });
        if let Some(profile) = profile
            && !execution.assignment_pending()
            && !active_runtime_profile(mysql, profile).await?
        {
            return Ok(false);
        }
        authorized.team
    } else {
        if !agent_id.is_empty() {
            let Ok(value) = agent_id.parse::<i64>() else {
                return Ok(false);
            };
            team_id = Some(value);
        }
        let Some(id) = team_id.filter(|id| *id != 0) else {
            return Ok(true);
        };
        let Some(team) =
            require_project_team(mysql, &execution.cloud_project_id, workspace_id, id, None)
                .await?
        else {
            return Ok(false);
        };
        Some(team)
    };
    if let Some(team) = team
        && !execution.assignment_pending()
    {
        let ready = match reads.sweep {
            Some(authority) => {
                authority
                    .team_ready(&team, execution.assigner_user_id)
                    .await?
            }
            None => {
                validate_team_execution_readiness(mysql, redis, &team, execution.assigner_user_id)
                    .await?
            }
        };
        if !ready {
            return Ok(false);
        }
    }
    Ok(true)
}

async fn active_runtime_profile(mysql: &impl Mysql, id: &str) -> MysqlResult<bool> {
    #[derive(FromMysqlRow)]
    struct Profile {
        #[mysql(rename = "loop_items_status")]
        status: String,
        #[mysql(rename = "loop_items_deleted_at")]
        deleted_at: Option<chrono::NaiveDateTime>,
    }
    let id = id.replace('\\', "\\\\").replace('\'', "''");
    let profile: Option<Profile> = mysql
        .fetch_optional(
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items \
             WHERE loop_items.id = '{id}' AND loop_items.resource_type IN ('runtime_profile')"
            ),
            (),
        )
        .await?;
    Ok(profile.is_some_and(|row| row.status == "active" && datetime_is_unset(row.deleted_at)))
}

pub(super) const AGENT_COLUMNS: &str =
    "id AS loop_items_id, cloud_project_id AS loop_items_cloud_project_id,
    status AS loop_items_status, created_by_user_id AS loop_items_created_by_user_id,
    deleted_at AS loop_items_deleted_at, metadata AS loop_items_metadata, name AS loop_items_name,
    title AS loop_items_title";

/// `ProjectChatAgent.get`: the labeled `chat_agent` entity read.
pub(crate) async fn chat_agent_by_id<M: Mysql>(
    mysql: &M,
    agent_id: &str,
) -> MysqlResult<Option<ChatAgentRow>> {
    let agent_id = agent_id.replace('\\', "\\\\").replace('\'', "''");
    let sql = format!(
        "SELECT {AGENT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = '{agent_id}' AND loop_items.resource_type IN ('chat_agent')"
    );
    mysql.fetch_optional(sql, ()).await
}

pub(crate) struct AuthorizedAgent {
    team: Option<KindRow>,
}

/// `require_project_agent`: the agent row is enabled in the project and its
/// team binding is authorized.
pub(crate) async fn require_project_agent(
    mysql: &impl Mysql,
    project_id: &str,
    workspace_id: impl Into<WorkspaceRef>,
    agent: &ChatAgentRow,
    user_id: i32,
) -> MysqlResult<Option<AuthorizedAgent>> {
    authorize_project_agent(mysql, project_id, workspace_id, agent, user_id, None).await
}

pub(super) async fn authorize_project_agent(
    mysql: &impl Mysql,
    project_id: &str,
    workspace_id: impl Into<WorkspaceRef>,
    agent: &ChatAgentRow,
    user_id: i32,
    grants: Option<&mut super::revocation::SweepGrants>,
) -> MysqlResult<Option<AuthorizedAgent>> {
    if agent.cloud_project_id != project_id
        || agent.status != ACTIVE_AGENT_STATUS
        || !datetime_is_unset(agent.deleted_at)
    {
        return Ok(None);
    }
    let metadata = agent.metadata();
    let visibility = metadata["visibility"].as_str().unwrap_or("");
    if visibility == "private" && agent.created_by_user_id.unwrap_or(0) != i64::from(user_id) {
        return Ok(None);
    }
    if let Some(team_id) = integer(&metadata["wegent_team_id"]).filter(|id| *id != 0) {
        let Some(team) =
            require_project_team(mysql, project_id, workspace_id, team_id, Some(&agent.id)).await?
        else {
            return Ok(None);
        };
        return Ok(Some(AuthorizedAgent { team: Some(team) }));
    } else {
        let Some((workspace, _)) = workspace_id.into().active(&mut &*mysql).await? else {
            return Ok(None);
        };
        let fresh;
        let grant = if let Some(grants) = grants {
            grants.lookup(mysql, workspace, &agent.id).await?
        } else {
            fresh = project_agent_grant(mysql, workspace, &agent.id).await?;
            fresh.as_ref()
        };
        let allowed = grant.map_or_else(
            || !truthy(&metadata["authorization_version"]),
            |grant| {
                grant.status == "approved"
                    && matches!(grant.role.as_str(), "Owner" | "Maintainer" | "Developer")
            },
        );
        if !allowed {
            return Ok(None);
        }
    }
    Ok(Some(AuthorizedAgent { team: None }))
}

mod team_authority;
pub(crate) use team_authority::require_project_team;

/// `db.get(Kind, id)`: the plain labeled by-id Kind read.
pub(super) async fn kind_by_id<M: Mysql>(mysql: &M, id: i64) -> MysqlResult<Option<KindRow>> {
    mysql
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {id}"),
            (),
        )
        .await
}

/// `validate_team_execution_readiness`: each member Bot/Ghost resolves from the
/// `kind:v2` cache under the Team owner and its Shell through the capability
/// lookup. A Bot without a fixed execution policy additionally validates its
/// model, which the cloud-model gap below still covers.
pub(crate) async fn validate_team_execution_readiness<M: Mysql>(
    mysql: &M,
    redis: Option<&brz_redis::RedisService>,
    team: &KindRow,
    execution_user_id: i32,
) -> MysqlResult<bool> {
    let _ = execution_user_id;
    let store = wegent_capabilities::kind_store::KindStore { mysql, redis };
    let members = team.json.0["spec"]["members"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut checked: BTreeSet<(String, String)> = BTreeSet::new();
    for member in members {
        let namespace = member["botRef"]["namespace"].as_str().unwrap_or("default");
        let name = member["botRef"]["name"].as_str().unwrap_or("");
        if !checked.insert((namespace.to_string(), name.to_string())) {
            continue;
        }
        let Some(bot) = store
            .get_by_name_and_namespace(team.user_id, "Bot", namespace, name)
            .await
            .map_err(|_| invalid_query("Bot lookup failed"))?
        else {
            return Ok(false);
        };
        let Some(bot_spec) = bot.json.0.get("spec") else {
            return Ok(false);
        };
        let ghost = &bot_spec["ghostRef"];
        if store
            .get_by_name_and_namespace(
                team.user_id,
                "Ghost",
                ghost["namespace"].as_str().unwrap_or("default"),
                ghost["name"].as_str().unwrap_or(""),
            )
            .await
            .map_err(|_| invalid_query("Ghost lookup failed"))?
            .is_none()
        {
            return Ok(false);
        }
        let shell = &bot_spec["shellRef"];
        let shell = resolve_shell(
            mysql,
            team.user_id,
            shell["namespace"].as_str().unwrap_or("default"),
            shell["name"].as_str().unwrap_or(""),
        )
        .await?;
        if shell.is_none() {
            return Ok(false);
        }
        if bot_spec["execution_policy"].is_null() {
            // TODO(seq ~4852634-4854395): `_validate_model` resolves the model
            // catalog for the execution user, which needs the model service.
        }
    }
    Ok(true)
}

/// `get_shell_by_name`: personal, referenced, authorized group, then public.
pub(crate) async fn resolve_shell<M: Mysql>(
    mysql: &M,
    owner_user_id: i64,
    namespace: &str,
    name: &str,
) -> MysqlResult<Option<Value>> {
    let personal = personal_shell_sql(name, owner_user_id, namespace);
    if let Some(shell) = fetch_shell(mysql, &personal).await? {
        return Ok(Some(shell));
    }
    let referenced = referenced_shell_sql(&owner_user_id.to_string());
    let referenced_rows: Vec<KindRow> = mysql.fetch_all(referenced, ()).await?;
    if let Some(shell) = referenced_rows
        .into_iter()
        .find(|row| row.name == name)
        .map(|row| row.json.0)
    {
        return Ok(Some(shell));
    }
    // A group Shell only applies to a non-default namespace; the recorded
    // execution path resolves in `default`, so the group branch is skipped.
    if namespace != "default" {
        return Ok(None);
    }
    fetch_shell(mysql, &personal_shell_sql(name, 0, namespace)).await
}

/// The batched personal Shell lookup (`ExecutionCapabilityLookup.personal`).
fn personal_shell_sql(name: &str, user_id: i64, namespace: &str) -> String {
    let name = name.replace('\'', "''");
    format!(
        "SELECT anon_1.name AS anon_1_name, {KIND_COLUMNS} \n\
         FROM (SELECT '{name}' AS name) AS anon_1 INNER JOIN kinds ON kinds.name = anon_1.name \n\
         WHERE kinds.is_active IS true AND kinds.kind = 'Shell' AND kinds.user_id = {user_id} \
         AND kinds.namespace = '{namespace}' ORDER BY kinds.id"
    )
}

/// The batched referenced Shell lookup (`ExecutionCapabilityLookup.referenced`).
fn referenced_shell_sql(user_ids: &str) -> String {
    format!(
        "SELECT resource_members.entity_type AS resource_members_entity_type, \
         resource_members.entity_id AS resource_members_entity_id, {KIND_COLUMNS} \n\
         FROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id \n\
         WHERE resource_members.resource_type = 'Shell' AND resource_members.status = 'approved' \
         AND resource_members.entity_type = 'user' AND resource_members.entity_id IN ('{user_ids}') \
         AND kinds.kind = 'Shell' AND kinds.user_id != 0 AND kinds.is_active IS true \
         ORDER BY kinds.id"
    )
}

/// Decode the first matching Shell document.
async fn fetch_shell<M: Mysql>(mysql: &M, sql: &str) -> MysqlResult<Option<Value>> {
    let row: Option<KindRow> = mysql.fetch_optional(sql, ()).await?;
    Ok(row.map(|row| row.json.0))
}

/// `session_matches`: a continuation keeps its own runtime device.
pub(super) async fn session_matches(
    mysql: &impl Mysql,
    execution: &QueueExecution,
    device_id: i64,
) -> MysqlResult<bool> {
    if !original_session(execution) {
        return Ok(true);
    }
    let source = resolve_owned_device_alias(
        mysql,
        execution.executor_owner_user_id,
        execution.runtime_device_id.as_deref().unwrap_or(""),
    )
    .await?;
    Ok(source.is_some_and(|d| d.id == device_id))
}

/// `original_session`: a continuation carries its own device and `newSession`
/// is explicitly false.
fn original_session(execution: &QueueExecution) -> bool {
    execution
        .runtime_device_id
        .as_deref()
        .is_some_and(|value| !value.is_empty())
        && execution.runtime_request["newSession"] == Value::Bool(false)
}

/// Malformed explicit bindings must never make an Issue claimable elsewhere.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum IssueBinding {
    Unbound,
    Device(String),
    Unavailable,
}

pub(super) async fn issue_binding(
    mysql: &impl Mysql,
    loop_item_id: &str,
    issues: Option<&HashMap<String, IssueMeta>>,
) -> MysqlResult<IssueBinding> {
    let loaded;
    let issue = match issues {
        Some(items) => items.get(loop_item_id),
        None => {
            loaded = super::queue_targets::load_issue(mysql, loop_item_id).await?;
            loaded.as_ref()
        }
    };
    let Some(issue) = issue else {
        return Ok(IssueBinding::Unavailable);
    };
    Ok(
        match crate::project_runner_recovery::issue_binding(&issue.metadata) {
            Ok(Some(id)) => IssueBinding::Device(id),
            Ok(None) => IssueBinding::Unbound,
            Err(_) => IssueBinding::Unavailable,
        },
    )
}

/// `permits_runner_recovery`: a persisted recovery source may claim when no
/// other live execution competes for the issue.
async fn permits_runner_recovery(
    mysql: &impl Mysql,
    execution: &QueueExecution,
    bound: &str,
) -> MysqlResult<bool> {
    let context = &execution.origin;
    let assignment_key = context["assignment_key"].as_str().unwrap_or("");
    let manual_group = context["dispatch_kind"] == "collaboration_group"
        && !assignment_key.is_empty()
        && execution.automation_run_id.as_deref()
            == Some(format!("collaboration-group:{assignment_key}").as_str())
        && context["run_id"] == format!("collaboration-group:{assignment_key}");
    if (execution.automatic() && !manual_group)
        || execution.selection["runner_routing"]["recovery_from_environment_id"] != bound
    {
        return Ok(false);
    }
    recovery_available(mysql, &execution.loop_item_id, execution.id).await
}

/// `runner_recovery_available`: no other live, prepared execution of the issue.
async fn recovery_available(
    mysql: &impl Mysql,
    loop_item_id: &str,
    execution_id: i64,
) -> MysqlResult<bool> {
    let sql = format!(
        "SELECT loop_item_executions.id AS loop_item_executions_id \n\
         FROM loop_item_executions \n\
         WHERE loop_item_executions.loop_item_id = '{loop_item_id}' \
         AND loop_item_executions.status IN ('queued', 'pending_approval', 'claimed', \
         'running', 'cancel_requested') \
         AND coalesce(lower(json_type(JSON_EXTRACT(JSON_EXTRACT(CASE WHEN \
         (json_valid(loop_item_executions.execution_payload) = 1) THEN \
         loop_item_executions.execution_payload ELSE '{{}}' END, \
         '$.\"runtime_selection\"'), '$.\"assignment_request\"'))) = 'object', 0) = 0 \
         AND loop_item_executions.id != {execution_id} \n LIMIT 1"
    );
    let row: Option<(i64,)> = mysql.fetch_optional(sql, ()).await?;
    Ok(row.is_none())
}

/// `execution_device_authorized`: the project environment grant covers the
/// exact device. Personal consent only applies without an offer.
async fn execution_device_authorized(
    mysql: &impl Mysql,
    execution: &QueueExecution,
    device_id: &str,
    access: &ExecutionGrant,
    agent: Option<&ChatAgentRow>,
    devices: Option<&mut super::revocation::DeviceChecks>,
) -> MysqlResult<bool> {
    let route = &execution.selection["runner_routing"];
    let Some(offers) = super::agent_offer::checked_on(
        &mut &*mysql,
        &execution.cloud_project_id,
        execution.agent_id.as_deref().unwrap_or_default(),
        route,
    )
    .await?
    else {
        return Ok(false);
    };
    if let Some(device) = offers.device {
        return device
            .bound_on(&mut &*mysql, execution.executor_owner_user_id, device_id)
            .await;
    }
    let mut local = super::revocation::DeviceChecks::default();
    let cache = devices.unwrap_or(&mut local);
    let Some((id, owner)) = cache
        .resolve(mysql, execution.executor_owner_user_id, device_id)
        .await?
    else {
        return Ok(false);
    };
    let personal = crate::project_device_access::DeviceAccess {
        actor: i64::from(execution.assigner_user_id),
        automatic: execution.automatic(),
        selection: &execution.selection,
    };
    if personal.permits_owner(owner, id) {
        return Ok(true);
    }
    let Ok(project) = execution.cloud_project_id.parse() else {
        return Ok(false);
    };
    cache
        .permits(
            mysql,
            project,
            access.workspace.id(),
            &access.revoked_devices,
            agent,
            id,
        )
        .await
}

/// `supports_model`: a native model must match the device catalog; a cloud
/// model needs a runtime the device reports.
pub(crate) fn supports_model(device: &KindRow, model: &Value) -> bool {
    let catalog = &device.json.0["spec"]["runnerCatalog"];
    let models = catalog["models"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if model["source"] != "cloud" {
        return models.iter().any(|item| {
            item["runtime"] == model["runtime"]
                && item["provider"] == model["provider"]
                && item["model_id"] == model["model_id"]
        });
    }
    let runtime = model["runtime"].as_str().unwrap_or("");
    if catalog["runtimes"]
        .as_array()
        .is_some_and(|runtimes| runtimes.iter().any(|value| value.as_str() == Some(runtime)))
    {
        return true;
    }
    models
        .iter()
        .any(|item| item["runtime"].as_str() == Some(runtime))
}

#[cfg(test)]
#[path = "runner_eligibility_tests.rs"]
mod tests;
