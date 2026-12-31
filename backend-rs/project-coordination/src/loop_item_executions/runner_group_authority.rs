// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Current collaboration-group authority for queued runner diagnostics.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
};

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use serde_json::Value;

use super::{
    executions::QueueExecution,
    runner_annotation::{IssueMeta, integer, truthy},
    runner_eligibility::{
        AgentReads, ChatAgentRow, ExecutionGrant, authorize_project_agent, chat_agent_by_id,
        kind_by_id, require_agent_use, require_project_team,
    },
};
use crate::{
    board_snapshot::repository::datetime_is_unset,
    cloud_projects::{LOOP_ITEMS_COLUMNS, members::active_participants_on},
    loop_tasks::loop_repository::COORDINATION_COLUMNS,
    project_group_access::{coordination_key, member_id, participants},
};

#[allow(clippy::too_many_arguments)]
pub(super) async fn require_current_group(
    mut mysql: &impl Mysql,
    redis: Option<&brz_redis::RedisService>,
    execution: &QueueExecution,
    issue: &IssueMeta,
    access: &ExecutionGrant,
    project_id: i64,
    agents: AgentReads<'_>,
    mut sweep_agents: Option<&mut super::revocation::SweepAgents>,
    for_comment: bool,
) -> MysqlResult<bool> {
    let delegated = execution.origin["dispatch_protocol_version"] == 2;
    let snapshot = if delegated && execution.origin["dispatch_role"] == "member" {
        let Some(snapshot) = active_dispatch_group(mysql, execution, issue, for_comment).await?
        else {
            return Ok(false);
        };
        Cow::Owned(snapshot)
    } else {
        Cow::Borrowed(&execution.origin["collaboration_group"])
    };
    if !snapshot.is_object() {
        return Ok(true);
    }

    let Some(group_id) = integer(&snapshot["id"]).filter(|id| *id > 0) else {
        return Ok(false);
    };
    let Some(group) = kind_by_id(mysql, group_id).await? else {
        return Ok(false);
    };
    if group.kind != "CollaborationGroup"
        || group.is_active == 0
        || !group_granted(mysql, group.id, "project", project_id).await?
    {
        return Ok(false);
    }
    if group.namespace != format!("projects/{project_id}") {
        let Some(workspace_id) = access.workspace.id() else {
            return Ok(false);
        };
        if !group_granted(mysql, group.id, "workspace", workspace_id).await?
            || group.namespace != format!("workspaces/{workspace_id}")
        {
            return Ok(false);
        }
    }

    let document = &group.json.0;
    if document["status"]["state"] == "binding_required"
        || !personal_team_bindings_match(
            mysql,
            project_id,
            &document["metadata"]["personalTeamSource"],
        )
        .await?
    {
        return Ok(false);
    }

    let Ok(current) = participants(&document["spec"]) else {
        return Ok(false);
    };
    let current: HashSet<_> = current
        .iter()
        .map(|member| member_identity(member))
        .collect();
    let Ok(members) = participants(&snapshot) else {
        return Ok(false);
    };
    let selected = members
        .iter()
        .filter(|m| m["kind"] == "human")
        .filter_map(|m| member_id(m).parse::<i32>().ok())
        .collect();
    let humans = active_participants_on(
        &mut mysql,
        project_id,
        access.workspace,
        &access.membership_mode,
        "Developer",
        Some(&selected),
    )
    .await?;
    // Snapshot roles are ordered and can refer to the same participant.
    for member in members {
        let (kind, id) = member_identity(member);
        if !current.contains(&(kind, id.clone())) {
            return Ok(false);
        }
        let allowed = if kind == "human" {
            id.parse().is_ok_and(|id| humans.contains(&id))
        } else if delegated {
            require_delegated_agent(
                mysql,
                &execution.cloud_project_id,
                execution.assigner_user_id,
                access.workspace,
                &id,
                agents.retained,
                sweep_agents.as_deref_mut(),
            )
            .await?
        } else {
            // A numeric Team reference must not inherit a binding's runtime profile.
            let loaded;
            let mut grants = None;
            let retained = if let Some(batch) = sweep_agents.as_deref_mut() {
                grants = Some(&mut batch.grants);
                batch
                    .rows
                    .resolve(&id, chat_agent_by_id(mysql, &id))
                    .await?
            } else if let Some(agent) = agents.retained.filter(|agent| agent.id == id) {
                Some(agent)
            } else {
                loaded = chat_agent_by_id(mysql, &id).await?;
                loaded.as_ref()
            };
            if retained.is_none() && !id.bytes().all(|b| b.is_ascii_digit()) {
                return Ok(false);
            }
            require_agent_use(
                mysql,
                redis,
                execution,
                access.workspace,
                &id,
                None,
                AgentReads {
                    retained,
                    grants,
                    sweep: agents.sweep,
                },
            )
            .await?
        };
        if !allowed {
            return Ok(false);
        }
    }
    Ok(true)
}

fn member_identity(member: &Value) -> (&str, String) {
    (
        member["kind"].as_str().unwrap_or_default(),
        member_id(member),
    )
}

async fn group_granted(
    mysql: &impl Mysql,
    group_id: i64,
    entity_type: &str,
    entity_id: i64,
) -> MysqlResult<bool> {
    let grant: Option<(i64,)> = mysql
        .fetch_optional(
            format!(
                "SELECT resource_members.id AS resource_members_id \
                 FROM resource_members \
                 WHERE resource_members.resource_type = 'CollaborationGroup' AND resource_members.resource_id = {group_id} \
                 AND resource_members.entity_type = '{entity_type}' AND resource_members.entity_id = '{entity_id}' \
                 AND resource_members.status = 'approved' AND resource_members.`role` IN ('Owner', 'Maintainer', 'Developer') LIMIT 1"
            ),
            (),
        )
        .await?;
    Ok(grant.is_some())
}

#[derive(FromMysqlRow)]
struct Dispatch {
    #[mysql(rename = "project_chat_messages_status")]
    status: String,
    #[mysql(rename = "project_chat_messages_metadata")]
    metadata: Json<Value>,
}

async fn active_dispatch_group(
    mysql: &impl Mysql,
    execution: &QueueExecution,
    issue: &IssueMeta,
    for_comment: bool,
) -> MysqlResult<Option<Value>> {
    let context = &execution.origin;
    let Some(assignment) = context["assignment_key"]
        .as_str()
        .filter(|key| !key.is_empty())
    else {
        return Ok(None);
    };
    if issue.metadata["collaboration_group_assignment_key"] != assignment
        || member_id(&issue.metadata["collaboration_group"])
            != member_id(&serde_json::json!({ "id": context["collaboration_group_id"] }))
    {
        return Ok(None);
    }
    let Some(dispatch_id) = context["dispatch_id"].as_str() else {
        return Ok(None);
    };
    let key = coordination_key(
        "issue_coordination",
        &[
            &execution.cloud_project_id,
            &execution.loop_item_id,
            dispatch_id,
        ],
    );
    let dispatch: Option<Dispatch> = mysql.fetch_optional(
        format!(
            "SELECT {COORDINATION_COLUMNS} FROM project_chat_messages \
             WHERE project_chat_messages.message_id = '{key}' AND project_chat_messages.message_type = 'coordination'"
        ),
        (),
    ).await?;
    Ok(dispatch
        .filter(|row| {
            row.status == "active"
                || (row.status == "completed" && (for_comment || bound_comment(execution)))
        })
        .map(|row| row.metadata.0["group"].clone()))
}

fn bound_comment(execution: &QueueExecution) -> bool {
    let context = &execution.origin;
    let task_id = &context["comment_continue_task_id"];
    truthy(task_id)
        && truthy(&context["comment_trigger_message_id"])
        && (task_id
            == &execution.selection["assignment_request"]["continuation"]["runtime_task_id"]
            || (execution.runtime_request["newSession"] == false
                && execution.runtime_request["origin"]["type"] == "board_comment"
                && task_id == &execution.runtime_request["taskId"]))
}

async fn require_delegated_agent(
    mysql: &impl Mysql,
    project_id: &str,
    assigner: i32,
    workspace_id: impl Into<crate::cloud_projects::members::WorkspaceRef>,
    id: &str,
    retained_agent: Option<&ChatAgentRow>,
    sweep_agents: Option<&mut super::revocation::SweepAgents>,
) -> MysqlResult<bool> {
    // The initial existence check distinguishes a direct Agent from a
    // numeric Team reference. Once classified, a revoked Agent cannot fall
    // through to a Team of the same ID during the authorization read.
    let loaded;
    let mut grants = None;
    let agent = if let Some(batch) = sweep_agents {
        grants = Some(&mut batch.grants);
        batch.rows.resolve(id, chat_agent_by_id(mysql, id)).await?
    } else if let Some(retained) = retained_agent.filter(|agent| agent.id == id) {
        Some(retained)
    } else if chat_agent_by_id(mysql, id).await?.is_some() {
        loaded = chat_agent_by_id(mysql, id).await?;
        let Some(agent) = loaded.as_ref() else {
            return Ok(false);
        };
        Some(agent)
    } else {
        None
    };
    if let Some(agent) = agent {
        return Ok(authorize_project_agent(
            mysql,
            project_id,
            workspace_id,
            agent,
            assigner,
            grants,
        )
        .await?
        .is_some());
    }
    let Ok(team_id) = id.parse::<i64>() else {
        return Ok(false);
    };
    Ok(
        require_project_team(mysql, project_id, workspace_id, team_id, None)
            .await?
            .is_some(),
    )
}

#[derive(FromMysqlRow)]
struct PublishedAgent {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_deleted_at")]
    deleted_at: Option<chrono::NaiveDateTime>,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Json<Value>,
}

async fn personal_team_bindings_match(
    mysql: &impl Mysql,
    project_id: i64,
    publication: &Value,
) -> MysqlResult<bool> {
    if !truthy(publication) {
        return Ok(true);
    }
    let Some(agents) = publication["agents"].as_object() else {
        return Ok(false);
    };
    let mut expected = HashMap::new();
    let mut quoted_ids = Vec::new();
    for entry in agents.values() {
        let id = member_id(entry);
        let Some(team_id) = integer(&entry["teamId"]) else {
            return Ok(false);
        };
        if id.is_empty() {
            return Ok(false);
        }
        let quoted = id.replace('\\', "\\\\").replace('\'', "''");
        quoted_ids.push(format!("'{quoted}'"));
        expected.insert(id, team_id);
    }
    if quoted_ids.is_empty() {
        return Ok(true);
    }
    let ids = quoted_ids.join(", ");
    let rows: Vec<PublishedAgent> = mysql
        .fetch_all(
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items \
             WHERE loop_items.cloud_project_id = '{project_id}' AND loop_items.id IN ({ids}) \
             AND loop_items.status = 'active' AND loop_items.resource_type IN ('chat_agent')"
            ),
            (),
        )
        .await?;
    let current: HashMap<_, _> = rows
        .into_iter()
        .filter_map(|agent| {
            let document = &agent.metadata.0;
            let key = if document["runtime"] == "wegent" {
                "wegent_team_id"
            } else {
                "teamRef"
            };
            let team_id = integer(&document[key])?;
            datetime_is_unset(agent.deleted_at).then_some((agent.id, team_id))
        })
        .collect();
    Ok(current == expected)
}

#[cfg(test)]
fn agent_binding_row(status: &str) -> crate::sql_test_support::mysql_rows::Row {
    use crate::sql_test_support::mysql_rows::Value;
    vec![
        ("loop_items_id", Value::Text("42".into())),
        ("loop_items_cloud_project_id", Value::Text("7".into())),
        ("loop_items_status", Value::Text(status.into())),
        ("loop_items_created_by_user_id", Value::Null),
        ("loop_items_deleted_at", Value::Null),
        ("loop_items_metadata", Value::Null),
        ("loop_items_name", Value::Null),
        ("loop_items_title", Value::Null),
    ]
}

#[tokio::test]
async fn revoked_delegated_agent_cannot_be_reinterpreted_as_a_team() {
    use crate::sql_test_support::mysql_rows::MysqlRows;
    use std::sync::atomic::{AtomicBool, Ordering};
    let first = AtomicBool::new(true);
    let db = MysqlRows::start(move |_| {
        let status = if first.swap(false, Ordering::Relaxed) {
            "active"
        } else {
            "disabled"
        };
        agent_binding_row(status)
    })
    .await;
    assert!(
        !require_delegated_agent(&db.mysql, "7", 1, Some(3), "42", None, None)
            .await
            .unwrap()
    );
    let queries = db.queries();
    assert_eq!(queries.len(), 2);
    assert!(
        queries
            .iter()
            .all(|sql| sql.contains("loop_items.id = '42'"))
    );
}

#[tokio::test]
async fn sweep_reuses_disabled_bindings_only_within_a_project() {
    use super::revocation::SweepAgents;
    use crate::sql_test_support::mysql_rows::MysqlRows;
    let db = MysqlRows::start(|_| agent_binding_row("disabled")).await;
    for expected in 1..=2 {
        let mut batch = SweepAgents::default();
        for _ in 0..3 {
            assert!(
                !require_delegated_agent(&db.mysql, "7", 1, Some(3), "42", None, Some(&mut batch))
                    .await
                    .unwrap()
            );
        }
        assert_eq!(db.queries().len(), expected);
    }
}

#[tokio::test]
async fn sweep_reads_each_agent_grant_once_and_isolates_workspace_changes() {
    use crate::cloud_projects::members::WorkspaceRef;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
    let db = MysqlRows::start(|sql| {
        if sql.contains("FROM loop_items") {
            return agent_binding_row("active");
        }
        let status = if sql.contains("resource_id = 3 ") {
            "approved"
        } else {
            "revoked"
        };
        vec![
            ("resource_members_status", Value::Text(status.into())),
            ("resource_members_role", Value::Text("Developer".into())),
        ]
    })
    .await;
    let mut batch = super::revocation::SweepAgents::default();
    for (id, expected, queries) in [(3, true, 2), (4, false, 3)] {
        let workspace = WorkspaceRef::Joined {
            id,
            owner: 1,
            valid_kind: true,
        };
        for user in 1..=22 {
            assert_eq!(
                require_delegated_agent(
                    &db.mysql,
                    "7",
                    user,
                    workspace,
                    "42",
                    None,
                    Some(&mut batch)
                )
                .await
                .unwrap(),
                expected
            );
        }
        assert_eq!(db.queries().len(), queries);
    }
}
