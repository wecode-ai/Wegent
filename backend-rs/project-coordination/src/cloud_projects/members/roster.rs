//! Resolve one effective project roster from three bounded database reads.

mod add;
pub use add::{edit_member, invite_member};

use std::collections::{HashMap, HashSet};

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};

use brz_mysql::MysqlExecutor;

use super::{
    MemberResponse, PermissionSource, collaboration_role, effective_project_role, has_permission,
    workspace_kind_on,
};

#[derive(Debug, FromMysqlRow)]
struct Grant {
    #[mysql(rename = "resource_members_id")]
    id: i32,
    #[mysql(rename = "resource_members_resource_type")]
    resource_type: String,
    #[mysql(rename = "resource_members_entity_id")]
    entity_id: String,
    #[mysql(rename = "resource_members_role")]
    role: String,
    #[mysql(rename = "resource_members_status")]
    status: String,
}

impl Grant {
    fn approved_role(&self) -> Option<&str> {
        (self.status == "approved"
            && matches!(
                self.role.as_str(),
                "Owner" | "Maintainer" | "Developer" | "Viewer" | "Reporter"
            ))
        .then(|| collaboration_role(&self.role))
    }
}

#[derive(Debug, FromMysqlRow)]
struct User {
    #[mysql(rename = "users_id")]
    id: i32,
    #[mysql(rename = "users_user_name")]
    user_name: String,
    #[mysql(rename = "users_email")]
    email: Option<String>,
}

#[derive(Default)]
struct Sources {
    direct_id: Option<i32>,
    direct: Option<String>,
    inherited: Option<String>,
}

/// The canonical decimal user id of a grant's `entity_id`: a non-negative
/// integer whose decimal form equals the stored text. Membership identity uses
/// this form, as in the point checks.
fn canonical_user_id(entity_id: &str) -> Option<i32> {
    let user_id = entity_id.parse::<i32>().ok()?;
    (!user_id.is_negative() && entity_id == user_id.to_string()).then_some(user_id)
}

fn member_sources(owner_id: i32, grants: Vec<Grant>, inherit: bool) -> HashMap<i32, Sources> {
    let mut sources = HashMap::<i32, Sources>::new();
    sources.entry(owner_id).or_default().inherited = Some("Maintainer".to_owned());
    for grant in grants {
        let Some(user_id) = canonical_user_id(&grant.entity_id) else {
            continue;
        };
        let source = sources.entry(user_id).or_default();
        if grant.resource_type == "CloudProject" {
            // Historical pending/invalid direct rows still supply the response id,
            // but never authority. The unique membership identity keeps one row.
            source.direct_id = Some(grant.id);
            source.direct = grant.approved_role().map(str::to_owned);
        } else if user_id != owner_id {
            source.inherited = grant
                .approved_role()
                .filter(|role| inherit || *role == "Maintainer")
                .map(str::to_owned);
        }
    }
    sources.retain(|_, source| source.direct.is_some() || source.inherited.is_some());
    sources
}

/// `project_participant_roles` participant id order. `User.id.in_(roles)`
/// renders the `roles` dict insertion order: the direct `CloudProject` grants
/// in query order, then the workspace owner, then the inherited `Workspace`
/// grants (only in `inherit` mode or when they grant `Maintainer`). The
/// returned list keeps that order so the batch users read matches the recorded
/// `IN (...)` membership list.
fn participant_order(owner_id: i32, grants: &[Grant], inherit: bool) -> Vec<i32> {
    participant_order_for_role(owner_id, grants, inherit, "Viewer")
}

fn participant_order_for_role(
    owner_id: i32,
    grants: &[Grant],
    inherit: bool,
    required_role: &str,
) -> Vec<i32> {
    // `project_grant_roles`: approved, valid, first occurrence of the
    // (resource_type, entity_id) key, in query order.
    let mut granted: Vec<(&str, &str, &str)> = Vec::new();
    let mut seen: HashSet<(&str, &str)> = HashSet::new();
    for grant in grants {
        let Some(role) = grant.approved_role() else {
            continue;
        };
        if seen.insert((&grant.resource_type, &grant.entity_id)) {
            granted.push((&grant.resource_type, &grant.entity_id, role));
        }
    }
    let mut order: Vec<i32> = Vec::new();
    let mut effective: HashMap<i32, &str> = HashMap::new();
    // Direct project grants first.
    for &(resource_type, entity_id, role) in &granted {
        if resource_type != "CloudProject" {
            continue;
        }
        if let Some(user_id) = canonical_user_id(entity_id) {
            if !effective.contains_key(&user_id) {
                order.push(user_id);
            }
            effective.insert(user_id, role);
        }
    }
    // The workspace owner is always granted `Maintainer`.
    if !effective.contains_key(&owner_id) {
        order.push(owner_id);
    }
    effective.insert(owner_id, "Maintainer");
    // Inherited workspace grants, in `granted_roles` order.
    for &(resource_type, entity_id, inherited) in &granted {
        if resource_type != "Workspace" {
            continue;
        }
        let Some(user_id) = canonical_user_id(entity_id) else {
            continue;
        };
        if user_id == owner_id || !(inherit || inherited == "Maintainer") {
            continue;
        }
        let merged = effective_project_role(effective.get(&user_id).copied(), Some(inherited))
            .unwrap_or(inherited);
        if !effective.contains_key(&user_id) {
            order.push(user_id);
        }
        effective.insert(user_id, merged);
    }
    order
        .into_iter()
        .filter(|user_id| {
            effective
                .get(user_id)
                .is_some_and(|role| has_permission(role, required_role))
        })
        .collect()
}

/// Project and workspace grants in membership order.
async fn grants(
    query: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: i64,
) -> MysqlResult<Vec<Grant>> {
    grants_for(query, project_id, workspace_id, None).await
}

async fn grants_for(
    query: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: i64,
    selected: Option<&HashSet<i32>>,
) -> MysqlResult<Vec<Grant>> {
    let selection = match selected {
        None => String::new(),
        Some(ids) if ids.is_empty() => return Ok(Vec::new()),
        Some(ids) => {
            let ids = ids
                .iter()
                .map(|id| format!("'{id}'"))
                .collect::<Vec<_>>()
                .join(",");
            format!("resource_members.entity_id IN ({ids}) AND ")
        }
    };
    let columns = "resource_members.id AS resource_members_id, \
         resource_members.resource_type AS resource_members_resource_type, \
         resource_members.entity_id AS resource_members_entity_id, \
         resource_members.`role` AS resource_members_role, resource_members.status AS resource_members_status";
    query
        .fetch_all(
            format!(
                "SELECT {columns} \nFROM resource_members \n\
                 WHERE resource_members.entity_type = 'user' AND {selection}\
                 (resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = {project_id} \
                 OR resource_members.resource_type = 'Workspace' AND resource_members.resource_id = {workspace_id})"
            ),
            (),
        )
        .await
}

/// Active participant identities for display, ordered by user id.
async fn users(query: &mut impl MysqlExecutor, ids: &[i32]) -> MysqlResult<Vec<User>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let columns =
        { "users.id AS users_id, users.user_name AS users_user_name, users.email AS users_email" };
    let ids = ids
        .iter()
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    query
        .fetch_all(
            format!(
                "SELECT {columns} \nFROM users \n\
                 WHERE users.id IN ({ids}) AND users.is_active IS true ORDER BY users.id",
            ),
            (),
        )
        .await
}

#[derive(FromMysqlRow)]
pub struct DispatchMember {
    pub id: i32,
    pub user_name: String,
    pub preferences: Option<String>,
}

/// Resolve only the requested assignees using the roster's permission rules.
/// A client may submit stale ids, including members removed after selection.
pub async fn dispatch_members_on(
    query: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    selected: &HashSet<i32>,
) -> MysqlResult<HashMap<i32, DispatchMember>> {
    selected_members_on(
        query,
        project_id,
        workspace_id,
        membership_mode,
        selected,
        "Developer",
        true,
    )
    .await
}

/// Read only the recipients of this comment. Never retain user row locks
/// across external provider access checks; inbox allocation locks separately.
pub async fn mention_members_on(
    query: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    selected: &HashSet<i32>,
    required_role: &str,
) -> MysqlResult<HashMap<i32, DispatchMember>> {
    selected_members_on(
        query,
        project_id,
        workspace_id,
        membership_mode,
        selected,
        required_role,
        false,
    )
    .await
}

async fn selected_members_on(
    query: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    selected: &HashSet<i32>,
    required_role: &str,
    lock: bool,
) -> MysqlResult<HashMap<i32, DispatchMember>> {
    let Some(workspace) = workspace_kind_on(query, workspace_id).await? else {
        return Ok(HashMap::new());
    };
    if workspace.kind != "CollaborationWorkspace" || !workspace.is_active {
        return Ok(HashMap::new());
    }
    let grants = grants_for(query, project_id, workspace.id, Some(selected)).await?;
    let mut ids = participant_order_for_role(
        workspace.user_id,
        &grants,
        membership_mode == "inherit",
        required_role,
    );
    ids.retain(|id| selected.contains(id));
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = ids.iter().map(i32::to_string).collect::<Vec<_>>().join(",");
    // Lock the inbox owners in key order before allocation, even when two
    // projects concurrently dispatch to the same set in opposite order.
    let suffix = if lock { " FOR UPDATE" } else { "" };
    let rows:Vec<DispatchMember> = query.fetch_all(format!(
        "SELECT id,user_name,preferences FROM users WHERE id IN ({ids}) AND is_active IS true ORDER BY id{suffix}"
    ),()).await?;
    Ok(rows.into_iter().map(|member| (member.id, member)).collect())
}

/// The active users with effective project membership at the required role.
pub(crate) async fn active_project_participant_ids(
    mut mysql: &impl Mysql,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    required_role: &str,
) -> MysqlResult<HashSet<i32>> {
    active_project_participant_ids_on(
        &mut mysql,
        project_id,
        workspace_id,
        membership_mode,
        required_role,
    )
    .await
}

/// Check membership using the caller's transaction and its visibility snapshot.
pub async fn active_project_participant_ids_on(
    mysql: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    required_role: &str,
) -> MysqlResult<HashSet<i32>> {
    active_participants_on(
        mysql,
        project_id,
        workspace_id,
        membership_mode,
        required_role,
        None,
    )
    .await
}

pub(crate) async fn active_participants_on(
    mysql: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    required_role: &str,
    selected: Option<&HashSet<i32>>,
) -> MysqlResult<HashSet<i32>> {
    if selected.is_some_and(HashSet::is_empty) {
        return Ok(HashSet::new());
    }
    let Some(workspace) = workspace_kind_on(mysql, workspace_id).await? else {
        return Ok(HashSet::new());
    };
    if workspace.kind != "CollaborationWorkspace" || !workspace.is_active {
        return Ok(HashSet::new());
    }
    let roster_grants = grants_for(mysql, project_id, workspace.id, selected).await?;
    let mut ids = participant_order_for_role(
        workspace.user_id,
        &roster_grants,
        membership_mode == "inherit",
        required_role,
    );
    if let Some(selected) = selected {
        ids.retain(|id| selected.contains(id));
    }
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let ids = ids
        .iter()
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let rows: Vec<(i32,)> = mysql.fetch_all(
        format!("SELECT users.id AS users_id \nFROM users \nWHERE users.id IN ({ids}) AND users.is_active IS true"),
        (),
    ).await?;
    Ok(rows.into_iter().map(|(id,)| id).collect())
}

pub async fn list_project_members<M: Mysql>(
    mut mysql: &M,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    capabilities: &HashMap<String, String>,
    caller_id: i32,
) -> MysqlResult<Vec<MemberResponse>> {
    list_project_members_on(
        &mut mysql,
        project_id,
        workspace_id,
        membership_mode,
        capabilities,
        caller_id,
    )
    .await
}

pub async fn list_project_members_on(
    query: &mut impl MysqlExecutor,
    project_id: i64,
    workspace_id: Option<i64>,
    membership_mode: &str,
    capabilities: &HashMap<String, String>,
    caller_id: i32,
) -> MysqlResult<Vec<MemberResponse>> {
    let Some(workspace) = workspace_kind_on(query, workspace_id).await? else {
        return Ok(Vec::new());
    };
    if workspace.kind != "CollaborationWorkspace" || !workspace.is_active {
        return Ok(Vec::new());
    }
    let grants = grants(query, project_id, workspace.id).await?;
    let order = participant_order(workspace.user_id, &grants, membership_mode == "inherit");
    let sources = member_sources(workspace.user_id, grants, membership_mode == "inherit");
    let roster = users(query, &order).await?;
    let expose_email = roster.iter().any(|user| user.id == caller_id);
    Ok(roster
        .into_iter()
        .map(|user| {
            let source = &sources[&user.id];
            response(user, source, workspace.id, capabilities, expose_email)
        })
        .collect())
}

fn response(
    user: User,
    source: &Sources,
    workspace_id: i64,
    capabilities: &HashMap<String, String>,
    expose_email: bool,
) -> MemberResponse {
    let role = effective_project_role(source.direct.as_deref(), source.inherited.as_deref())
        .expect("only effective participants enter the roster")
        .to_owned();
    let mut permission_sources = Vec::new();
    if let Some(role) = &source.inherited {
        permission_sources.push(PermissionSource::Workspace {
            workspace_id: workspace_id.to_string(),
            role: role.clone(),
        });
    }
    if let Some(role) = &source.direct {
        permission_sources.push(PermissionSource::Direct { role: role.clone() });
    }
    MemberResponse {
        id: source.direct_id.unwrap_or(user.id),
        user_id: user.id,
        user_name: user.user_name,
        email: if expose_email { user.email } else { None },
        can_be_assignee: has_permission(&role, "Developer"),
        role,
        direct_role: source.direct.clone(),
        inherited_role: source.inherited.clone(),
        permission_sources,
        inherited_from_workspace_id: source.inherited.as_ref().map(|_| workspace_id.to_string()),
        capability_description: capabilities
            .get(&user.id.to_string())
            .cloned()
            .unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    fn grant(user: i32, kind: &str, role: &str, status: &str) -> Grant {
        Grant {
            id: user + 100,
            entity_id: user.to_string(),
            resource_type: kind.to_owned(),
            role: role.to_owned(),
            status: status.to_owned(),
        }
    }

    #[test]
    fn cp02_cp03_cp05_cp08_preserve_roles_sources_and_pending_ids() {
        for inherit in [true, false] {
            let sources = member_sources(
                1,
                vec![
                    grant(1, "CloudProject", "Viewer", "approved"),
                    grant(2, "Workspace", "Maintainer", "approved"),
                    grant(2, "CloudProject", "Viewer", "approved"),
                    grant(3, "Workspace", "Developer", "approved"),
                    grant(3, "CloudProject", "Viewer", "approved"),
                    grant(4, "Workspace", "Reporter", "approved"),
                    grant(5, "CloudProject", "Owner", "approved"),
                    grant(6, "CloudProject", "Developer", "pending"),
                    grant(7, "Workspace", "Owner", "approved"),
                    grant(7, "CloudProject", "Unknown", "rejected"),
                    grant(8, "Workspace", "Developer", "rejected"),
                    grant(9, "CloudProject", "Unknown", "approved"),
                ],
                inherit,
            );
            let role = |id| {
                effective_project_role(
                    sources[&id].direct.as_deref(),
                    sources[&id].inherited.as_deref(),
                )
                .unwrap()
            };
            assert_eq!(role(1), "Maintainer");
            assert_eq!(role(2), "Maintainer");
            assert_eq!(role(3), "Viewer");
            assert_eq!(sources[&3].inherited.is_some(), inherit);
            assert_eq!(sources.contains_key(&4), inherit);
            assert_eq!(role(5), "Maintainer");
            assert_eq!(role(7), "Maintainer");
            assert_eq!(sources[&7].direct_id, Some(107));
            assert!(sources[&7].direct.is_none());
            for denied in [6, 8, 9] {
                assert!(!sources.contains_key(&denied));
            }
            let user = User {
                id: 3,
                user_name: "member".into(),
                email: Some("member@example.org".into()),
            };
            let member = response(
                user,
                &sources[&3],
                2001,
                &HashMap::from([("3".into(), "Review".into())]),
                false,
            );
            assert!(member.email.is_none());
            assert!(!member.can_be_assignee);
            assert_eq!(member.capability_description, "Review");
            assert_eq!(member.permission_sources.len(), if inherit { 2 } else { 1 });
        }
    }

    #[tokio::test]
    async fn scoped_roster_reads_only_contact_fields_in_participant_order() {
        let mysql = KindQueryCapture::default();
        users(&mut &mysql, &[3, 463, 86]).await.unwrap();
        let sql = &mysql.queries()[0].sql;
        assert!(sql.starts_with("SELECT users.id AS users_id, users.user_name AS users_user_name, users.email AS users_email "));
        assert!(sql.contains("users.id IN (3, 463, 86)"));
    }

    #[tokio::test]
    async fn grant_and_user_queries_select_only_roster_fields() {
        let normalize = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
        for size in [2, 86] {
            let mysql = KindQueryCapture::default();
            grants(&mut &mysql, 1001, 2001).await.unwrap();
            let ids: Vec<i32> = (1..=size).collect();
            users(&mut &mysql, &ids).await.unwrap();
            let queries = mysql.queries();
            assert_eq!(queries.len(), 2);
            assert_eq!(
                normalize(&queries[0].sql),
                "SELECT resource_members.id AS resource_members_id, \
                 resource_members.resource_type AS resource_members_resource_type, \
                 resource_members.entity_id AS resource_members_entity_id, \
                 resource_members.`role` AS resource_members_role, resource_members.status AS resource_members_status \
                 FROM resource_members WHERE resource_members.entity_type = 'user' \
                 AND (resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = 1001 \
                 OR resource_members.resource_type = 'Workspace' AND resource_members.resource_id = 2001)"
            );
            let ids = ids
                .iter()
                .map(i32::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            assert_eq!(
                normalize(&queries[1].sql),
                format!(
                    "SELECT users.id AS users_id, users.user_name AS users_user_name, users.email AS users_email \
                FROM users WHERE users.id IN ({ids}) AND users.is_active IS true ORDER BY users.id"
                )
            );
        }
    }

    #[test]
    fn participant_order_matches_the_source_roles_dict_order() {
        // `project_participant_roles`: direct CloudProject grants in query
        // order, then the workspace owner, then inherited Workspace grants.
        // Unapproved or invalid-role grants never enter `roles`.
        let grants = vec![
            grant(2230, "CloudProject", "Maintainer", "approved"),
            grant(52, "Workspace", "Developer", "approved"),
            grant(151, "Workspace", "Maintainer", "approved"),
            grant(2230, "Workspace", "Maintainer", "approved"),
            grant(900, "CloudProject", "Viewer", "pending"),
        ];
        let order = participant_order(8, &grants, true);
        assert_eq!(order, vec![2230, 8, 52, 151]);
        // Denied role does not enter the roster.
        let restricted = vec![grant(3, "Workspace", "Reporter", "approved")];
        assert_eq!(participant_order(1, &restricted, false), vec![1]);
    }

    #[test]
    fn malformed_user_identities_never_supply_authority() {
        for entity in ["-2", "+2", "02", "٢", "invalid", ""] {
            let mut row = grant(2, "CloudProject", "Maintainer", "approved");
            row.entity_id = entity.to_owned();
            let sources = member_sources(1, vec![row], true);
            assert_eq!(sources.len(), 1, "identity: {entity}");
            assert!(sources.contains_key(&1));
        }
    }
}
