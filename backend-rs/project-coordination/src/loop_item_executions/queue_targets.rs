// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Discover execution targets for the post-assignment queue notification.
//! The consumer has its own session, without a retained caller or issue view.
use super::{
    executions::{ExecutionRow, QueueExecution},
    runner_annotation::{
        IssueMeta, RunnerContext, device_grants, legacy_project_environment_ids, route_id,
    },
    runner_eligibility::eligible_runner,
};
use crate::{
    RunnerCloudModels,
    board_snapshot::repository::ProjectMetadata,
    cloud_projects::{LOOP_ITEMS_COLUMNS, WORKSPACE_ID_COLUMN},
    loop_tasks::loop_repository::EXECUTION_COLUMNS,
};
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use chrono::{NaiveDateTime, Utc};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use wegent_python_compat::{py_set_order::SetOrder, py_str_set_order::PyStrSetOrder};
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

use wegent_backend_persistence::sql_support::quote_sql_literal as literal;

type Targets = BTreeSet<(i64, String)>;

pub(crate) async fn load_issue(mysql: &impl Mysql, id: &str) -> MysqlResult<Option<IssueMeta>> {
    #[derive(FromMysqlRow)]
    struct Issue {
        #[mysql(rename = "loop_items_cloud_project_id")]
        project: String,
        #[mysql(rename = "loop_items_metadata")]
        metadata: Option<Json<Value>>,
    }
    let row: Option<Issue> = mysql
        .fetch_optional(
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND \
         loop_items.resource_type IN ('task')",
                literal(id)
            ),
            (),
        )
        .await?;
    Ok(row.map(|r| IssueMeta {
        cloud_project_id: r.project,
        metadata: r.metadata.map(|m| m.0).unwrap_or_default(),
    }))
}

#[derive(FromMysqlRow)]
struct Project {
    #[mysql(rename = "anon_1")]
    workspace: Option<i64>,
    #[mysql(rename = "loop_items_status")]
    status: String,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<ProjectMetadata>>,
}

async fn project(mysql: &impl Mysql, id: i64) -> MysqlResult<Option<Project>> {
    mysql.fetch_optional(
        format!(
            "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id \
         = '{id}' AND loop_items.resource_type IN ('project')"
        ), (),
    ).await
}

/// Explicit project consent and legacy owner-installed agents each resolve
/// their parent project independently in the background session.
pub(crate) async fn project_devices(
    mysql: &impl Mysql,
    id: i64,
    agent: Option<&str>,
) -> MysqlResult<SetOrder> {
    let mut ids = SetOrder::new();
    if let Some(workspace) = project(mysql, id).await?.and_then(|p| p.workspace) {
        let w = device_grants(mysql, "workspace", &workspace.to_string()).await?;
        let p = device_grants(mysql, "project", &id.to_string()).await?;
        ids = w.intersection(&p);
    }
    // Catalog discovery considers all agents. Execution with no agent only
    // has the explicit workspace/project intersection.
    if agent == Some("") {
        return Ok(ids);
    }
    if let Some(p) = project(mysql, id).await?
        && p.status == "active"
        && let Some(w) = p.workspace
    {
        ids = ids.union(
            &legacy_project_environment_ids(
                mysql,
                id,
                w,
                p.metadata.as_ref(),
                agent.unwrap_or_default(),
            )
            .await?,
        );
    }
    Ok(ids)
}

fn readable_workspaces_sql(user: i32) -> String {
    format!(
        "SELECT kinds.id FROM kinds LEFT OUTER JOIN (SELECT resource_members.resource_id AS \
         resource_id, CASE resource_members.`role` WHEN 'Owner' THEN 'Maintainer' WHEN \
         'Reporter' THEN 'Viewer' ELSE resource_members.`role` END AS `role` FROM \
         resource_members WHERE resource_members.resource_type = 'Workspace' AND \
         resource_members.entity_type = 'user' AND resource_members.entity_id = '{user}' AND \
         resource_members.status = 'approved' AND resource_members.`role` IN ('Owner', \
         'Maintainer', 'Developer', 'Viewer', 'Reporter')) AS anon_1 ON anon_1.resource_id = \
         kinds.id WHERE kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true AND \
         (kinds.user_id = {user} OR anon_1.resource_id IS NOT NULL)"
    )
}

/// A fixed device outside the project's consent set may still be visible via
/// the user's own devices or a readable workspace. Never expose other names.
pub(crate) async fn visible_environment(
    mysql: &impl Mysql,
    user: i32,
    id: i64,
) -> MysqlResult<bool> {
    let workspaces = readable_workspaces_sql(user);
    let row: Option<(i64,)> = mysql
        .fetch_optional(
            format!(
                "SELECT id FROM kinds WHERE id={id} AND kind='Device' AND namespace='default' AND \
         ((user_id={user} AND is_active=1) OR EXISTS (SELECT 1 FROM resource_members g \
         JOIN ({workspaces}) w ON g.entity_id=CAST(w.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci WHERE g.resource_type='Device' \
         AND g.resource_id={id} AND g.entity_type='workspace' AND g.status='approved' \
         AND g.`role` IN ('Owner','Maintainer','Developer')))"
            ),
            (),
        )
        .await?;
    Ok(row.is_some())
}

async fn visible(mysql: &impl Mysql, execution: &QueueExecution) -> MysqlResult<Vec<i64>> {
    // Discovery only nominates a candidate. eligible_runner revalidates
    // authorizations for the exact agent, device and model before delivery.
    let policy = &execution.selection["runner_routing"]["execution_policy"];
    if policy["mode"] == "fixed" {
        return Ok(super::runner_annotation::integer(&policy["environment_id"])
            .filter(|id| *id > 0)
            .into_iter()
            .collect());
    }
    let user = execution.assigner_user_id;
    #[derive(FromMysqlRow)]
    struct DeviceId {
        #[mysql(rename = "kinds_id")]
        id: i64,
    }
    let owned: Vec<DeviceId> = mysql
        .fetch_all(
        format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {user} AND kinds.namespace = \
         'default' AND kinds.kind = 'Device' AND kinds.is_active = true"
        ), (),
    ).await?;
    let workspaces: Vec<(i64,)> = mysql.fetch_all(readable_workspaces_sql(user), ()).await?;
    let mut workspace_ids = SetOrder::new();
    for (id,) in workspaces {
        workspace_ids.add(id)
    }
    let mut shared = SetOrder::new();
    for id in workspace_ids.order() {
        shared.update(&device_grants(mysql, "workspace", &id.to_string()).await?);
    }
    if let Ok(id) = execution.cloud_project_id.parse::<i64>() {
        shared.update(&project_devices(mysql, id, None).await?);
    }
    let owned: SetOrder = owned.into_iter().map(|d| d.id).collect();
    Ok(owned.union(&shared).order())
}

fn id_filter(ids: &[i64]) -> String {
    if ids.is_empty() {
        return "kinds.id IN (NULL) AND (1 != 1)".into();
    }
    format!(
        "kinds.id IN ({})",
        ids.iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(", ")
    )
}

async fn unbound(mysql: &impl Mysql, targets: &mut Targets) -> MysqlResult<()> {
    let projects: Vec<(Option<i64>, Option<String>)> = mysql
        .fetch_all(
            format!(
                "SELECT DISTINCT loop_item_executions.executor_owner_user_id, \
         loop_item_executions.cloud_project_id FROM loop_item_executions WHERE {QUEUED} AND \
         loop_item_executions.execution_device_id = '' AND {ROUTED} = 0 AND {PENDING} = 0"
            ),
            (),
        )
        .await?;
    if projects.is_empty() {
        return Ok(());
    }
    let ids = PyStrSetOrder::from_values(
        projects
            .iter()
            .filter_map(|(_, p)| p.as_deref())
            .filter(|p| !p.is_empty()),
    )
    .order();
    let filter = if ids.is_empty() {
        "resource_members.entity_id IN (NULL) AND (1 != 1)".into()
    } else {
        format!(
            "resource_members.entity_id IN ({})",
            ids.iter()
                .map(|id| literal(id))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let rows: Vec<(Option<String>, Option<i64>)> = mysql
        .fetch_all(
            format!(
                "SELECT resource_members.entity_id AS resource_members_entity_id, \
         resource_members.resource_id AS resource_members_resource_id FROM resource_members \
         WHERE resource_members.resource_type = 'Device' AND resource_members.entity_type = \
         'project' AND {filter} AND resource_members.status = 'approved'"
            ),
            (),
        )
        .await?;
    let mut grants = HashMap::<String, SetOrder>::new();
    let mut order = Vec::new();
    for (key, id) in rows {
        let (Some(key), Some(id)) = (key, id) else {
            continue;
        };
        if key.is_empty() || id == 0 {
            continue;
        }
        let entries = grants.entry(key.clone()).or_insert_with(|| {
            order.push(key);
            SetOrder::new()
        });
        entries.add(id);
    }
    let mut all = SetOrder::new();
    for key in order {
        for id in grants[&key].order() {
            all.add(id)
        }
    }
    let ids = all.order();
    if ids.is_empty() {
        return Ok(());
    }
    let devices: Vec<KindRow> = mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE {} AND kinds.kind = 'Device' AND \
         kinds.is_active IS true",
                id_filter(&ids)
            ),
            (),
        )
        .await?;
    let devices: HashMap<_, _> = devices.into_iter().map(|d| (d.id, d)).collect();
    let owners: HashSet<_> = projects
        .iter()
        .filter_map(|(user, key)| Some((key.as_ref()?, user.filter(|id| *id != 0)?)))
        .collect();
    for (key, ids) in grants {
        for id in ids.order() {
            if let Some(d) = devices.get(&id)
                && owners.contains(&(&key, d.user_id))
            {
                add_device(targets, d);
            }
        }
    }
    Ok(())
}

fn add_device(targets: &mut Targets, d: &KindRow) {
    let route = route_id(d);
    if !route.is_empty() {
        targets.insert((d.user_id, route));
    }
}

async fn routed(
    mysql: &impl Mysql,
    redis: Option<&brz_redis::RedisService>,
    cloud: &dyn RunnerCloudModels,
    targets: &mut Targets,
) -> MysqlResult<()> {
    let rows: Vec<ExecutionRow> = mysql
        .fetch_all(
        format!(
            "SELECT {EXECUTION_COLUMNS} FROM loop_item_executions WHERE loop_item_executions.status \
         = 'queued' AND loop_item_executions.execution_device_id = '' AND {ROUTED} = 1"
        ), (),
    ).await?;
    let mut queued = Vec::with_capacity(rows.len());
    let mut all = SetOrder::new();
    for row in rows {
        let execution = QueueExecution::from_row(&row);
        let ids = visible(mysql, &execution).await?;
        for &id in &ids {
            all.add(id)
        }
        queued.push((execution, ids));
    }
    let rows: Vec<KindRow> = mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE {} AND kinds.kind = 'Device' AND \
         kinds.is_active IS true",
                id_filter(&all.order())
            ),
            (),
        )
        .await?;
    let devices: HashMap<_, _> = rows.into_iter().map(|d| (d.id, d)).collect();
    let offers = super::agent_offer::DiscoveryOffers::load(
        &mut &*mysql,
        queued.iter().map(|(execution, _)| execution),
    )
    .await?;
    for (execution, ids) in queued {
        for id in ids {
            if let Some(d) = devices.get(&id)
                && (d.namespace == "default"
                    || execution.selection["runner_routing"]
                        .get("project_device_offer")
                        .is_some())
                && !route_id(d).is_empty()
                && eligible_runner(
                    mysql,
                    redis,
                    cloud,
                    &execution,
                    d,
                    RunnerContext::Discovery(&offers),
                )
                .await?
            {
                add_device(targets, d);
            }
        }
    }
    Ok(())
}

#[derive(FromMysqlRow)]
struct Cleanup {
    #[mysql(rename = "loop_items_task_user_id")]
    user: Option<i64>,
    #[mysql(rename = "loop_items_status")]
    status: String,
    #[mysql(rename = "loop_items_due_at")]
    due: Option<NaiveDateTime>,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<Value>>,
    #[mysql(rename = "loop_items_device_id")]
    device: Option<String>,
}

fn cleanup_target(row: Cleanup, now: NaiveDateTime) -> Option<(i64, String)> {
    let user = row.user.filter(|id| *id != 0)?;
    if row.status != "cancelled" && row.due.is_none_or(|due| due > now) {
        return None;
    }
    let id = row
        .metadata
        .as_ref()
        .and_then(|m| m.0["execution_target_id"].as_str())
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or(row.device)?;
    (!id.is_empty()).then_some((user, id))
}

pub async fn discover(
    mysql: &impl Mysql,
    redis: Option<&brz_redis::RedisService>,
    cloud: &dyn RunnerCloudModels,
) -> MysqlResult<Targets> {
    let bound: Vec<(Option<i64>, Option<String>)> = mysql
        .fetch_all(
            format!(
                "SELECT DISTINCT loop_item_executions.executor_owner_user_id, \
         loop_item_executions.execution_device_id FROM loop_item_executions WHERE {QUEUED} AND \
         loop_item_executions.execution_device_id IS NOT NULL AND \
         loop_item_executions.execution_device_id != ''"
            ),
            (),
        )
        .await?;
    let mut targets: Targets = bound
        .into_iter()
        .filter_map(|(u, d)| Some((u?, d?)))
        .filter(|(u, d)| *u != 0 && !d.is_empty())
        .collect();
    unbound(mysql, &mut targets).await?;
    routed(mysql, redis, cloud, &mut targets).await?;
    let now = Utc::now().naive_utc();
    let cleanup: Vec<Cleanup> = mysql
        .fetch_all(
        format!(
            "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.status IN ('pending', \
         'executing', 'cancelled') AND loop_items.resource_type IN ('workspace_cleanup')"
        ), (),
    ).await?;
    targets.extend(
        cleanup
            .into_iter()
            .filter_map(|row| cleanup_target(row, now)),
    );
    Ok(targets)
}
const QUEUED: &str = "loop_item_executions.status = 'queued' AND loop_item_executions.execution_environment IN ('local', 'cloud')";
pub const PENDING: &str = "coalesce(lower(json_type(JSON_EXTRACT(JSON_EXTRACT(CASE WHEN \
         (json_valid(loop_item_executions.execution_payload) = 1) THEN \
         loop_item_executions.execution_payload ELSE '{}' END, '$.\"runtime_selection\"'), \
         '$.\"assignment_request\"'))) = 'object', 0)";
const ROUTED: &str = "coalesce(lower(json_type(CASE WHEN (lower(json_type(JSON_EXTRACT(CASE WHEN \
         (json_valid(loop_item_executions.execution_payload) = 1) THEN \
         loop_item_executions.execution_payload ELSE '{}' END, '$.\"runtime_selection\"'))) = \
         'object') THEN JSON_EXTRACT(JSON_EXTRACT(CASE WHEN \
         (json_valid(loop_item_executions.execution_payload) = 1) THEN \
         loop_item_executions.execution_payload ELSE '{}' END, '$.\"runtime_selection\"'), \
         '$.\"runner_routing\"') ELSE JSON_EXTRACT(CASE WHEN \
         (json_valid(loop_item_executions.execution_payload) = 1) THEN \
         loop_item_executions.execution_payload ELSE '{}' END, '$.\"runner_routing\"') END)) = \
         'object', 0)";

pub(crate) struct DenialEvidence {
    pub devices: Vec<KindRow>,
    pub workspace_devices: HashSet<i64>,
}

/// Include rejected grants and inactive devices in the denial evidence.
/// Never log full grant, device or agent documents.
pub(crate) async fn log_denial(
    mysql: &impl Mysql,
    project_id: i64,
    user_id: i32,
    agent_id: &str,
    policy: &Value,
    authorized: &SetOrder,
) -> MysqlResult<DenialEvidence> {
    #[derive(FromMysqlRow)]
    struct Grant {
        #[mysql(rename = "resource_members_resource_id")]
        device: i64,
        #[mysql(rename = "resource_members_status")]
        status: String,
        #[mysql(rename = "resource_members_role")]
        role: String,
        entity_type: String,
    }
    let workspace = project(mysql, project_id).await?.and_then(|p| p.workspace);
    let scope = format!(
        "resource_members.entity_type = 'project' AND resource_members.entity_id = '{project_id}'"
    );
    let scopes = match workspace {
        Some(id) => format!(
            "({scope} OR resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{id}')"
        ),
        None => scope,
    };
    let sql = format!(
        "SELECT resource_members.resource_id AS resource_members_resource_id, resource_members.status AS resource_members_status, resource_members.`role` AS resource_members_role, resource_members.entity_type FROM resource_members \
         WHERE resource_members.resource_type = 'Device' AND {scopes} ORDER BY resource_members.id"
    );
    let grants: Vec<Grant> = mysql.fetch_all(sql, ()).await?;
    let mut ids = authorized.union(&grants.iter().map(|g| g.device).collect());
    if policy["mode"] == "fixed"
        && let Some(id) = super::runner_annotation::integer(&policy["environment_id"])
    {
        ids.add(id);
    }
    let agent = if agent_id.is_empty() {
        None
    } else {
        super::runner_eligibility::chat_agent_by_id(mysql, agent_id).await?
    };
    let project = project(mysql, project_id).await?;
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE {} ORDER BY kinds.id",
        id_filter(&ids.order())
    );
    let devices: Vec<KindRow> = mysql.fetch_all(sql, ()).await?;
    tracing::warn!(project_id,user_id,agent_id,?workspace,authorized=?authorized.order(),
        agent_found=agent.is_some(),status=?project.map(|p|p.status),
        grants=?grants.iter().map(|g|(g.device,&g.role,&g.status)).collect::<Vec<_>>(),
        devices=?devices.iter().map(|d|(d.id,d.user_id,d.is_active)).collect::<Vec<_>>(),
        "Runner environment denied");
    let workspace_devices = grants
        .into_iter()
        .filter(|g| {
            g.entity_type == "workspace"
                && g.status == "approved"
                && matches!(g.role.as_str(), "Owner" | "Maintainer" | "Developer")
        })
        .map(|g| g.device)
        .collect();
    Ok(DenialEvidence {
        devices,
        workspace_devices,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cleanup_uses_route_first_and_skips_future_work_unless_cancelled() {
        let now = chrono::DateTime::UNIX_EPOCH.naive_utc();
        let row = |status: &str, due, metadata| Cleanup {
            user: Some(7),
            status: status.to_string(),
            due,
            metadata: Some(Json(metadata)),
            device: Some("fallback".into()),
        };
        assert_eq!(cleanup_target(row("pending", None, json!({})), now), None);
        assert_eq!(
            cleanup_target(
                row(
                    "executing",
                    Some(now + chrono::Duration::seconds(1)),
                    json!({})
                ),
                now
            ),
            None
        );
        assert_eq!(
            cleanup_target(row("cancelled", None, json!({})), now),
            Some((7, "fallback".into()))
        );
        assert_eq!(
            cleanup_target(
                row("pending", Some(now), json!({"execution_target_id":"route"})),
                now
            ),
            Some((7, "route".into()))
        );
    }

    #[tokio::test]
    async fn no_unbound_executions_skips_the_grant_lookup() {
        use crate::sql_test_support::KindQueryCapture;
        let mysql = KindQueryCapture::default();
        let mut targets = Targets::new();
        unbound(&mysql, &mut targets).await.unwrap();
        assert!(targets.is_empty());
        assert_eq!(mysql.queries().len(), 1);
        assert_eq!(id_filter(&[]), "kinds.id IN (NULL) AND (1 != 1)");
    }

    #[tokio::test]
    async fn fixed_offer_discovery_batches_duplicate_agents_and_denies_missing_grants() {
        use super::super::agent_offer::DiscoveryOffers;
        use crate::sql_test_support::KindQueryCapture;
        let route = json!({"execution_policy":{"mode":"fixed","environment_id":"82"},"project_device_offer":"28","model":{"source":"cloud"}});
        let execution = QueueExecution {
            id: 1,
            loop_item_id: "10".into(),
            cloud_project_id: "11".into(),
            agent_id: Some("100".into()),
            team_id: None,
            assigner_user_id: 12,
            status: "queued".into(),
            execution_environment: "local".into(),
            executor_owner_user_id: 12,
            execution_device_id: None,
            runtime_device_id: None,
            automation_run_id: None,
            selection: json!({"runner_routing":route,"group_runner_requirements":{"101":route}}),
            origin: Value::Null,
            runtime_request: Value::Null,
        };
        for count in [1, 400] {
            let mysql = KindQueryCapture::default();
            assert_eq!(visible(&mysql, &execution).await.unwrap(), vec![82]);
            assert!(mysql.queries().is_empty());
            let offers = DiscoveryOffers::load(&mut &mysql, std::iter::repeat_n(&execution, count))
                .await
                .unwrap();
            assert_eq!(mysql.queries().len(), 1);
            assert!(offers.checked("11", "100", &route).is_none());
            assert!(offers.checked("11", "101", &route).is_none());
        }
    }

    #[tokio::test]
    async fn execution_without_an_agent_only_uses_explicit_grants() {
        use crate::sql_test_support::KindQueryCapture;
        let mysql = KindQueryCapture::default();
        assert!(
            project_devices(&mysql, 1, Some(""))
                .await
                .unwrap()
                .order()
                .is_empty()
        );
        assert_eq!(mysql.queries().len(), 1);
    }
}
