// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Live access predicates for locking reads of a resource in `kinds k`.

/// The caller locks the Team row. Each subquery also locks the matching grant
/// and, for a workspace, current membership on the same transaction.
pub(crate) fn agent_access(user: i32, require_maintainer: bool) -> String {
    if user <= 0 {
        return "FALSE".into();
    }
    let role = if require_maintainer {
        "g.`role`='Maintainer'"
    } else {
        "g.`role` IN ('Developer','Maintainer')"
    };
    let grant = format!(
        "g.resource_type='CollaborationAgent' AND g.invited_by_user_id=k.user_id AND {role}"
    );
    let workspace = workspace_grant(user, &grant);
    format!(
        "k.kind='Team' AND k.is_active=true AND k.user_id>0 AND k.namespace NOT LIKE 'projects/%'
         AND (k.user_id={user}
         OR EXISTS (SELECT 1 FROM resource_members g
            WHERE g.resource_id=k.id AND g.entity_type='user' AND g.entity_id='{user}'
              AND CAST(g.entity_id AS BINARY)='{user}' AND g.status='approved' AND {grant}
            FOR SHARE)
         OR {workspace})"
    )
}

pub(crate) fn workspace_group_access(user: i32) -> String {
    workspace_grant(user, "g.resource_type='CollaborationGroup'")
}

// The entity index keeps the workspace probe off a Team's direct-user grants.
// The optimizer hint is optional on older schemas with different index names.
// Check the exact textual key as well: MySQL otherwise treats '01' as workspace 1.
fn workspace_grant(user: i32, grant: &str) -> String {
    format!(
        "EXISTS (SELECT /*+ INDEX(g uniq_resource_members_entity) */ 1 FROM resource_members g
            JOIN kinds w ON w.id=CAST(g.entity_id AS SIGNED) AND w.id>0
                AND CAST(g.entity_id AS BINARY)=CAST(w.id AS BINARY)
                AND w.kind='CollaborationWorkspace' AND w.is_active=true
            LEFT JOIN resource_members m ON m.resource_type='Workspace' AND m.resource_id=w.id
                AND m.entity_type='user' AND m.entity_id='{user}' AND CAST(m.entity_id AS BINARY)='{user}'
                AND m.status='approved' AND m.`role` IN ('Owner','Maintainer','Developer','Reporter','Viewer')
            WHERE g.resource_id=k.id AND g.entity_type='workspace' AND g.status='approved'
                AND {grant} AND (w.user_id={user} OR m.id IS NOT NULL)
            FOR SHARE)"
    )
}
