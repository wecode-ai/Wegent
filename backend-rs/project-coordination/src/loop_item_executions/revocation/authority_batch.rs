// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A bounded view of the affected rows in the permission writer's transaction.
use super::super::runner_annotation::{DeviceConsent, device_consent, legacy_device};
use super::{ChatAgentRow, ExecutionRow, QueueExecution, quote_sql_literal};
use crate::loop_item_executions::runner_annotation::IssueMeta;
use crate::loop_tasks::loop_repository::LoopItemRepository;
use brz_mysql::{Json, Mysql, MysqlResult};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use tokio::sync::OnceCell;

#[derive(Default)]
struct Related {
    ids: Vec<String>,
    allowed: OnceCell<HashSet<String>>,
}

#[derive(Default)]
pub(in super::super) struct AuthorityBatch {
    pub(in super::super) issues: HashMap<String, IssueMeta>,
    pub(in super::super) agents: HashMap<String, ChatAgentRow>,
    related: HashMap<i32, Related>,
}

fn literals(values: HashSet<&str>) -> String {
    values
        .into_iter()
        .map(quote_sql_literal)
        .collect::<Vec<_>>()
        .join(",")
}

impl AuthorityBatch {
    pub(super) async fn load(
        mysql: &impl Mysql,
        rows: &[(QueueExecution, ExecutionRow)],
        retained: Option<&ChatAgentRow>,
    ) -> MysqlResult<Self> {
        let mut batch = Self::default();
        let mut issues = HashSet::new();
        let mut agents = HashSet::new();
        for (execution, _) in rows {
            let id = &execution.loop_item_id;
            issues.insert(id.as_str());
            batch
                .related
                .entry(execution.assigner_user_id)
                .or_default()
                .ids
                .push(id.clone());
            if let Some(agent) = execution.agent_id.as_deref()
                && !retained.is_some_and(|a| a.id == agent)
            {
                agents.insert(agent);
            }
        }
        if !issues.is_empty() {
            let sql = format!(
                "SELECT id,cloud_project_id,metadata FROM loop_items WHERE resource_type='task' AND id IN ({})",
                literals(issues)
            );
            let rows: Vec<(String, String, Option<Json<Value>>)> = mysql.fetch_all(sql, ()).await?;
            for (id, cloud_project_id, meta) in rows {
                batch.issues.insert(
                    id,
                    IssueMeta {
                        cloud_project_id,
                        metadata: meta.map(|m| m.0).unwrap_or_default(),
                    },
                );
            }
        }
        if !agents.is_empty() {
            let sql = format!("SELECT id AS loop_items_id, cloud_project_id AS loop_items_cloud_project_id,
                status AS loop_items_status, created_by_user_id AS loop_items_created_by_user_id,
                deleted_at AS loop_items_deleted_at, metadata AS loop_items_metadata, name AS loop_items_name,
                title AS loop_items_title FROM loop_items WHERE resource_type='chat_agent' AND id IN ({})",literals(agents));
            let rows: Vec<ChatAgentRow> = mysql.fetch_all(sql, ()).await?;
            batch
                .agents
                .extend(rows.into_iter().map(|a| (a.id.clone(), a)));
        }
        Ok(batch)
    }

    pub(in super::super) async fn related(
        &self,
        mysql: &impl Mysql,
        execution: &QueueExecution,
    ) -> MysqlResult<bool> {
        let user = execution.assigner_user_id;
        let Some(group) = self.related.get(&user) else {
            return Ok(false);
        };
        let allowed = group
            .allowed
            .get_or_try_init(|| async {
                LoopItemRepository::new(mysql)
                    .related_item_ids(&group.ids, user)
                    .await
            })
            .await?;
        Ok(allowed.contains(&execution.loop_item_id))
    }
}

// Transaction-local facts only. Consent tied to the actor, routing or a
// project offer must be checked separately for every execution.
#[derive(Default)]
pub(in super::super) struct DeviceChecks {
    identities: HashMap<(i64, String), Option<(i64, i64)>>,
    consents: HashMap<(i64, i64, i64), DeviceConsent>,
}

impl DeviceChecks {
    pub(in super::super) async fn resolve(
        &mut self,
        mysql: &impl Mysql,
        owner: i64,
        alias: &str,
    ) -> MysqlResult<Option<(i64, i64)>> {
        let entry = self.identities.entry((owner, alias.to_owned()));
        Ok(*match entry {
            std::collections::hash_map::Entry::Occupied(v) => v.into_mut(),
            std::collections::hash_map::Entry::Vacant(v) => {
                let device =
                    wegent_device_identity::resolve_owned_device_alias(mysql, owner, alias).await?;
                v.insert(device.map(|d| {
                    (
                        d.id,
                        crate::project_device_access::personal_owner(owner, &d.json),
                    )
                }))
            }
        })
    }

    pub(in super::super) async fn permits(
        &mut self,
        mysql: &impl Mysql,
        project: i64,
        workspace: Option<i64>,
        revoked: &std::collections::BTreeSet<i64>,
        agent: Option<&ChatAgentRow>,
        id: i64,
    ) -> MysqlResult<bool> {
        let Some(workspace) = workspace else {
            return Ok(false);
        };
        let entry = self.consents.entry((project, workspace, id));
        let consent = *match entry {
            std::collections::hash_map::Entry::Occupied(v) => v.into_mut(),
            std::collections::hash_map::Entry::Vacant(v) => {
                v.insert(device_consent(mysql, project, workspace, id).await?)
            }
        };
        match consent {
            DeviceConsent::Shared => return Ok(true),
            DeviceConsent::Denied => return Ok(false),
            DeviceConsent::LegacyOnly => {}
        }
        // The caller has validated the agent and its project. An old binding
        // can grant only its own device, never another agent's installation.
        let Some((owner, alias)) =
            agent.and_then(|a| legacy_device(a.created_by_user_id, a.metadata.as_ref()))
        else {
            return Ok(false);
        };
        Ok(!revoked.contains(&id)
            && self
                .resolve(mysql, owner, alias)
                .await?
                .is_some_and(|(device, _)| device == id))
    }
}
