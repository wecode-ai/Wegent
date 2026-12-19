//! Durable snapshots are inputs, never continuing permission grants (CP15/16).

use anyhow::{Context, Result, bail};
use brz_mysql::FromMysqlRow;

use super::super::project::{
    agents, authority, groups, issues,
    store::{LIVE, Node},
};
use super::{
    model::{COLUMNS, Execution},
    state,
};
use crate::{AppState, device_identity::DeviceKindRow};
use wegent_backend_persistence::mysql_query::MysqlQuery;
use wegent_project_coordination::loop_item_executions::REVOCATION_NOTE_PREFIX;

pub(super) async fn revoke(app: &AppState, row: &Execution) -> Result<Option<Execution>> {
    let note = format!("{REVOCATION_NOTE_PREFIX}issue_or_resource_unavailable");
    state::cancel(app, row, &note).await
}

pub(super) async fn sweep(app: &AppState, mut on_stop: impl FnMut(Execution)) -> Result<()> {
    // Bound this pass even when new work arrives ahead of the running range.
    let high_water: i64 = app
        .mysql
        .fetch_one("SELECT COALESCE(MAX(id), 0) FROM loop_item_executions", ())
        .await?;
    let mut cursor = (String::new(), String::new(), 0_i64);
    loop {
        let (status, device, id) = &cursor;
        // The status/device index carries the primary key as its final component.
        let rows: Vec<Execution> = app.mysql.fetch_all(
            format!("SELECT {COLUMNS} FROM loop_item_executions
                     WHERE id <= ? AND status IN ('pending_approval','waiting_runtime','queued','claimed','running')
                     AND (status > ? OR (status = ? AND execution_device_id > ?)
                          OR (status = ? AND execution_device_id = ? AND id > ?))
                     ORDER BY loop_item_executions.status, loop_item_executions.execution_device_id, loop_item_executions.id LIMIT 100"),
            (high_water, status.as_str(), status.as_str(), device.as_str(), status.as_str(), device.as_str(), *id),
        ).await?;
        let Some(last) = rows.last() else { break };
        let done = rows.len() < 100;
        cursor = (
            last.status.clone(),
            last.execution_device_id.clone(),
            last.id,
        );
        for row in rows {
            match authorized(app, &row).await {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) if provider_unavailable(&error) => {
                    tracing::warn!(
                        execution_id = row.id,
                        "Execution authority unavailable during sweep"
                    );
                    continue;
                }
                Err(error) => return Err(error),
            }
            if let Some(cancelled) = revoke(app, &row).await?
                && cancelled.status == "cancel_requested"
            {
                on_stop(cancelled);
            }
        }
        if done {
            break;
        }
    }
    Ok(())
}

pub(crate) async fn authorized(app: &AppState, row: &Execution) -> Result<bool> {
    authorized_on(app, &mut &app.mysql, row, None).await
}

pub(crate) struct ClaimingDevice<'a> {
    pub owner_id: i64,
    pub record: &'a DeviceKindRow,
}

pub(crate) async fn authorized_for_claim_on(
    app: &AppState,
    query: &mut impl MysqlQuery,
    row: &Execution,
    locked_issue: Option<&Node>,
    project_reads: Option<&authority::ProjectReads>,
    claimant: ClaimingDevice<'_>,
) -> Result<bool> {
    check_authority(app, query, row, locked_issue, project_reads, Some(claimant)).await
}

/// Validate the current local Issue and revocable grants using the caller's
/// writer transaction when preparing or claiming a row.
pub(crate) async fn authorized_on(
    app: &AppState,
    query: &mut impl MysqlQuery,
    row: &Execution,
    locked_issue: Option<&Node>,
) -> Result<bool> {
    check_authority(app, query, row, locked_issue, None, None).await
}

async fn check_authority(
    app: &AppState,
    query: &mut impl MysqlQuery,
    row: &Execution,
    locked_issue: Option<&Node>,
    project_reads: Option<&authority::ProjectReads>,
    claimant: Option<ClaimingDevice<'_>>,
) -> Result<bool> {
    match require_on(app, query, row, locked_issue, project_reads, claimant).await {
        Ok(()) => Ok(true),
        Err(error) if infrastructure(&error) => Err(error),
        Err(_) => Ok(false),
    }
}

pub(crate) fn infrastructure(error: &anyhow::Error) -> bool {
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
    app: &AppState,
    query: &mut impl MysqlQuery,
    row: &Execution,
    locked_issue: Option<&Node>,
    project_reads: Option<&authority::ProjectReads>,
    claimant: Option<ClaimingDevice<'_>>,
) -> Result<()> {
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
    let issue = match locked_issue {
        Some(issue) => issue,
        None => {
            fetched = issues::load_execution_issue(
                &app.project_issues(),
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
    crate::project_coordination::require_execution_binding_on(
        query,
        &row.cloud_project_id,
        row.assigner_user_id,
        &context,
    )
    .await?;
    group_on(app, query, row, access.workspace_id).await?;
    agent_use_on(
        app,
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
        return Ok(());
    }

    let selection = row.selection();
    let route = &selection["runner_routing"];
    let offers = crate::loop_item_executions::agent_offer::checked_on(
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
        return Ok(());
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
        let device = crate::device_identity::resolve_owned_device_alias_on(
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
    Ok(())
}

fn require_device(
    row: &Execution,
    environments: &std::collections::BTreeSet<i64>,
    owner_id: i64,
    device: &DeviceKindRow,
) -> Result<()> {
    if !environments.contains(&device.id)
        && !row.permits_personal_device(
            super::super::project::device_access::personal_owner(owner_id, &device.json),
            device.id,
        )
    {
        bail!("Device authorization revoked");
    }
    Ok(())
}

async fn agent_use_on(
    app: &AppState,
    query: &mut impl MysqlQuery,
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
            agents::readiness(app, &team, row.assigner_user_id, None).await?;
        }
    }
    Ok(())
}

async fn group_on(
    app: &AppState,
    query: &mut impl MysqlQuery,
    row: &Execution,
    workspace: i64,
) -> Result<()> {
    let context = row.context();
    let root;
    let snapshot = if context["dispatch_protocol_version"] == 2
        && context["dispatch_role"] == "member"
    {
        let id = wegent_project_coordination::project_group_access::coordination_key(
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
    let mut members = vec![&snapshot["leader"]];
    if let Some(others) = snapshot["members"].as_array() {
        members.extend(others);
    }
    if let Some(stages) = snapshot["stages"].as_array() {
        members.extend(
            stages
                .iter()
                .filter_map(|stage| stage.get("assignee").filter(|value| !value.is_null())),
        );
    }
    for member in members {
        if member["kind"] == "agent" {
            let id = member["id"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| member["id"].as_i64().map(|id| id.to_string()))
                .context("Invalid group Agent identity")?;
            agent_use_on(app, query, row, workspace, &id, 0).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) async fn verify_revocation_sweep(mysql: &brz_mysql::MysqlService) -> Result<()> {
    let app = crate::app_test_support::app(mysql.clone());
    for status in ["queued", "running"] {
        mysql.execute(
            "INSERT INTO loop_item_executions(loop_item_id, cloud_project_id, status, execution_payload, error_message)
             VALUES ('missing-issue', '900001', ?, JSON_OBJECT('origin_context',JSON_OBJECT('dispatch_role','member')), '')",
            (status,),
        ).await?;
    }
    // A missing project denies both attempts. Only delivered work requires a stop.
    let mut ids = Vec::new();
    sweep(&app, |row| ids.push(row.id)).await?;
    let rows: Vec<Execution> = mysql.fetch_all(
        format!("SELECT {COLUMNS} FROM loop_item_executions WHERE loop_item_id='missing-issue' ORDER BY id"),
        (),
    ).await?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].status, "cancelled");
    assert_eq!(rows[1].status, "cancel_requested");
    assert!(ids.contains(&rows[1].id));
    for row in rows {
        assert!(super::model::revoked_cancellation(
            &row.status,
            &row.execution_note
        ));
        assert!(row.intent().get("assignment_result").is_none());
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
