// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Live access predicates for locking reads of a resource in `kinds k`.

// Keep the indexed equality predicates alongside exact comparisons. The
// membership table's default collation ignores case and trailing spaces.
pub(super) const APPROVED_GRANT: &str = "g.resource_type='CollaborationAgent'
    AND CAST(g.resource_type AS BINARY)='CollaborationAgent'
    AND g.status='approved' AND CAST(g.status AS BINARY)='approved'";
pub(super) const ACTIVE_GROUP: &str = "n.is_active=TRUE AND CAST(n.level AS BINARY)='group'";
pub(super) const GROUP_MEMBER: &str = "m.resource_type='Namespace' AND m.entity_type='user'
    AND CAST(m.resource_type AS BINARY)='Namespace' AND CAST(m.entity_type AS BINARY)='user'
    AND m.status='approved' AND CAST(m.status AS BINARY)='approved'";
pub(super) const GROUP_WRITER: &str =
    "CAST(m.`role` AS BINARY) IN ('Owner','Maintainer','Developer')";

pub(super) fn direct_recipient(user: i32) -> String {
    format!(
        "g.entity_type='user' AND g.entity_id='{user}'
              AND CAST(g.entity_type AS BINARY)='user' AND CAST(g.entity_id AS BINARY)='{user}'"
    )
}

pub(super) fn group_recipient(user: i32) -> String {
    format!("g.entity_type='namespace' AND CAST(g.entity_type AS BINARY)='namespace'
        AND EXISTS (SELECT 1 FROM namespace n
            LEFT JOIN resource_members m ON m.resource_id=n.id AND {GROUP_MEMBER}
                AND m.entity_id='{user}' AND CAST(m.entity_id AS BINARY)='{user}'
                AND ({GROUP_WRITER} OR CAST(m.`role` AS BINARY) IN ('Reporter','Viewer','RestrictedAnalyst'))
            WHERE n.id=CAST(g.entity_id AS SIGNED) AND n.id>0
                AND CAST(g.entity_id AS BINARY)=CAST(n.id AS BINARY) AND {ACTIVE_GROUP}
                AND (n.owner_user_id={user} OR m.id IS NOT NULL)
            FOR SHARE)")
}

pub(super) const EVERYONE_RECIPIENT: &str = "g.entity_type='everyone' AND g.entity_id='all'
    AND CAST(g.entity_type AS BINARY)='everyone' AND CAST(g.entity_id AS BINARY)='all'
    AND CAST(g.`role` AS BINARY)='Developer'";

pub(super) const USE_ROLE: &str = "CAST(g.`role` AS BINARY) IN ('Developer','Maintainer')";

/// The caller locks the Team row. Each subquery also locks the matching grant
/// and, for a Wegent group, current ownership and membership in the transaction.
pub(crate) fn agent_access(user: i32, require_maintainer: bool) -> String {
    if user <= 0 {
        return "FALSE".into();
    }
    let role = if require_maintainer {
        "CAST(g.`role` AS BINARY)='Maintainer'"
    } else {
        USE_ROLE
    };
    let grant = format!("{APPROVED_GRANT} AND g.invited_by_user_id=k.user_id AND {role}");
    let direct = direct_recipient(user);
    let group = group_recipient(user);
    format!(
        "k.kind='Team' AND k.is_active=true AND k.user_id>0 AND k.namespace NOT LIKE 'projects/%'
         AND (k.user_id={user}
         OR EXISTS (SELECT 1 FROM resource_members g
            WHERE g.resource_id=k.id AND {direct} AND {grant}
            FOR SHARE)
         OR EXISTS (SELECT 1 FROM resource_members g
            WHERE g.resource_id=k.id AND {EVERYONE_RECIPIENT} AND {grant}
            FOR SHARE)
         OR EXISTS (SELECT /*+ INDEX(g uniq_resource_members_entity) */ 1 FROM resource_members g
            WHERE g.resource_id=k.id AND {grant} AND {group}
            FOR SHARE))"
    )
}

// CollaborationGroup invitations still depend on a collaboration workspace.
pub(crate) fn workspace_group_access(user: i32) -> String {
    format!(
        "EXISTS (SELECT /*+ INDEX(g uniq_resource_members_entity) */ 1 FROM resource_members g
            JOIN kinds w ON w.id=CAST(g.entity_id AS SIGNED) AND w.id>0
                AND CAST(g.entity_id AS BINARY)=CAST(w.id AS BINARY)
                AND w.kind='CollaborationWorkspace' AND w.is_active=true
            LEFT JOIN resource_members m ON m.resource_type='Workspace' AND m.resource_id=w.id
                AND m.entity_type='user' AND m.entity_id='{user}' AND CAST(m.entity_id AS BINARY)='{user}'
                AND m.status='approved' AND m.`role` IN ('Owner','Maintainer','Developer','Reporter','Viewer')
            WHERE g.resource_id=k.id AND g.entity_type='workspace' AND g.status='approved'
                AND g.resource_type='CollaborationGroup' AND (w.user_id={user} OR m.id IS NOT NULL)
            FOR SHARE)"
    )
}
