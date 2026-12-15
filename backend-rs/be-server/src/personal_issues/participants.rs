use super::*;
use crate::collaboration_agent_access::authorization::{agent_access, workspace_group_access};
use crate::sql_support::id_in_clause;
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct ResourceInvitation {
    pub kind: String,
    pub id: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub(super) struct ResourceParticipant {
    pub kind: String,
    pub id: i64,
    pub name: String,
    pub instructions: String,
    pub team_id: Option<i64>,
    pub human_ids: Vec<i32>,
    pub group_snapshot: Option<Value>,
}

struct Resource {
    name: String,
    definition: Json<Value>,
}

// Project creation and association retain their existing owner-only Team check.
// Independent Issue grants never confer project resource access.
enum AgentScope {
    Independent,
    Project,
}

async fn agent_names(
    tx: &mut impl MysqlTransaction,
    user: i32,
    ids: impl Iterator<Item = i64>,
    scope: AgentScope,
) -> brz_mysql::MysqlResult<Option<HashMap<i64, String>>> {
    let mut ids: Vec<_> = ids.collect();
    if ids.is_empty() {
        return Ok(Some(HashMap::new()));
    }
    ids.sort_unstable();
    ids.dedup();
    let (filter, args) = id_in_clause("k.id", &ids);
    let access = match scope {
        AgentScope::Independent => agent_access(user, false),
        AgentScope::Project => format!("k.kind='Team' AND k.is_active=true AND k.user_id={user}"),
    };
    let rows: Vec<(i64, String)> = tx
        .fetch_all(
            format!(
                "SELECT k.id,k.name FROM kinds k
                 JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
                 WHERE {filter} AND {access}
                 ORDER BY k.id FOR SHARE"
            ),
            args,
        )
        .await?;
    Ok((rows.len() == ids.len()).then(|| rows.into_iter().collect()))
}

pub(super) async fn project_agents_owned(
    tx: &mut impl MysqlTransaction,
    user: i32,
    metadata: &Metadata,
) -> brz_mysql::MysqlResult<bool> {
    let ids = metadata
        .resource_participants
        .iter()
        .filter(|r| r.kind == "agent")
        .map(|r| r.id)
        .chain(
            metadata
                .assignee_resource
                .iter()
                .filter(|r| r.kind == "agent")
                .map(|r| r.id),
        );
    Ok(agent_names(tx, user, ids, AgentScope::Project)
        .await?
        .is_some())
}

pub(super) async fn for_update(
    tx: &mut impl MysqlTransaction,
    user: i32,
    previous: &Metadata,
    body: &Input,
) -> brz_mysql::MysqlResult<Option<Vec<ResourceParticipant>>> {
    if references(&previous.resource_participants) != body.resource_participants {
        return resolve(tx, user, &body.resource_participants, None).await;
    }
    // Retain the invitation history for unrelated edits. A new assignment to an
    // already invited agent still requires the actor's current grant.
    if previous.assignee_resource != body.assignee_resource
        && let Some(agent) = body
            .assignee_resource
            .as_ref()
            .filter(|r| r.kind == "agent")
        && agent_names(tx, user, std::iter::once(agent.id), AgentScope::Independent)
            .await?
            .is_none()
    {
        return Ok(None);
    }
    Ok(Some(previous.resource_participants.clone()))
}

// Project membership alone never grants access to the parent workspace roster.
async fn groups(
    tx: &mut impl MysqlTransaction,
    user: i32,
    target: Option<&EditableTarget>,
    invitations: &[ResourceInvitation],
) -> brz_mysql::MysqlResult<Option<HashMap<i64, Resource>>> {
    let ids = invitations
        .iter()
        .filter(|r| r.kind == "group")
        .map(|r| r.id.to_string())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return Ok(Some(HashMap::new()));
    }
    let count = ids.len();
    let ids = ids.join(",");
    let rows: Vec<(i64, String, Json<Value>)> = if let Some(target) = target {
        let project = target.id;
        let workspace = target.member_workspace.map(|id| id.to_string());
        let namespace = target.member_workspace.map(|id| format!("workspaces/{id}"));
        tx.fetch_all(
            format!(
                "SELECT k.id,k.name,k.`json` FROM kinds k
                 JOIN resource_members g ON g.resource_type='CollaborationGroup' AND g.resource_id=k.id
                 WHERE k.id IN ({ids}) AND k.is_active=true AND k.kind='CollaborationGroup'
                 AND g.status='approved' AND g.`role` IN ('Owner','Maintainer','Developer')
                 AND ((g.entity_type='project' AND g.entity_id='{project}' AND k.namespace='projects/{project}')
                   OR (g.entity_type='workspace' AND g.entity_id=? AND k.namespace=?))
                 FOR UPDATE"
            ),
            (workspace, namespace),
        )
        .await?
    } else {
        let grant = workspace_group_access(user);
        tx.fetch_all(
            format!(
                "SELECT k.id,k.name,k.`json` FROM kinds k
                 WHERE k.id IN ({ids}) AND k.kind='CollaborationGroup' AND k.is_active=true
                 AND {grant} FOR UPDATE"
            ),
            (),
        )
        .await?
    };
    let groups: HashMap<_, _> = rows
        .into_iter()
        .map(|(id, name, definition)| (id, Resource { name, definition }))
        .collect();
    Ok((target.is_none() || groups.len() == count).then_some(groups))
}

// Invitations retain explicit identities, never live membership or credential grants.
pub(super) async fn resolve<T: MysqlTransaction>(
    tx: &mut T,
    user: i32,
    invitations: &[ResourceInvitation],
    project: Option<&EditableTarget>,
) -> brz_mysql::MysqlResult<Option<Vec<ResourceParticipant>>> {
    let Some(groups) = groups(tx, user, project, invitations).await? else {
        return Ok(None);
    };
    let scope = if project.is_some() {
        AgentScope::Project
    } else {
        AgentScope::Independent
    };
    let ids = invitations
        .iter()
        .filter(|r| r.kind == "agent")
        .map(|r| r.id);
    let Some(agents) = agent_names(tx, user, ids, scope).await? else {
        return Ok(None);
    };
    let mut result = Vec::new();
    for invitation in invitations {
        if invitation.kind == "agent" {
            result.push(ResourceParticipant {
                kind: invitation.kind.clone(),
                id: invitation.id,
                name: agents[&invitation.id].clone(),
                team_id: Some(invitation.id),
                ..Default::default()
            });
            continue;
        }
        let Some(row) = groups.get(&invitation.id) else {
            return Ok(None);
        };
        result.push(group_participant(invitation, row));
    }
    Ok(Some(result))
}

fn group_participant(invitation: &ResourceInvitation, row: &Resource) -> ResourceParticipant {
    let spec = &row.definition.0["spec"];
    let mut participant = ResourceParticipant {
        kind: invitation.kind.clone(),
        id: invitation.id,
        name: row.name.clone(),
        instructions: spec["instructions"].as_str().unwrap_or_default().into(),
        ..Default::default()
    };
    let leader = &spec["leader"];
    participant.group_snapshot = Some(
        json!({"id":invitation.id.to_string(),"name":participant.name,"leader":leader,"members":spec["members"],"stages":spec["stages"],"instructions":spec["instructions"],"coordination_mode":"manager"}),
    );
    if leader["kind"] == "agent" {
        participant.team_id = leader["id"].as_str().and_then(|id| id.parse().ok());
    }
    for member in spec["members"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(std::iter::once(leader))
    {
        if member["kind"] == "human"
            && let Some(id) = member["id"].as_str().and_then(|id| id.parse().ok())
        {
            participant.human_ids.push(id);
        }
    }
    participant
}

pub(super) fn references(resources: &[ResourceParticipant]) -> Vec<ResourceInvitation> {
    resources
        .iter()
        .map(|r| ResourceInvitation {
            kind: r.kind.clone(),
            id: r.id,
        })
        .collect()
}
