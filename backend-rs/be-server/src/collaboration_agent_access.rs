// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Owner-managed collaboration grants stay separate from Team and project access.
pub(crate) mod access_groups;
pub(crate) use wegent_project_coordination::agent_authorization as authorization;
mod profile;
mod resource_grants;
mod resource_options;
use resource_grants::CHILDREN;
pub(crate) mod routing;

use brz_http_server::{Query, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

use crate::{
    auth::SessionUser, cloud_projects::internal_error, http_compat::FastApiError, state::AppState,
};
use authorization::{ACTIVE_GROUP, APPROVED_GRANT, EVERYONE_RECIPIENT, GROUP_MEMBER, GROUP_WRITER};

#[derive(Serialize, FromMysqlRow)]
struct Grant {
    entity_type: String,
    entity_id: String,
    display_name: String,
    role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_id: Option<String>,
}

#[derive(Serialize)]
struct Grants {
    items: Vec<Grant>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    next_cursor: BTreeMap<&'static str, String>,
}

const ROLES: [&str; 2] = ["Developer", "Maintainer"];
const PAGE_SIZE: usize = 24;
const SCAN_LIMIT: usize = 192;
const LOOKUP_LIMIT: usize = 12;

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    role: Option<String>,
    cursor: Option<String>,
    targets: Option<String>,
}

enum GrantRequest {
    Page {
        role: Option<String>,
        after: Option<Change>,
    },
    Lookup(Vec<Change>),
}

fn invalid_query() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid agent grant query",
    )
}

impl ListQuery {
    fn request(self, owner: i32) -> Result<GrantRequest, FastApiError> {
        let target = |key: &str| {
            let (kind, id) = key.split_once(':').ok_or_else(invalid_query)?;
            let subject = Change {
                entity_type: kind.into(),
                entity_id: id.into(),
                role: None,
                device_id: None,
                model_id: None,
            };
            subject.target_id(owner)?;
            Ok(subject)
        };
        if let Some(targets) = self.targets {
            if self.role.is_some() || self.cursor.is_some() || targets.len() > LOOKUP_LIMIT * 30 {
                return Err(invalid_query());
            }
            let subjects = targets
                .split(',')
                .map(target)
                .collect::<Result<Vec<_>, FastApiError>>()?;
            if subjects.len() > LOOKUP_LIMIT {
                return Err(invalid_query());
            }
            return Ok(GrantRequest::Lookup(subjects));
        }
        if self
            .role
            .as_deref()
            .is_some_and(|role| !ROLES.contains(&role))
            || (self.cursor.is_some() && self.role.is_none())
        {
            return Err(invalid_query());
        }
        Ok(GrantRequest::Page {
            role: self.role,
            after: self.cursor.as_deref().map(target).transpose()?,
        })
    }
}

impl Grant {
    fn cursor(&self) -> String {
        format!("{}:{}", self.entity_type, self.entity_id)
    }
}

// The unique membership index orders subjects, not roles. Stop at a physical
// window even for sparse roles. Each role can resume independently after its
// last returned subject or, if exhausted here, after the last scanned subject.
fn grant_page(mut rows: Vec<Grant>, role: Option<&str>) -> Grants {
    let more = rows.len() > SCAN_LIMIT;
    rows.truncate(SCAN_LIMIT);
    let mut next_cursor = BTreeMap::new();
    for level in ROLES {
        if role.is_some_and(|requested| requested != level) {
            continue;
        }
        let mut matches = rows.iter().filter(|row| row.role == level);
        let last = matches.nth(PAGE_SIZE - 1);
        if matches.next().is_some() {
            if let Some(row) = last {
                next_cursor.insert(level, row.cursor());
            }
        } else if more && let Some(row) = rows.last() {
            next_cursor.insert(level, row.cursor());
        }
    }
    let mut counts = [0; 2];
    rows.retain(|row| {
        if role.is_some_and(|requested| requested != row.role) {
            return false;
        }
        let index = usize::from(row.role == "Maintainer");
        counts[index] += 1;
        counts[index] <= PAGE_SIZE
    });
    Grants {
        items: rows,
        next_cursor,
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Change {
    entity_type: String,
    entity_id: String,
    // Only an explicit null revokes access. An omitted role is an invalid patch.
    #[serde(deserialize_with = "Option::deserialize")]
    role: Option<String>,
    #[serde(
        default,
        deserialize_with = "resource_choice",
        skip_serializing_if = "Option::is_none"
    )]
    device_id: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "resource_choice",
        skip_serializing_if = "Option::is_none"
    )]
    model_id: Option<Option<String>>,
}

fn resource_choice<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AccessPatch {
    changes: Vec<Change>,
    #[serde(default)]
    clear_developers: bool,
}

#[derive(Default)]
struct Batch<'a> {
    grants: Vec<&'a Change>,
    removals: Vec<&'a Change>,
}

impl AccessPatch {
    fn validate(&self, owner: i32) -> Result<Batch<'_>, FastApiError> {
        let mut seen = BTreeSet::new();
        let mut batch = Batch::default();
        for change in &self.changes {
            let id = change.target_id(owner)?;
            if self.clear_developers && change.role.as_deref() == Some("Developer") {
                return Err(FastApiError::detail(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Cannot add and clear agent members together",
                ));
            }
            if !seen.insert((change.entity_type.as_str(), id)) {
                return Err(FastApiError::detail(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Duplicate grant target",
                ));
            }
            if change.role.is_some() {
                batch.grants.push(change);
            } else {
                batch.removals.push(change);
            }
        }
        Ok(batch)
    }
}

impl Change {
    fn target_id(&self, owner: i32) -> Result<&str, FastApiError> {
        if self.entity_type == "everyone"
            && self.entity_id == "all"
            && matches!(self.role.as_deref(), None | Some("Developer"))
        {
            return Ok(&self.entity_id);
        }
        self.entity_id
            .parse::<i64>()
            .ok()
            .filter(|id| *id > 0 && id.to_string() == self.entity_id)
            .filter(|id| match self.entity_type.as_str() {
                "user" => *id != i64::from(owner) && *id <= i64::from(i32::MAX),
                "namespace" => *id <= i64::from(i32::MAX),
                "project" => self.role.as_deref() != Some("Maintainer"),
                _ => false,
            })
            .filter(|_| {
                matches!(
                    self.role.as_deref(),
                    None | Some("Developer" | "Maintainer")
                )
            })
            .map(|_| self.entity_id.as_str())
            .ok_or_else(|| {
                FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid agent grant")
            })
    }
}

async fn owns_agent(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    owner: i32,
    write: bool,
) -> MysqlResult<bool> {
    // Serialize batches on this Team without taking exclusive account locks.
    let lock = if write {
        "FOR UPDATE OF t FOR SHARE OF u"
    } else {
        "FOR SHARE"
    };
    let team: Option<(i64,)> = tx
        .fetch_optional(
            format!(
                "SELECT t.id FROM kinds t JOIN users u ON u.id=t.user_id AND u.is_active=TRUE
                 WHERE t.id=? AND t.user_id=? AND t.user_id>0 AND t.kind='Team'
                   AND t.is_active=TRUE AND t.namespace NOT LIKE 'projects/%' {lock}"
            ),
            (team_id, owner),
        )
        .await?;
    Ok(team.is_some())
}

#[brz_http_server::get("/api/v1/collaboration-agents/:team_id/access")]
async fn list_access(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    team_id: i64,
    query: Query<ListQuery>,
) -> Result<Grants, FastApiError> {
    state
        .mysql
        .with_transaction(async |tx| {
            if !owns_agent(tx, team_id, user.id, false).await? {
                return Ok(Err(FastApiError::not_found("Agent not found")));
            }
            let request = match query.0.request(user.id) {
                Ok(request) => request,
                Err(error) => return Ok(Err(error)),
            };
            let mut page = read_grants(tx, team_id, user.id, request).await?;
            resource_grants::attach(tx, team_id, user.id, &mut page.items).await?;
            Ok(Ok(page))
        })
        .await
        .map_err(internal_error)?
}

async fn read_grants(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    owner: i32,
    request: GrantRequest,
) -> MysqlResult<Grants> {
    // Inactive users and groups remain revocable using the saved display snapshot.
    const COLUMNS: &str = "g.entity_type,g.entity_id,g.entity_display_name AS display_name,g.`role`,NULL AS device_id,NULL AS model_id";
    let scope = format!(
        "{APPROVED_GRANT} AND g.resource_id=? AND g.invited_by_user_id=?
         AND (({EVERYONE_RECIPIENT}) OR (g.entity_type IN ('user','namespace','project') AND CAST(g.entity_type AS BINARY) IN ('user','namespace','project')
         AND CAST(g.`role` AS BINARY) IN ('Developer','Maintainer')
         AND CAST(g.entity_id AS SIGNED) BETWEEN 1 AND IF(g.entity_type='project',9223372036854775807,2147483647)
         AND (g.entity_type<>'project' OR g.`role`='Developer')
         AND CAST(g.entity_id AS BINARY)=CAST(CAST(g.entity_id AS SIGNED) AS BINARY)
         AND (g.entity_type<>'user' OR g.entity_id<>CAST(g.invited_by_user_id AS BINARY))))"
    );
    match request {
        GrantRequest::Lookup(subjects) => {
            let items = tx
                .fetch_all(
                    format!(
                        "SELECT {COLUMNS} FROM {SUBJECTS} STRAIGHT_JOIN resource_members g
                    ON g.entity_type=c.entity_type AND g.entity_id=c.entity_id WHERE {scope}"
                    ),
                    (Json(subjects), team_id, owner),
                )
                .await?;
            Ok(Grants {
                items,
                next_cursor: BTreeMap::new(),
            })
        }
        GrantRequest::Page { role, after } => {
            let (kind, id) = after.as_ref().map_or(("", ""), |key| {
                (key.entity_type.as_str(), key.entity_id.as_str())
            });
            let rows = tx
                .fetch_all(
                    format!(
                        "SELECT /*+ INDEX(g uniq_resource_members_entity) */ {COLUMNS}
                    FROM resource_members g WHERE {scope}
                      AND (g.entity_type>? OR (g.entity_type=? AND g.entity_id>?))
                    ORDER BY g.entity_type,g.entity_id LIMIT {}",
                        SCAN_LIMIT + 1
                    ),
                    (team_id, owner, kind, kind, id),
                )
                .await?;
            Ok(grant_page(rows, role.as_deref()))
        }
    }
}

// Drive lookups from the requested subjects, preserving the resource member
// index's collation and canonical text identity during batch revocation.
const SUBJECTS: &str = "JSON_TABLE(?, '$[*]' COLUMNS(
    entity_type VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci PATH '$.entity_type',
    entity_id VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci PATH '$.entity_id',
    grant_role VARCHAR(20) PATH '$.role',
    display_name VARCHAR(100) PATH '$.display_name'
)) c";

async fn authorized_grants(
    tx: &mut impl MysqlTransaction,
    owner: i32,
    changes: &[&Change],
) -> MysqlResult<Vec<Grant>> {
    let member_id = owner.to_string();
    // Gate the lookup keys themselves. A separate type predicate still lets
    // InnoDB lock an unrelated group whose primary key equals a user ID.
    tx.fetch_all(
        format!(
            "SELECT c.entity_type,c.entity_id,c.grant_role AS `role`,NULL AS device_id,NULL AS model_id,
                    COALESCE(u.user_name,NULLIF(TRIM(n.display_name),''),n.name,'Everyone') AS display_name
             FROM {SUBJECTS}
             LEFT JOIN users u ON u.id=IF(c.entity_type='user',CAST(c.entity_id AS SIGNED),NULL)
                  AND u.is_active=TRUE
             LEFT JOIN namespace n ON n.id=IF(c.entity_type='namespace',CAST(c.entity_id AS SIGNED),NULL)
                  AND {ACTIVE_GROUP}
             LEFT JOIN resource_members m ON {GROUP_MEMBER}
                  AND m.resource_id=IF(n.owner_user_id<>?,n.id,NULL)
                  AND m.entity_id=? AND CAST(m.entity_id AS BINARY)=?
                  AND {GROUP_WRITER}
             WHERE c.entity_type='everyone' OR u.id IS NOT NULL OR n.owner_user_id=? OR m.id IS NOT NULL FOR SHARE OF u,n,m"
        ),
        (
            Json(changes),
            owner,
            member_id.as_str(),
            member_id.as_str(),
            owner,
        ),
    )
    .await
}

async fn approve(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    owner: i32,
    grants: Vec<Grant>,
) -> MysqlResult<()> {
    tx.execute(
        format!(
            "INSERT INTO resource_members
             (resource_type,resource_id,entity_type,entity_id,entity_display_name,user_id,
              `role`,status,invited_by_user_id,requested_at,created_at,updated_at)
             SELECT 'CollaborationAgent',?,c.entity_type,c.entity_id,c.display_name,
                    IF(c.entity_type='user',CAST(c.entity_id AS SIGNED),0),
                    c.grant_role,'approved',?,NOW(),NOW(),NOW()
             FROM {SUBJECTS}
             ON DUPLICATE KEY UPDATE `role`=c.grant_role,status='approved',
                entity_display_name=c.display_name,invited_by_user_id=?,updated_at=NOW()"
        ),
        (team_id, owner, Json(grants), owner),
    )
    .await?;
    Ok(())
}

#[brz_http_server::patch("/api/v1/collaboration-agents/:team_id/access")]
async fn update_access(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    team_id: i64,
    body: AccessPatch,
) -> Result<Response, FastApiError> {
    let owner = user.id;
    let batch = body.validate(owner);
    state
        .mysql
        .with_transaction(async |tx| {
            if !owns_agent(tx, team_id, owner, true).await? {
                return Ok(Err(FastApiError::not_found("Agent not found")));
            }
            let batch = match batch {
                Ok(batch) => batch,
                Err(error) => return Ok(Err(error)),
            };
            if !batch.grants.is_empty() {
                let mut grants = authorized_grants(tx, owner, &batch.grants).await?;
                grants.extend(resource_grants::projects(tx, owner, team_id, &batch.grants).await?);
                let offers = match resource_grants::offers(&batch.grants) {
                    Ok(offers) => offers,
                    Err(e) => return Ok(Err(e)),
                };
                if !resource_grants::available(tx, team_id, owner, &offers).await? {
                    return Ok(Err(FastApiError::not_found("Resource unavailable")));
                }
                if grants.len() != batch.grants.len() {
                    return Ok(Err(FastApiError::not_found("Grant target unavailable")));
                }
                resource_grants::clear_stale(tx, team_id, owner, &batch.grants).await?;
                approve(tx, team_id, owner, grants).await?;
                resource_grants::replace(tx, team_id, owner, &offers).await?;
            }
            if !batch.removals.is_empty() {
                tx.execute(
                    format!(
                        "DELETE g,r FROM {SUBJECTS} STRAIGHT_JOIN resource_members g
                         ON g.resource_type='CollaborationAgent' AND g.resource_id=?
                         AND g.entity_type=c.entity_type AND g.entity_id=c.entity_id
                         AND CAST(g.entity_type AS BINARY)=CAST(c.entity_type AS BINARY)
                         AND CAST(g.entity_id AS BINARY)=CAST(c.entity_id AS BINARY)
                         LEFT JOIN resource_members r ON {CHILDREN}
                         WHERE g.invited_by_user_id=?"
                    ),
                    (Json(&batch.removals), team_id, owner),
                )
                .await?;
            }
            if body.clear_developers {
                // Explicit switch to private scope. Promotions above already
                // have their new role and must survive the owner's bulk revoke.
                tx.execute(
                    format!("DELETE g,r FROM resource_members g LEFT JOIN resource_members r ON {CHILDREN}
                     WHERE g.resource_type='CollaborationAgent' AND g.resource_id=?
                       AND g.invited_by_user_id=? AND g.status='approved'
                       AND g.entity_type IN ('user','namespace','project','everyone') AND g.`role`='Developer'"),
                    (team_id, owner),
                )
                .await?;
            }
            Ok(Ok(()))
        })
        .await
        .map_err(internal_error)??;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

#[cfg(test)]
pub(crate) mod tests;
