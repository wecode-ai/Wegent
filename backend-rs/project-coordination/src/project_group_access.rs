// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Current collaboration-group grants, participant authority and assignment persistence.

use crate::{
    project_authority as authority, project_issues as issues,
    project_store::{self as store, COLUMNS, LIVE, Node},
};
use anyhow::{Context, Result, bail};
use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Json, MysqlService, MysqlTransaction};
use serde_json::{Value, json};

#[derive(FromMysqlRow)]
struct Group {
    id: i64,
    user_id: i64,
    name: String,
    namespace: String,
    json: Json<Value>,
}
type Id = (i64,);

pub fn coordination_key(domain: &str, parts: &[&str]) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write;
    // Match Python json.dumps(..., separators=(",", ":"), ensure_ascii=True).
    let mut key = format!("{domain}\0");
    for unit in json!(parts).to_string().encode_utf16() {
        if unit < 127 {
            key.push(char::from(unit as u8));
        } else {
            write!(key, "\\u{unit:04x}").expect("String write");
        }
    }
    format!("{:x}", Sha256::digest(key.as_bytes()))
}

/// Each signed manager reply has at most one progress and one final decision.
pub fn manager_reply_decision_id(
    project: &str,
    issue: &str,
    dispatch: &str,
    execution: i64,
    receipt: &str,
) -> String {
    coordination_key(
        "manager_reply_decision",
        &[project, issue, dispatch, &execution.to_string(), receipt],
    )
}

pub fn current_dispatch(assigned: &Value, context: &Value) -> bool {
    if context["dispatch_protocol_version"] == 2 {
        if !current_dispatch_id(assigned).is_some_and(|id| context["dispatch_id"] == id) {
            return false;
        }
        if context["dispatch_role"] == "member" && context["collaboration_group"].is_null() {
            return true;
        }
    }
    let snapshot = &context["collaboration_group"];
    let assignment_key = assigned["collaboration_group_assignment_key"]
        .as_str()
        .filter(|key| !key.is_empty());
    let group_id = authority::integer(&snapshot["id"]).filter(|id| *id > 0);
    let dispatch_key = context["assignment_key"].as_str().or_else(|| {
        context["run_id"].as_str().map(|run_id| {
            run_id
                .strip_prefix("collaboration-group:")
                .unwrap_or(run_id)
        })
    });
    context["dispatch_kind"] == "collaboration_group"
        && group_id.is_some()
        && group_id == authority::integer(&assigned["collaboration_group"]["id"])
        && group_id == authority::integer(&context["collaboration_group_id"])
        && assignment_key.is_some()
        && assignment_key == dispatch_key
}

pub fn current_dispatch_id(metadata: &Value) -> Option<String> {
    let group = member_id(&metadata["collaboration_group"]);
    let key = metadata["collaboration_group_assignment_key"].as_str()?;
    if group.is_empty() || key.is_empty() {
        return None;
    }
    Some(format!("collaboration-group:{group}:{key}"))
}

/// A replacement can only take over a finished batch. An outstanding
/// question keeps its original recipient, thread and execution binding.
pub(crate) fn resumable_batch<'a>(
    root: &'a Value,
    status: &str,
    item_status: &str,
) -> Option<&'a str> {
    (status == "active"
        && item_status == "in_progress"
        && root["protocol"] == 2
        && root["group"]["leader"]["kind"] == "agent"
        && root["pending_reply"].is_null()
        && root["manager_answer"].is_null()
        && root["manager_reply_execution_id"].is_null()
        && root["comment_wait"]["armed"] != true)
        .then(|| root["last_batch"].as_str().filter(|s| !s.is_empty()))
        .flatten()
}

/// Called under the Issue lock after ordinary assignment authorization.
/// Only carry public assignment progress, never private member transcripts.
pub async fn resume_checkpoint(
    tx: &mut brz_mysql::MysqlTransactionService,
    mysql: &MysqlService,
    issue: &Node,
    dispatch: &str,
) -> brz_mysql::MysqlResult<Option<(Value, Value)>> {
    if current_dispatch_id(&issue.metadata.0).as_deref() != Some(dispatch) {
        return Ok(None);
    }
    let key = coordination_key(
        "issue_coordination",
        &[&issue.cloud_project_id, &issue.id, dispatch],
    );
    let row: Option<(String, Json<Value>)> = tx
        .fetch_optional(
            "SELECT status, metadata FROM project_chat_messages WHERE message_id=?
         AND message_type='coordination' AND metadata->>'$.project_id'=?
         AND metadata->>'$.issue_id'=? FOR UPDATE",
            (key, issue.cloud_project_id.as_str(), issue.id.as_str()),
        )
        .await?;
    let Some((status, Json(mut root))) = row else {
        return Ok(None);
    };
    let Some(batch) = resumable_batch(&root, &status, &issue.status) else {
        return Ok(None);
    };
    if root["assignment_key"] != issue.metadata.0["collaboration_group_assignment_key"] {
        return Ok(None);
    }
    let (waiting, assignments, _) = crate::loop_item_executions::assignment_progress(
        &crate::loop_item_executions::TransactionView::new(tx, mysql),
        &issue.cloud_project_id,
        &issue.id,
        batch,
    )
    .await?;
    Ok((!waiting && !assignments.is_empty()).then(|| {
        (
            root["group"].take(),
            json!({
                "previousAssignments": assignments, "issueTags": issue.metadata.0["tags"]
            }),
        )
    }))
}

pub async fn authorized_definition_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    id: &str,
    actor: i64,
) -> Result<Value> {
    let workspace = authority::require_on(query, project_id, actor).await?;
    let group = granted_group_on(query, project_id, workspace, id.parse::<i64>()?).await?;
    let spec = &group.json.0["spec"];
    let snapshot = json!({"id":group.id,"workspace_id":workspace,"owner_type":if group.namespace.starts_with("projects/"){"project"}else{"workspace"},"owner_id":if group.namespace.starts_with("projects/"){project_id.parse::<i64>()?}else{workspace},"name":group.name,"description":spec["description"].as_str().unwrap_or(""),"instructions":spec["instructions"].as_str().unwrap_or(""),"leader":spec.get("leader").filter(|value|value.is_object()).cloned().unwrap_or(json!({})),"members":spec["members"].as_array().cloned().unwrap_or_default(),"coordination_mode":spec["coordinationMode"].as_str().unwrap_or("manager"),"stages":spec["stages"].as_array().cloned().unwrap_or_default(),"execution_requirements":spec.get("executionRequirements").filter(|value|value.is_object()).cloned().unwrap_or(json!({"required_tags":[]})),"version":group.json.0["status"]["version"].as_i64().unwrap_or(1),"created_by_user_id":group.user_id});
    Ok(snapshot)
}

/// Inference is tied to an already admitted execution and the same active
/// group. Starting or advancing work still checks the full participant set.
pub async fn require_group_grant_on(
    query: &mut impl MysqlExecutor,
    access: &authority::ProjectAccess,
    id: i64,
) -> Result<()> {
    // The gateway needs only the namespace and revocation flags. Keep
    // personal-team binding data in MySQL, never in the inference request.
    let (namespace, binding_required, personal): (String, bool, bool) = query
        .fetch_optional(
            "SELECT namespace, (json->>'$.status.state' <=> 'binding_required'),
         json->'$.metadata.personalTeamSource.agents' IS NOT NULL
         FROM kinds WHERE id=? AND kind='CollaborationGroup' AND is_active=true",
            (id,),
        )
        .await?
        .context("Collaboration group is unavailable")?;
    require_grants_on(
        query,
        &access.project.id,
        access.workspace_id,
        id,
        &namespace,
        binding_required,
        personal,
    )
    .await
}

async fn granted_group_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    workspace: i64,
    id: i64,
) -> Result<Group> {
    let group:Option<Group>=query.fetch_optional("SELECT id,user_id,name,namespace,json FROM kinds WHERE id=? AND kind='CollaborationGroup' AND is_active=true",(id,)).await?;
    let group = group.context("Collaboration group is unavailable")?;
    require_grants_on(
        query,
        project_id,
        workspace,
        group.id,
        &group.namespace,
        group.json.0["status"]["state"] == "binding_required",
        group
            .json
            .0
            .pointer("/metadata/personalTeamSource/agents")
            .is_some(),
    )
    .await?;
    Ok(group)
}

async fn require_grants_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    workspace: i64,
    id: i64,
    namespace: &str,
    binding_required: bool,
    personal: bool,
) -> Result<()> {
    let grant:Option<Id>=query.fetch_optional("SELECT id FROM resource_members WHERE resource_type='CollaborationGroup' AND resource_id=? AND entity_type='project' AND entity_id=? AND status='approved' AND role IN ('Owner','Maintainer','Developer') LIMIT 1",(id,project_id)).await?;
    if grant.is_none() {
        bail!("Collaboration group is not enabled in this project")
    }
    if namespace != format!("projects/{project_id}") {
        let grant:Option<Id>=query.fetch_optional("SELECT id FROM resource_members WHERE resource_type='CollaborationGroup' AND resource_id=? AND entity_type='workspace' AND entity_id=? AND status='approved' AND role IN ('Owner','Maintainer','Developer') LIMIT 1",(id,workspace.to_string())).await?;
        if grant.is_none() || namespace != format!("workspaces/{workspace}") {
            bail!("Collaboration group resource authorization is revoked")
        }
    }
    if binding_required {
        bail!("Personal team project bindings require review");
    }
    if personal {
        let stale: Option<i64> = query.fetch_optional("SELECT 1 FROM kinds g JOIN JSON_TABLE(g.json->'$.metadata.personalTeamSource.agents', '$.*' COLUMNS(agent_id VARCHAR(64) PATH '$.id',team_id BIGINT PATH '$.teamId')) b LEFT JOIN loop_items a ON a.id=BINARY b.agent_id AND a.resource_type='chat_agent' AND a.cloud_project_id=? AND a.status='active' AND (a.deleted_at IS NULL OR a.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) WHERE g.id=? AND (a.id IS NULL OR b.team_id IS NULL OR NOT (CAST(b.team_id AS BINARY) <=> CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.runtime'))='wegent' THEN JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.wegent_team_id')) ELSE JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.teamRef')) END)) LIMIT 1",(project_id,id)).await?;
        if stale.is_some() {
            bail!("Personal team project Agent binding changed");
        }
    }
    Ok(())
}

pub async fn authorize(
    mut mysql: &MysqlService,
    project_id: &str,
    id: &str,
    actor: i64,
) -> Result<Value> {
    authorize_on(&mut mysql, project_id, id, actor).await
}

pub async fn authorize_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    id: &str,
    actor: i64,
) -> Result<Value> {
    let snapshot = authorized_definition_on(query, project_id, id, actor).await?;
    validate_members_on(query, project_id, &snapshot, &snapshot, actor).await?;
    Ok(snapshot)
}

pub(crate) fn participants(group: &Value) -> Result<Vec<&Value>> {
    let mut values = vec![&group["leader"]];
    if let Some(members) = group["members"].as_array() {
        values.extend(members)
    }
    if let Some(stages) = group["stages"].as_array() {
        values.extend(
            stages
                .iter()
                .filter_map(|stage| stage.get("assignee").filter(|value| !value.is_null())),
        )
    }
    if values.iter().any(|value| {
        !matches!(value["kind"].as_str(), Some("human" | "agent")) || member_id(value).is_empty()
    }) {
        bail!("Collaboration group participants are invalid")
    }
    Ok(values)
}
pub fn member_id(value: &Value) -> String {
    value["id"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| value["id"].as_i64().map(|id| id.to_string()))
        .unwrap_or_default()
}

pub async fn authorize_snapshot_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    snapshot: &Value,
    actor: i64,
) -> Result<()> {
    let current = authorized_definition_on(query, project_id, &member_id(snapshot), actor).await?;
    validate_members_on(query, project_id, &current, snapshot, actor).await
}

async fn validate_members_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    current: &Value,
    snapshot: &Value,
    actor: i64,
) -> Result<()> {
    let workspace = current["workspace_id"]
        .as_i64()
        .context("Missing group workspace")?;
    let identities: std::collections::BTreeSet<_> = participants(current)?
        .iter()
        .map(|member| {
            (
                member["kind"].as_str().unwrap_or("").to_owned(),
                member_id(member),
            )
        })
        .collect();
    let mut humans = std::collections::HashSet::new();
    let mut agents = std::collections::BTreeSet::new();
    for member in participants(snapshot)? {
        let id = member_id(member);
        let kind = member["kind"].as_str().unwrap_or_default();
        if !identities.contains(&(kind.to_owned(), id.clone())) {
            bail!("Collaboration group membership was revoked")
        }
        if kind == "human" {
            humans.insert(id.parse::<i32>()?);
        } else {
            agents.insert(id);
        }
    }
    if !humans.is_empty() {
        // JSON extraction retains MySQL's binary flag, which cannot decode as a Rust String.
        let (mode,): (String,) = query
            .fetch_optional(
                "SELECT CAST(COALESCE(metadata->>'$.membership_mode', 'inherit') AS CHAR CHARACTER SET utf8mb4) \
                 FROM loop_items WHERE id=? AND resource_type='project' AND status='active'",
                (project_id,),
            )
            .await?
            .context("Project unavailable")?;
        let active = crate::cloud_projects::members::active_participants_on(
            query,
            project_id.parse()?,
            Some(workspace),
            &mode,
            "Developer",
            Some(&humans),
        )
        .await?;
        if active != humans {
            bail!("Collaboration group participant cannot execute")
        }
    }
    crate::project_profile::authorized_members_on(query, project_id, workspace, agents, actor)
        .await?;
    Ok(())
}

// Match the functional index for project Agent bindings. Both checks choose the
// same binding if an older group still references the Team rather than its Agent.
const TEAM_KEY: &str = "CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS CHAR(24))";

/// Match agent IDs first. For unresolved Team aliases, probe only the
/// first active binding before fetching its potentially large metadata.
pub(crate) fn group_agent_statement(
    project: &str,
    ids: &std::collections::BTreeSet<String>,
    by_team: bool,
    columns: &str,
) -> (String, Vec<String>) {
    let scope =
        format!("cloud_project_id=? AND resource_type='chat_agent' AND status='active' AND {LIVE}");
    if by_team {
        let requests = vec!["SELECT ? AS requested_team"; ids.len()].join(" UNION ALL ");
        let params = ids
            .iter()
            .cloned()
            .chain(std::iter::once(project.to_owned()))
            .collect();
        let sql = format!(
            "SELECT {TEAM_KEY} AS member_key, {columns} FROM ({requests}) requested
             JOIN loop_items ON loop_items.id=(
                 SELECT id FROM loop_items binding WHERE {scope}
                 AND {TEAM_KEY}=requested.requested_team ORDER BY id LIMIT 1
             )"
        );
        (sql, params)
    } else {
        let placeholders = vec!["?"; ids.len()].join(",");
        let params = std::iter::once(project.to_owned())
            .chain(ids.iter().cloned())
            .collect();
        (
            format!(
                "SELECT id AS member_key, {columns} FROM loop_items WHERE {scope} AND id IN ({placeholders})"
            ),
            params,
        )
    }
}

/// An Issue reply is reauthorized against the whole dispatch, including the
/// leader and stage assignees. Never open a wait for a recipient who cannot
/// see one of those Agents. The dispatch itself has already been authorized.
pub async fn can_answer_on(
    query: &mut impl MysqlExecutor,
    project: &str,
    group: &Value,
    agent: &str,
    recipients: &std::collections::BTreeSet<i32>,
) -> brz_mysql::MysqlResult<bool> {
    let Ok(members) = participants(group) else {
        return Ok(false);
    };
    let mut ids = members
        .into_iter()
        .filter(|m| m["kind"] == "agent")
        .map(member_id)
        .collect::<std::collections::BTreeSet<_>>();
    ids.insert(agent.to_owned());
    let sole_recipient = recipients
        .first()
        .filter(|_| recipients.len() == 1)
        .copied()
        .map(i64::from);
    // Older groups may refer to a Team rather than a project Agent. Resolve
    // exact matches first, just like resolve_agent_on, then batch any Team IDs.
    for by_team in [false, true] {
        if ids.is_empty() {
            break;
        }
        let (sql, params) = group_agent_statement(
            project,
            &ids,
            by_team,
            "CASE WHEN BINARY metadata->>'$.visibility'='private' THEN COALESCE(created_by_user_id,0) END",
        );
        let rows: Vec<(String, Option<i64>)> = query.fetch_all(sql, params).await?;
        for (id, owner) in rows {
            if ids.remove(&id) && owner.is_some() && owner != sole_recipient {
                return Ok(false);
            }
        }
    }
    Ok(ids.is_empty())
}

pub async fn resolve_agent(mut mysql: &MysqlService, project_id: &str, id: &str) -> Result<Node> {
    resolve_agent_on(&mut mysql, project_id, id).await
}

pub async fn resolve_agent_on(
    query: &mut impl MysqlExecutor,
    project_id: &str,
    id: &str,
) -> Result<Node> {
    let exact: Option<Node> = query.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND resource_type='chat_agent' AND cloud_project_id=? AND status='active' AND {LIVE}"),(id,project_id)).await?;
    if let Some(agent) = exact {
        return Ok(agent);
    }
    // Older group definitions may store a Team ID instead of a Project Agent ID.
    query.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='chat_agent' AND cloud_project_id=? AND status='active' AND {LIVE} AND {TEAM_KEY}=? ORDER BY id LIMIT 1"),(project_id,id)).await?.context("Collaboration group member Agent is unavailable")
}

/// The caller holds the Issue row lock through assignment and admission.
pub async fn apply_locked_assignment_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    current: &Node,
    issue: &Node,
    actor: i64,
    automation: &Value,
) -> brz_mysql::MysqlResult<()> {
    if current.id != issue.id || current.version != issue.version {
        return Err(brz_mysql::MysqlError::InvalidQuery {
            reason: "Issue changed before group assignment".into(),
        });
    }
    let mut metadata = issue.meta();
    let revision = metadata["content_revision"].as_i64().unwrap_or(1) + 1;
    metadata["content_revision"] = json!(revision);
    if !metadata["read_revisions"].is_object() {
        metadata["read_revisions"] = json!({});
    }
    metadata["read_revisions"][actor.to_string()] = json!(revision);
    if issue.status != "in_progress" {
        issues::assignment_status_history(
            &mut metadata,
            project,
            &issue.status,
            "in_progress",
            actor,
        );
        issues::attribute_history(&mut metadata, "status_history", automation);
        if let Some(last) = metadata["status_history"]
            .as_array_mut()
            .and_then(|rows| rows.last_mut())
        {
            last["trigger"] = json!("collaboration_group_assignment");
        }
    }
    tx.execute("UPDATE loop_items SET assignee_user_id=0,assignee_agent_id='',assignee_team_id=NULL,status='in_progress',completed_at=?,sort_order=0,metadata=?,version=version+1,updated_by_user_id=?,updated_at=CURRENT_TIMESTAMP(6) WHERE id=?",(store::UNSET,Json(metadata),actor,issue.id.as_str())).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resuming_a_finished_batch_must_not_consume_pending_replies() {
        let root = json!({"protocol":2,"group":{"leader":{"kind":"agent"}},"last_batch":"last"});
        assert_eq!(
            resumable_batch(&root, "active", "in_progress"),
            Some("last")
        );
        for key in [
            "pending_reply",
            "manager_answer",
            "manager_reply_execution_id",
        ] {
            let mut blocked = root.clone();
            blocked[key] = json!(1);
            assert!(resumable_batch(&blocked, "active", "in_progress").is_none());
        }
        assert!(resumable_batch(&root, "completed", "in_progress").is_none());
        assert!(resumable_batch(&root, "active", "completed").is_none());
    }

    #[test]
    fn dispatch_identity_matches_python_unicode_json() {
        assert_eq!(
            coordination_key("issue_coordination", &["23", "任务😀", "dispatch:99"]),
            "4cf2946a1754927edfd5e141658e3268daa608901b6614b147cd7c7173508aac"
        );
    }

    #[test]
    fn group_reply_requires_the_current_group_and_assignment() {
        let mut issue = json!({
            "collaboration_group": {"id": "42"},
            "collaboration_group_assignment_key": "current",
        });
        let dispatch = json!({
            "dispatch_kind": "collaboration_group",
            "collaboration_group": {"id": 42},
            "collaboration_group_id": "42",
            "assignment_key": "current",
        });
        assert!(current_dispatch(&issue, &dispatch));
        issue["collaboration_group_assignment_key"] = json!("reassigned");
        assert!(!current_dispatch(&issue, &dispatch));
        issue["collaboration_group_assignment_key"] = json!("current");
        issue["collaboration_group"]["id"] = json!("43");
        assert!(!current_dispatch(&issue, &dispatch));
    }
}
