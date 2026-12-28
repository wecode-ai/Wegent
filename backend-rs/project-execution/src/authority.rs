// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Durable snapshots are inputs, never continuing permission grants (CP15/16).
use anyhow::{Context, Result, bail};
use brz_mysql::{FromMysqlRow, MysqlTransactionService};
use futures_util::future::BoxFuture;
use wegent_access::permissions::ResourceLookup;
use wegent_backend_persistence::transaction_view::TransactionView;
use wegent_device_identity::DeviceKindRow;
use wegent_project_coordination::{
    loop_item_executions, project_authority as authority, project_device_access as device_access,
    project_execution::Execution,
    project_group_access as groups, project_issues as issues,
    project_store::{LIVE, Node},
};

use crate::{agents, binding};

pub struct ClaimingDevice<'a> {
    pub owner_id: i64,
    pub record: &'a DeviceKindRow,
}

/// Unlocked checks refresh external Issue carriers. Under the writer lock the
/// only valid input is the row that the caller has already locked.
enum IssueSource<'a> {
    Refresh { credential_key: &'a str },
    Locked(&'a Node),
}

/// Retain the record resolved by the authorization check. Admission compares
/// the preflight and transaction results before persisting this identity.
pub struct ExecutionGrant {
    context: serde_json::Value,
    pub coordinator: Option<i64>,
}

pub async fn authorized(
    resources: ResourceLookup<'_>,
    credential_key: &str,
    row: &Execution,
) -> Result<bool> {
    preflight(resources, credential_key, row, None, None)
        .await
        .map(|grant| grant.is_some())
}

pub async fn authorized_for_claim(
    resources: ResourceLookup<'_>,
    credential_key: &str,
    row: &Execution,
    project_reads: &authority::ProjectReads,
    claimant: ClaimingDevice<'_>,
) -> Result<Option<ExecutionGrant>> {
    preflight(
        resources,
        credential_key,
        row,
        Some(project_reads),
        Some(claimant),
    )
    .await
}

fn preflight<'a>(
    resources: ResourceLookup<'a>,
    credential_key: &'a str,
    row: &'a Execution,
    project_reads: Option<&'a authority::ProjectReads>,
    claimant: Option<ClaimingDevice<'a>>,
) -> BoxFuture<'a, Result<Option<ExecutionGrant>>> {
    Box::pin(async move {
        let mut query = resources.mysql;
        check_authority(
            resources,
            &mut query,
            row,
            IssueSource::Refresh { credential_key },
            project_reads,
            claimant,
        )
        .await
    })
}

pub async fn authorized_for_claim_on(
    resources: ResourceLookup<'_>,
    tx: &mut MysqlTransactionService,
    row: &Execution,
    issue: &Node,
    claimant: ClaimingDevice<'_>,
) -> Result<Option<ExecutionGrant>> {
    check_locked(resources, tx, row, issue, Some(claimant)).await
}

pub async fn authorized_on(
    resources: ResourceLookup<'_>,
    tx: &mut MysqlTransactionService,
    row: &Execution,
    issue: &Node,
) -> Result<bool> {
    authorized_context_on(resources, tx, row, issue)
        .await
        .map(|context| context.is_some())
}

/// Keep the context validated by the same writer transaction for consumers of the grant.
pub fn authorized_context_on<'a>(
    resources: ResourceLookup<'a>,
    tx: &'a mut MysqlTransactionService,
    row: &'a Execution,
    issue: &'a Node,
) -> BoxFuture<'a, Result<Option<serde_json::Value>>> {
    Box::pin(async move {
        Ok(check_locked(resources, tx, row, issue, None)
            .await?
            .map(|g| g.context))
    })
}

fn check_locked<'a>(
    resources: ResourceLookup<'a>,
    tx: &'a mut MysqlTransactionService,
    row: &'a Execution,
    issue: &'a Node,
    claimant: Option<ClaimingDevice<'a>>,
) -> BoxFuture<'a, Result<Option<ExecutionGrant>>> {
    Box::pin(async move {
        // Team readiness must see the same grants and must not borrow a second
        // pool connection while this execution holds the writer.
        let view = TransactionView::new(tx, resources.mysql);
        check_authority(
            resources,
            &mut &view,
            row,
            IssueSource::Locked(issue),
            None,
            claimant,
        )
        .await
    })
}

async fn check_authority(
    resources: ResourceLookup<'_>,
    query: &mut &impl brz_mysql::Mysql,
    row: &Execution,
    source: IssueSource<'_>,
    project_reads: Option<&authority::ProjectReads>,
    claimant: Option<ClaimingDevice<'_>>,
) -> Result<Option<ExecutionGrant>> {
    match require_on(resources, query, row, source, project_reads, claimant).await {
        Ok(grant) => Ok(Some(grant)),
        Err(error) if infrastructure(&error) => Err(error),
        Err(_) => Ok(None),
    }
}

pub fn infrastructure(error: &anyhow::Error) -> bool {
    error
        .chain()
        .any(|cause| cause.is::<brz_mysql::MysqlError>())
        || provider_unavailable(error)
}

fn provider_unavailable(error: &anyhow::Error) -> bool {
    error.chain().any(|error| {
        error.is::<brz_http::Error>()
            || error
                .downcast_ref::<issues::ProviderRequestError>()
                .is_some_and(|error| error.status != 404)
    })
}

async fn require_on(
    resources: ResourceLookup<'_>,
    query: &mut &impl brz_mysql::Mysql,
    row: &Execution,
    source: IssueSource<'_>,
    project_reads: Option<&authority::ProjectReads>,
    claimant: Option<ClaimingDevice<'_>>,
) -> Result<ExecutionGrant> {
    let access = authority::execution_access_with_reads_on(
        query,
        &row.cloud_project_id,
        row.assigner_user_id,
        project_reads,
    )
    .await?;
    let project = access.project;
    // The unlocked preflight refreshes external-provider Issues before the
    // writer locks their local carrier.
    let fetched;
    let issue = match source {
        IssueSource::Locked(issue) => issue,
        IssueSource::Refresh { credential_key } => {
            fetched = issues::load_execution_issue(
                &issues::IssueStore {
                    mysql: resources.mysql,
                    credential_key,
                },
                &project,
                &row.loop_item_id,
                row.assigner_user_id,
            )
            .await?;
            &fetched
        }
    };
    authority::require_issue_with_priority_on(
        query,
        &project,
        issue,
        row.assigner_user_id,
        access.priority,
    )
    .await?;
    let context = row.context();
    if (context["comment_continue_task_id"].as_str().is_some()
        || context["dispatch_protocol_version"] == 2)
        && context["dispatch_kind"] == "collaboration_group"
        && !groups::current_dispatch(&issue.metadata.0, &context)
    {
        bail!("Collaboration dispatch is no longer active");
    }
    let coordinator = binding::require_execution_binding_on(
        query,
        &row.cloud_project_id,
        row.assigner_user_id,
        &context,
    )
    .await?;
    group_on(resources, query, row, access.workspace_id, &context).await?;
    let grant = ExecutionGrant {
        context,
        coordinator,
    };
    agent_use_on(
        resources,
        query,
        row,
        access.workspace_id,
        &row.agent_id,
        row.team_id,
    )
    .await?;
    let bound = if row.runtime_device_id.is_empty() {
        &row.execution_device_id
    } else {
        &row.runtime_device_id
    };
    let check_bound = row.execution_environment != "wegent" && !bound.is_empty();
    if !check_bound && claimant.is_none() {
        return Ok(grant);
    }

    let selection = row.selection();
    let route = &selection["runner_routing"];
    let offers = loop_item_executions::agent_offer::checked_on(
        query,
        &row.cloud_project_id,
        &row.agent_id,
        route,
    )
    .await?
    .context("Project resource offer revoked")?;
    let environments = if let Some(device) = offers.device {
        if check_bound
            && !device
                .bound_on(query, row.executor_owner_user_id, bound)
                .await?
        {
            bail!("Device authorization revoked");
        }
        if let Some(claimant) = claimant
            && (claimant.record.id != device.resource
                || claimant.owner_id != i64::from(device.owner))
        {
            bail!("Device authorization revoked");
        }
        return Ok(grant);
    } else {
        authority::execution_environment_ids_with_reads_on(
            query,
            &row.cloud_project_id,
            &row.agent_id,
            project_reads,
        )
        .await?
    };
    if check_bound {
        let device = wegent_device_identity::resolve_owned_device_alias_on(
            query,
            row.executor_owner_user_id,
            bound,
        )
        .await?
        .context("Device unavailable")?;
        require_device(row, &environments, row.executor_owner_user_id, &device)?;
    }
    if let Some(claimant) = claimant {
        require_device(row, &environments, claimant.owner_id, claimant.record)?;
    }
    Ok(grant)
}

fn require_device(
    row: &Execution,
    environments: &std::collections::BTreeSet<i64>,
    owner_id: i64,
    device: &DeviceKindRow,
) -> Result<()> {
    if !environments.contains(&device.id)
        && !row.permits_personal_device(
            device_access::personal_owner(owner_id, &device.json),
            device.id,
        )
    {
        bail!("Device authorization revoked");
    }
    Ok(())
}

async fn agent_use_on(
    resources: ResourceLookup<'_>,
    query: &mut &impl brz_mysql::Mysql,
    row: &Execution,
    workspace_id: i64,
    agent_id: &str,
    mut team_id: i64,
) -> Result<()> {
    let mut authorized_team = None;
    if !agent_id.is_empty() {
        let agent = authority::agent_execution_on(
            query,
            &row.cloud_project_id,
            workspace_id,
            agent_id,
            row.assigner_user_id,
        )
        .await?;
        if let Some(authority::AuthorizedAgent { metadata, team }) = agent {
            let bound = authority::integer(&metadata["wegent_team_id"]).unwrap_or(0);
            if team_id != 0 && bound != team_id {
                bail!("Assigned Team binding changed");
            }
            team_id = bound;
            authorized_team = team;
            if !row.assignment_pending() {
                let selection = row.selection();
                let id = selection["runtime_profile_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .or_else(|| {
                        metadata["default_runtime_profile_id"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                    });
                if let Some(id) = id {
                    #[derive(FromMysqlRow)]
                    struct Profile {
                        id: String,
                    }
                    let profile:Option<Profile>=query.fetch_optional(format!("SELECT id FROM loop_items WHERE id=? AND resource_type='runtime_profile' AND status='active' AND {LIVE}"),(id,)).await?;
                    if profile.as_ref().is_none_or(|profile| profile.id.is_empty()) {
                        bail!("Runtime profile unavailable")
                    }
                }
            }
        } else if let Ok(id) = agent_id.parse::<i64>() {
            team_id = id;
        } else {
            bail!("Agent unavailable")
        }
    }
    if team_id != 0 {
        let team = match authorized_team {
            Some(team) => team,
            None => {
                authority::team_execution_on(query, &row.cloud_project_id, workspace_id, team_id)
                    .await?
            }
        };
        if !row.assignment_pending() {
            agents::execution_readiness(
                *query,
                resources.redis,
                resources.entity_resolvers,
                &team,
                row.assigner_user_id,
                None,
            )
            .await?;
        }
    }
    Ok(())
}

async fn group_on(
    resources: ResourceLookup<'_>,
    query: &mut &impl brz_mysql::Mysql,
    row: &Execution,
    workspace: i64,
    context: &serde_json::Value,
) -> Result<()> {
    let root;
    let snapshot = if context["dispatch_protocol_version"] == 2
        && context["dispatch_role"] == "member"
    {
        let id = groups::coordination_key(
            "issue_coordination",
            &[
                &row.cloud_project_id,
                &row.loop_item_id,
                context["dispatch_id"]
                    .as_str()
                    .context("Missing collaboration dispatch")?,
            ],
        );
        let (document,): (brz_mysql::Json<serde_json::Value>,) = query.fetch_optional(
            "SELECT metadata FROM project_chat_messages WHERE message_id=? AND message_type='coordination'",(id,)
        ).await?.context("Collaboration dispatch unavailable")?;
        root = document;
        &root.0["group"]
    } else {
        &context["collaboration_group"]
    };
    if !snapshot.is_object() {
        return Ok(());
    }
    groups::authorize_snapshot_on(query, &row.cloud_project_id, snapshot, row.assigner_user_id)
        .await?;
    if context["dispatch_protocol_version"] == 2 {
        // Membership authorization covers the snapshot; readiness belongs to the selected assignee.
        return Ok(());
    }
    let members = std::iter::once(&snapshot["leader"])
        .chain(snapshot["members"].as_array().into_iter().flatten())
        .chain(
            snapshot["stages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|stage| stage.get("assignee")),
        );
    let mut checked = std::collections::BTreeSet::new();
    for member in members.filter(|member| member["kind"] == "agent") {
        let id = groups::member_id(member);
        if id.is_empty() {
            bail!("Invalid group Agent identity");
        }
        if checked.insert(id.clone()) {
            agent_use_on(resources, query, row, workspace, &id, 0).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_outages_never_become_collaboration_revocations() {
        for status in [401, 403, 429, 500, 503] {
            assert!(infrastructure(&anyhow::Error::new(
                issues::ProviderRequestError { status }
            )));
        }
        assert!(!infrastructure(&anyhow::Error::new(
            issues::ProviderRequestError { status: 404 }
        )));
        assert!(infrastructure(&anyhow::Error::new(
            brz_mysql::MysqlError::QueryTimedOut
        )));
        assert!(!infrastructure(&anyhow::anyhow!(
            "Agent resource authorization revoked"
        )));
    }
}
