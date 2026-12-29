// SPDX-License-Identifier: Apache-2.0

//! Resolve the speaker from recorded Runtime sessions, never from a client Agent id.
use super::super::{
    repository::{mysql_literal as lit, sha256_hex},
    write::WriteError,
};
use super::{Identity, LIVE, Message, authority, conflict, messages, too_early};
use crate::http_compat::FastApiError;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, MysqlTransaction, MysqlTransactionService};
use brz_redis::RedisService;
use serde_json::Value;
use std::collections::HashSet;
use wegent_device_identity::resolve_owned_device_alias_on;
use wegent_project_coordination::{
    loop_item_executions::{CommentExecution, TransactionView},
    loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS,
};

pub(super) struct Author<'a> {
    pub id: String,
    pub name: String,
    pub activity: Option<Message>,
    pub execution: Option<&'a CommentExecution>,
}

impl Author<'_> {
    pub fn member(&self) -> Option<&Message> {
        self.activity.as_ref().filter(|m| {
            m.meta()["dispatch_role"] == "member" || m.meta()["activity_type"] == "member_execution"
        })
    }
}

pub(crate) fn next_manager(session: &str, round: &str) -> String {
    let next = format!("{session}-manager-after-{round}");
    if next.chars().count() <= 255 {
        return next;
    }
    let identity = serde_json::to_vec(&[session, round]).expect("strings serialize");
    format!("collaboration-manager-{}", sha256_hex(&identity))
}

pub(crate) fn manager_session<'a>(
    initial: &str,
    task: &str,
    dispatch: &str,
    rounds: impl Iterator<Item = &'a Value>,
) -> Result<(), FastApiError> {
    let mut current = initial.to_owned();
    let mut known = HashSet::from([current.clone()]);
    let mut seen = HashSet::new();
    for meta in rounds {
        if meta["activity_type"] != "manager_assignment" || meta["dispatch_id"] != dispatch {
            continue;
        }
        let Some(round) = meta["coordination_round_id"]
            .as_str()
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(round) {
            continue;
        }
        if let Some(base) = meta["manager_runtime_task_id"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            if !known.contains(base) {
                return Err(conflict(
                    "Collaboration round has an invalid manager session",
                ));
            }
            current = base.to_owned();
        }
        current = next_manager(&current, round);
        known.insert(current.clone());
    }
    if !known.contains(task) {
        return Err(conflict(
            "Collaboration activity has an invalid manager session",
        ));
    }
    Ok(())
}

fn assignment<'a>(
    mut rows: impl Iterator<Item = &'a Value>,
    dispatch: &str,
    round: &str,
    id: &str,
) -> Option<&'a Value> {
    rows.find(|m| {
        m["activity_type"] == "manager_assignment"
            && m["dispatch_id"] == dispatch
            && m["coordination_round_id"] == round
    })?["dispatch_assignments"]
        .as_array()?
        .iter()
        .find(|v| v["assignment_id"] == id && v["assignee_type"] == "agent")
}

async fn check_assignment(
    tx: &mut MysqlTransactionService,
    dispatch: &CommentExecution,
    activity: &Message,
    scope: &str,
    who: &Identity,
) -> Result<(), WriteError> {
    let incomplete = || conflict("The collaboration member session identity is incomplete");
    let field = |key: &str| {
        activity.meta()[key]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(incomplete)
    };
    let round = field("coordination_round_id")?;
    let id = field("assignment_id")?;
    if activity.device.is_empty() || activity.task.is_empty() {
        return Err(incomplete().into());
    }
    let rows: Vec<Message> = tx
        .fetch_all(
            messages(&format!(
                "{scope} ORDER BY project_chat_messages.created_at DESC"
            )),
            (),
        )
        .await?;
    let assigned = assignment(rows.iter().map(Message::meta), &who.dispatch_id, round, id)
        .ok_or_else(|| conflict("The collaboration member assignment is unavailable"))?;
    let row = &dispatch.execution;
    let expected = format!("{}-member-{round}-{id}", row.runtime_task_id);
    let device = resolve_owned_device_alias_on(
        &mut &mut *tx,
        row.executor_owner_user_id,
        &row.runtime_device_id,
    )
    .await?;
    let member =
        resolve_owned_device_alias_on(&mut &mut *tx, row.executor_owner_user_id, &activity.device)
            .await?;
    if activity.task != expected
        || assigned["agent_id"] != activity.agent
        || assigned["runtime_task_id"] != expected
        || !device.zip(member).is_some_and(|(d, m)| d.id == m.id)
    {
        return Err(
            conflict("The collaboration member session does not match its assignment").into(),
        );
    }
    Ok(())
}

async fn speaker<'a>(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    tx: &mut MysqlTransactionService,
    runs: &'a [CommentExecution],
    dispatch: &CommentExecution,
    who: &Identity,
    scope: &str,
) -> Result<(String, Option<Message>, Option<&'a CommentExecution>), WriteError> {
    let row = &dispatch.execution;
    let manager = dispatch.origin()["manager_agent_id"]
        .as_str()
        .unwrap_or_default();
    let base = if row.runtime_task_id.is_empty() {
        dispatch.origin()["comment_continue_task_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("codex-queue-{}", row.id))
    } else {
        row.runtime_task_id.clone()
    };
    let initial = format!("{base}-manager-initial");
    let activities: Vec<Message> = tx
        .fetch_all(
            messages(&format!(
                "{scope} AND project_chat_messages.runtime_task_id = {} AND {LIVE} ORDER BY \
         project_chat_messages.id DESC",
                lit(&who.task_id)
            )),
            (),
        )
        .await?;
    for activity in activities {
        let m = activity.meta();
        if initial == who.task_id
            && m["dispatch_role"] == "manager"
            && matches!(
                m["activity_type"].as_str(),
                None | Some("" | "manager_execution")
            )
        {
            return Ok((manager.into(), Some(activity), None));
        }
        if m["dispatch_role"] == "member"
            && m["activity_type"] != "member_execution"
            && m["execution_id"].as_i64().is_some_and(|id| id > 0)
        {
            let Some(member) = runs.iter().find(|r| {
                m["execution_id"] == r.execution.id
                    && r.execution.agent_id == activity.agent
                    && r.execution.runtime_task_id == who.task_id
                    && r.execution.executor_owner_user_id == row.executor_owner_user_id
            }) else {
                continue;
            };
            let ctx = member.origin();
            if ctx["dispatch_role"] != "member"
                || ctx["collaboration_dispatch_execution_id"] != row.id
                || ctx["dispatch_id"] != who.dispatch_id
                || !authority::same_device(
                    &TransactionView::new(tx, mysql),
                    row.executor_owner_user_id,
                    &member.execution.runtime_device_id,
                    &who.device_id,
                )
                .await?
            {
                continue;
            }
            if !authority::authorized(
                mysql,
                redis,
                tx,
                member,
                Some(dispatch),
                row.executor_owner_user_id as i32,
            )
            .await?
            {
                return Err(
                    FastApiError::forbidden("Member execution authority is revoked").into(),
                );
            }
            return Ok((activity.agent.clone(), Some(activity), Some(member)));
        }
        if m["dispatch_id"] != who.dispatch_id {
            continue;
        }
        if m["activity_type"] == "member_execution" {
            check_assignment(tx, dispatch, &activity, scope, who).await?;
            return Ok((activity.agent.clone(), Some(activity), None));
        }
        if m["activity_type"] == "manager_execution" && activity.agent == manager {
            let filter = format!(
                "{scope} AND project_chat_messages.id <= {} AND {LIVE} ORDER BY project_chat_messages.id \
                 ASC",
                activity.id
            );
            let rounds: Vec<Message> = tx.fetch_all(messages(&filter), ()).await?;
            manager_session(
                &initial,
                &who.task_id,
                &who.dispatch_id,
                rounds.iter().map(Message::meta),
            )?;
            return Ok((activity.agent.clone(), Some(activity), None));
        }
    }
    if initial == who.task_id {
        return Ok((manager.into(), None, None));
    }
    Err(too_early("Collaboration session activity is not recorded").into())
}

pub(super) async fn resolve<'a>(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    tx: &mut MysqlTransactionService,
    runs: &'a [CommentExecution],
    dispatch: &CommentExecution,
    who: &Identity,
    scope: &str,
) -> Result<Author<'a>, WriteError> {
    #[derive(FromMysqlRow)]
    struct Agent {
        #[mysql(rename = "loop_items_name")]
        name: Option<String>,
        #[mysql(rename = "loop_items_title")]
        title: Option<String>,
        #[mysql(rename = "loop_items_status")]
        status: String,
        #[mysql(rename = "loop_items_cloud_project_id")]
        project: String,
    }
    let (id, activity, execution) = speaker(mysql, redis, tx, runs, dispatch, who, scope).await?;
    let agent: Option<Agent> = tx
        .fetch_optional(
            format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND \
         loop_items.resource_type IN ('chat_agent')",
                lit(&id)
            ),
            (),
        )
        .await?;
    let agent = agent
        .filter(|a| a.status == "active" && a.project == dispatch.execution.cloud_project_id)
        .ok_or_else(|| conflict("Collaboration Agent is unavailable"))?;
    Ok(Author {
        execution,
        id,
        name: agent
            .title
            .filter(|s| !s.is_empty())
            .or(agent.name)
            .unwrap_or_default(),
        activity,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn rounds_allow_only_recorded_ancestors_and_resumed_sessions() {
        let mut round = json!({"activity_type":"manager_assignment","coordination_round_id":"one","dispatch_id":"dispatch"});
        assert!(
            manager_session(
                "initial",
                "initial-manager-after-one",
                "dispatch",
                [&round, &round].into_iter()
            )
            .is_ok()
        );
        assert!(
            manager_session(
                "initial",
                "initial-manager-after-one",
                "other",
                std::iter::once(&round)
            )
            .is_err()
        );
        round["manager_runtime_task_id"] = json!("forged");
        assert!(
            manager_session("initial", "initial", "dispatch", std::iter::once(&round)).is_err()
        );
        assert_eq!(
            next_manager(&"x".repeat(255), "one").len(),
            "collaboration-manager-".len() + 64
        );
    }
    #[test]
    fn latest_round_supersedes_old_assignments() {
        let old = json!({
            "activity_type":"manager_assignment",
            "coordination_round_id":"r",
            "dispatch_id":"d",
            "dispatch_assignments":[{"assignment_id":"x",
            "assignee_type":"agent"}]
        });
        let mut new = old.clone();
        new["dispatch_assignments"][0]["assignee_type"] = json!("human");
        assert!(assignment(std::iter::once(&old), "d", "r", "x").is_some());
        assert!(assignment([&new, &old].into_iter(), "d", "r", "x").is_none());
    }
}
