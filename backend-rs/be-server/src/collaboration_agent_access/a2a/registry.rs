// SPDX-License-Identifier: Apache-2.0
use super::super::{
    authorization::agent_access,
    instance::{SLOT, SLOT_KEY},
    internal_error,
};
use super::*;
use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;
use brz_http_server::Query;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Browse {
    group_id: Option<String>,
    groups: Option<bool>,
    sources: Option<bool>,
    after: Option<String>,
}

#[derive(FromMysqlRow)]
struct Card {
    scope_id: i64,
    pos: i64,
    team_id: i64,
    name: Option<String>,
    description: Option<String>,
    instance_id: Option<String>,
}

#[brz_http_server::get("/api/v1/collaboration-agents/a2a/cards", api_log = false)]
async fn cards(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: RuntimeAccount,
    query: Query<Browse>,
) -> Result<Value> {
    let Browse {
        group_id,
        groups,
        sources,
        after,
    } = query.0;
    let cursor = after
        .as_deref()
        .map(directory::positive_id)
        .transpose()?
        .unwrap_or(0);
    if sources == Some(true) {
        if group_id.is_some() || groups == Some(true) {
            return Err(invalid());
        }
        return source_page(mysql, user.id, cursor).await;
    }
    if group_id.is_some() || groups == Some(true) {
        if group_id.is_some() && groups == Some(true) {
            return Err(invalid());
        }
        let mut page = directory::page(
            mysql,
            user.id,
            group_id
                .as_deref()
                .map(directory::positive_id)
                .transpose()?,
            cursor,
        )
        .await?;
        // Group addresses and knowledge base IDs are independent. Include
        // one bounded source page after checking ownership, never per member.
        if group_id.is_some() && cursor == 0 {
            page["sharedSources"] = source_page(mysql, user.id, 0).await?;
        }
        return Ok(page);
    }
    if cursor != 0 {
        return agent_page(mysql, user.id, cursor).await;
    }
    // Show both kinds of directory entries on first discovery. Groups have
    // their own cursor. Never prefetch members, addresses or sources here.
    let (mut page, groups) = tokio::try_join!(
        agent_page(mysql, user.id, 0),
        directory::page(mysql, user.id, None, 0),
    )?;
    page["ownedGroups"] = groups;
    Ok(page)
}

#[derive(FromMysqlRow)]
struct SourceCard {
    pos: i64,
    id: Option<i32>,
    name: Option<String>,
    grant_role: String,
    requirement: Option<String>,
}

impl SourceCard {
    fn visible(self) -> Option<Value> {
        use crate::knowledge_documents_content::access;
        let role = if self.grant_role.is_empty() {
            "Reporter"
        } else {
            &self.grant_role
        };
        if !access::has_permission(role, "Reporter")
            || !access::meets_direct_access_requirement(self.requirement.as_deref(), Some(role))
        {
            return None;
        }
        Some(json!({"knowledgeBaseId":self.id?, "name":self.name?}))
    }
}

// Discover only personal KBs explicitly shared with this account. Group KBs
// need the full inherited ACL, including restricted analyst checks. Delivery
// always resolves the selected source again under the complete KB policy.
pub(super) async fn source_page(mysql: &MysqlService, actor: i32, cursor: i64) -> Result<Value> {
    use crate::knowledge_bases_all_grouped::queries::hidden_replica_filter;
    // Seek each resource spelling separately so the index's implicit id suffix
    // orders each range. Advance even across a full page of ineligible grants.
    let grants = |kind: &str| {
        format!(
            "(SELECT id,resource_id,resource_type,`role` FROM resource_members
          FORCE INDEX(idx_resource_members_entity_lookup)
          WHERE entity_type='user' AND entity_id='{actor}' AND status='approved'
            AND resource_type='{kind}' AND id>{cursor} ORDER BY id LIMIT {LIMIT})"
        )
    };
    // A simultaneous grant under both spellings makes the effective direct
    // role ambiguous. Do not expose metadata for either grant in that case.
    let sql = format!(
        "SELECT g.id pos,g.`role` grant_role,kinds.id,
            COALESCE(NULLIF(kinds.json->>'$.spec.name',''),kinds.name) name,
            CAST(kinds.json->>'$.spec.directAccessRequirement' AS CHAR CHARACTER SET utf8mb4) requirement
         FROM ({} UNION ALL {} ORDER BY id LIMIT {LIMIT}) g
         LEFT JOIN resource_members other FORCE INDEX(uniq_resource_members_entity)
            ON other.resource_type=IF(g.resource_type='KnowledgeBase','KNOWLEDGE_BASE','KnowledgeBase')
            AND other.resource_id=g.resource_id AND other.entity_type='user'
            AND other.entity_id='{actor}' AND other.status='approved'
         LEFT JOIN kinds ON kinds.id=g.resource_id AND other.id IS NULL
            AND kinds.kind='KnowledgeBase' AND kinds.is_active=TRUE AND kinds.user_id<>{actor}
            AND CAST(kinds.namespace AS BINARY)='default' AND ({})
         ORDER BY g.id",
        grants("KnowledgeBase"),
        grants("KNOWLEDGE_BASE"),
        hidden_replica_filter()
    );
    let rows: Vec<SourceCard> = mysql
        .with_transaction(async |tx| tx.fetch_all(sql, ()).await)
        .await
        .map_err(internal_error)?;
    let next = (rows.len() > PAGE).then(|| rows[PAGE - 1].pos.to_string());
    let items: Vec<_> = rows
        .into_iter()
        .take(PAGE)
        .filter_map(SourceCard::visible)
        .collect();
    Ok(json!({"items":items,"nextCursor":next}))
}

async fn agent_page(mysql: &MysqlService, actor: i32, cursor: i64) -> Result<Value> {
    let rows = teams(mysql, actor, Selection::Page(cursor)).await?;
    let next = if rows.len() > PAGE {
        let last = &rows[PAGE - 1];
        Some((last.scope_id * STRIDE + last.pos).to_string())
    } else {
        None
    };
    let items=rows.into_iter().take(PAGE).filter(|row|row.instance_id.is_some()).map(|row|
        json!({"kind":"agent","teamId":row.team_id,"name":row.name,"description":row.description.unwrap_or_default(),"instanceId":row.instance_id})
    ).collect::<Vec<_>>();
    Ok(json!({"items":items,"nextCursor":next}))
}

enum Selection {
    Page(i64),
    Exact(Vec<i64>),
}
// The public cursor is a positive decimal i64. The indexed rows in kinds,
// namespace and resource_members all have positive signed INT primary keys.
// Scope 0 walks owned Teams, 1 merges user/everyone grants by grant ID.
// Remaining scopes interleave owned namespaces (2*n) and memberships (2*m+1).
// Position 0 within a group advances past an empty group without scanning
// arbitrarily many memberships in one request.
const STRIDE: i64 = 1 << 31;
const PAGE: usize = 64;
const LIMIT: usize = PAGE + 1;

fn owned(actor: i32, position: i64) -> String {
    // Seek in index order. NULL sorts before both values of the active flag.
    let seek = if position == 0 {
        String::new()
    } else {
        format!(
            "JOIN kinds a ON a.id={position} AND a.user_id={actor} AND a.kind='Team'
            AND (k.namespace>a.namespace OR (k.namespace=a.namespace AND (
                k.is_active>COALESCE(a.is_active,-1)
                OR (k.is_active<=>a.is_active AND k.id>a.id))))"
        )
    };
    format!(
        "(SELECT 0 scope_id,k.id pos,k.id,k.namespace ns,k.is_active active_flag
        FROM kinds k FORCE INDEX(ix_kinds_user_kind_ns_active) {seek}
        WHERE k.user_id={actor} AND k.kind='Team'
        ORDER BY k.namespace,k.is_active,k.id LIMIT {LIMIT})"
    )
}

// Resume the last group as a constant lookup. A correlated id predicate on
// the lateral join would read the entire prefix of a large group again.
fn resume_group(actor: i32, scope: i64, position: i64) -> String {
    let id = scope / 2;
    let anchor = if scope % 2 == 0 {
        format!("JOIN namespace n ON n.id={id} AND n.owner_user_id={actor}")
    } else {
        format!(
            "JOIN resource_members m ON m.id={id} AND m.entity_type='user' AND m.entity_id='{actor}'
                AND m.status='approved' AND m.resource_type='Namespace'
            JOIN namespace n ON n.id=m.resource_id AND n.owner_user_id<>{actor}"
        )
    };
    format!(
        "(SELECT {scope} scope_id,g.id pos,g.resource_id id,NULL ns,NULL active_flag
        FROM resource_members g FORCE INDEX(idx_resource_members_entity_lookup) {anchor}
        WHERE g.entity_type='namespace'
            AND g.entity_id=CAST(n.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
            AND g.status='approved' AND g.resource_type='CollaborationAgent' AND g.id>{position}
        ORDER BY g.id LIMIT {LIMIT})"
    )
}

fn groups(actor: i32, scope: i64) -> String {
    let owner = scope / 2 + 1;
    let member = ((scope + 1) / 2).max(1);
    // Limit the two membership ranges before looking up grants. A group
    // owner may also have a membership row. Use only the ownership range.
    format!("(SELECT s.scope_id,COALESCE(p.id,0) pos,p.resource_id id,NULL ns,NULL active_flag
        FROM (
            (SELECT 2*n.id scope_id,n.id group_id FROM namespace n FORCE INDEX(ix_namespace_owner_user_id)
             WHERE n.owner_user_id={actor} AND n.id>={owner} ORDER BY n.id LIMIT {LIMIT})
            UNION ALL
            (SELECT 2*m.id+1 scope_id,n.id group_id
             FROM resource_members m FORCE INDEX(idx_resource_members_entity_lookup)
             LEFT JOIN namespace n ON n.id=m.resource_id AND n.owner_user_id<>{actor}
             WHERE m.entity_type='user' AND m.entity_id='{actor}' AND m.status='approved'
                 AND m.resource_type='Namespace' AND m.id>={member} ORDER BY m.id LIMIT {LIMIT})
            ORDER BY scope_id LIMIT {LIMIT}
        ) s LEFT JOIN LATERAL (
            SELECT g.id,g.resource_id FROM resource_members g FORCE INDEX(idx_resource_members_entity_lookup)
            WHERE g.entity_type='namespace'
                AND g.entity_id=CAST(s.group_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
                AND g.status='approved' AND g.resource_type='CollaborationAgent'
            ORDER BY g.entity_id,g.id LIMIT {LIMIT}
        ) p ON TRUE
        ORDER BY s.scope_id,pos LIMIT {LIMIT})")
}

fn candidates(actor: i32, cursor: i64) -> String {
    let (scope, position) = (cursor / STRIDE, cursor % STRIDE);
    let mut ranges = Vec::with_capacity(4);
    if scope == 0 {
        ranges.push(owned(actor, position));
    }
    if scope <= 1 {
        let after = if scope == 1 { position } else { 0 };
        for (kind, id) in [("user", actor.to_string()), ("everyone", "all".into())] {
            ranges.push(format!(
                "(SELECT 1 scope_id,g.id pos,g.resource_id id,NULL ns,NULL active_flag
                FROM resource_members g FORCE INDEX(idx_resource_members_entity_lookup)
                WHERE g.entity_type='{kind}' AND g.entity_id='{id}' AND g.status='approved'
                    AND g.resource_type='CollaborationAgent' AND g.id>{after}
                ORDER BY g.id LIMIT {LIMIT})"
            ));
        }
    }
    if scope > 1 && position > 0 {
        ranges.push(resume_group(actor, scope, position));
    }
    ranges.push(groups(actor, scope));
    let union = ranges.join(" UNION ALL ");
    format!("SELECT * FROM ({union}) r ORDER BY scope_id,ns,active_flag,pos LIMIT {LIMIT}")
}

// Emit a Team at its first eligible grant only, even if several recipients
// match on different pages. Ownership always takes precedence over grants.
fn first_grant(actor: i32) -> String {
    use super::super::authorization::{
        APPROVED_GRANT, EVERYONE_RECIPIENT, USE_ROLE, direct_recipient, group_recipient,
    };
    let grant = |recipient: &str| {
        format!(
            "(SELECT g.id FROM resource_members g FORCE INDEX(uniq_resource_members_entity)
        WHERE g.resource_id=k.id AND {APPROVED_GRANT} AND g.invited_by_user_id=k.user_id
            AND {USE_ROLE} AND {recipient} ORDER BY g.entity_id LIMIT 1 FOR SHARE)"
        )
    };
    let direct = grant(&direct_recipient(actor));
    let everyone = grant(EVERYONE_RECIPIENT);
    let group = grant(&group_recipient(actor));
    format!(
        "(c.scope_id=0 OR (k.user_id<>{actor} AND c.pos=COALESCE({direct},{everyone},{group})))"
    )
}

async fn teams(mysql: &MysqlService, actor: i32, selection: Selection) -> Result<Vec<Card>> {
    use crate::sql_support::{StatementArg::Int, placeholders};
    let (candidates, unique, args) = match selection {
        Selection::Page(after) => (candidates(actor, after), first_grant(actor), vec![]),
        Selection::Exact(ids) => (
            format!(
                "SELECT 0 scope_id,id pos,id,NULL ns,NULL active_flag FROM kinds WHERE id IN ({})",
                placeholders(ids.len())
            ),
            "TRUE".to_owned(),
            ids.into_iter().map(Int).collect(),
        ),
    };
    let access = agent_access(actor, false);
    // Preserve cursor positions for missing, unpublished or inaccessible rows.
    // Neither grant discovery nor a supplied cursor conveys access.
    let sql = format!(
        "SELECT c.scope_id,c.pos,COALESCE(c.id,0) team_id,
        CAST(IF(i.id IS NULL,NULL,COALESCE(NULLIF(k.json->>'$.metadata.displayName',''),k.name))
            AS CHAR CHARACTER SET utf8mb4) AS name,
        CAST(IF(i.id IS NULL,NULL,LEFT(k.json->>'$.spec.description',1024))
            AS CHAR CHARACTER SET utf8mb4) AS description,i.task_id AS instance_id
        FROM ({candidates}) c LEFT JOIN kinds k ON k.id=c.id
        LEFT JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
        LEFT JOIN loop_items i ON i.id=SHA2(CONCAT('{SLOT_KEY}:',k.id),256) AND {SLOT}
        AND u.id IS NOT NULL AND k.namespace<>'personal-assistant' AND {access} AND {unique}
        ORDER BY c.scope_id,c.ns,c.active_flag,c.pos FOR SHARE"
    );
    mysql
        .with_transaction(async |tx| tx.fetch_all(sql, args).await)
        .await
        .map_err(internal_error)
}

#[derive(Clone, Serialize, PartialEq)]
pub(super) struct Recipient {
    pub name: String,
    pub description: String,
    pub items: Vec<Value>,
    pub truncated: bool,
}

pub(super) async fn resolve(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    decision_http: &brz_http::Client,
    actor: &RuntimeAccount,
    route: &Route,
) -> Result<Vec<Recipient>> {
    let all = || route.targets.iter().chain(&route.peers);
    let ids: Vec<i64> = all()
        .filter_map(|t| {
            if let Target::Agent { team_id, .. } = t {
                Some(*team_id)
            } else {
                None
            }
        })
        .collect();
    let mut cards: BTreeMap<_, _> = if ids.is_empty() {
        BTreeMap::new()
    } else {
        teams(lookup.mysql, actor.id, Selection::Exact(ids))
            .await?
            .into_iter()
            .map(|c| (c.team_id, c))
            .collect()
    };
    let mut windows: BTreeMap<evidence::Window, evidence::Targets<'_>> = BTreeMap::new();
    for t in all() {
        if let Target::Assistant {
            group_id,
            user_id,
            address,
            source,
            start,
            end,
        } = t
        {
            let window = evidence::Window {
                group_id: group_id.clone(),
                source: source.clone(),
                start: *start,
                end: *end,
            };
            let id = user_id.parse::<i32>().map_err(|_| invalid())?;
            windows
                .entry(window)
                .or_default()
                .insert(id, address.as_str());
        }
    }
    let mut refs = BTreeMap::new();
    let mut windows = windows.into_iter();
    loop {
        let mut pending = Vec::new();
        for (window, targets) in windows.by_ref().take(8) {
            pending.push(async move {
                let (names, items, truncated) =
                    window.read(lookup, decision_http, actor, &targets).await?;
                Ok::<_, FastApiError>((names, items, truncated))
            });
        }
        if pending.is_empty() {
            break;
        }
        for (names, mut items, truncated) in futures_util::future::try_join_all(pending).await? {
            for (id, name) in names {
                refs.insert(
                    id.to_string(),
                    (name, items.remove(&id).unwrap_or_default(), truncated),
                );
            }
        }
    }
    let mut out = Vec::new();
    for t in all() {
        let mut item = Recipient {
            name: String::new(),
            description: String::new(),
            items: Vec::new(),
            truncated: false,
        };
        match t {
            Target::Agent {
                team_id,
                instance_id,
            } => {
                let c = cards.remove(team_id).ok_or_else(unavailable)?;
                if c.instance_id.as_ref() != Some(instance_id) {
                    return Err(unavailable());
                }
                item.name = c.name.ok_or_else(unavailable)?;
                item.description = c.description.unwrap_or_default();
            }
            Target::Assistant { user_id, .. } => {
                item.description =
                    "Member's default assistant. Selects requester-readable references.".into();
                (item.name, item.items, item.truncated) =
                    refs.remove(user_id).ok_or_else(unavailable)?;
            }
            Target::External {
                project_id,
                agent_id,
                ..
            } => {
                item.name = crate::external_agents::a2a::recipient(
                    lookup.mysql,
                    auth_config,
                    actor.id,
                    project_id,
                    agent_id,
                )
                .await?
                .0;
                item.description =
                    "Project A2A service. Only the authorized message will be sent.".into();
            }
        }
        out.push(item)
    }
    Ok(out)
}

#[cfg(test)]
pub(in crate::collaboration_agent_access) async fn verify_address(
    state: &AppState,
    actor: RuntimeAccount,
    team: i64,
    expected: Option<&str>,
) {
    let rows = teams(&state.mysql, actor.id, Selection::Exact(vec![team]))
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].instance_id.as_deref(), expected);
}

#[cfg(test)]
pub(in crate::collaboration_agent_access) async fn verify_card(
    state: &AppState,
    actor: RuntimeAccount,
    team: i64,
    expected: Option<&str>,
) {
    let actor_id = actor.id;
    let mut page = cards(
        &state.mysql,
        actor,
        Query(Browse {
            group_id: None,
            groups: None,
            sources: None,
            after: None,
        }),
    )
    .await
    .unwrap();
    let mut cursors = BTreeSet::new();
    let mut found = None;
    loop {
        for card in page["items"].as_array().unwrap() {
            if card["teamId"] == team {
                assert!(found.is_none(), "duplicate Team in the directory");
                found = Some(card["instanceId"].as_str().unwrap().to_owned());
            }
        }
        let Some(next) = page["nextCursor"].as_str() else {
            break;
        };
        let cursor = directory::positive_id(next).unwrap();
        assert!(cursors.insert(cursor), "directory cursor repeated");
        page = agent_page(&state.mysql, actor_id, cursor).await.unwrap();
    }
    assert_eq!(found.as_deref(), expected);
}
