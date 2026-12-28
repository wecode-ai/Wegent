// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The grant picker also runs before a Team exists. It only needs names
//! and identifiers, never the group roster or per-group member counts.
use super::authorization::{ACTIVE_GROUP, GROUP_MEMBER, GROUP_WRITER};
use super::{
    FastApiError, FromMysqlRow, Query, SCAN_LIMIT, SessionUser, internal_error, invalid_query,
};
use brz_mysql::MysqlService;
use serde::{Deserialize, Serialize};

const PAGE_SIZE: usize = 5;

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct GroupQuery {
    q: Option<String>,
    cursor: Option<String>,
}

impl GroupQuery {
    fn bounds(&self) -> Result<(i64, i64), FastApiError> {
        if self.q.as_deref().is_some_and(|q| q.chars().count() > 100) {
            return Err(invalid_query());
        }
        let Some(cursor) = &self.cursor else {
            return Ok((0, 0));
        };
        let (source, key) = cursor.split_once(':').ok_or_else(invalid_query)?;
        let id = key
            .parse::<i64>()
            .ok()
            .filter(|id| *id > 0 && id.to_string() == key)
            .ok_or_else(invalid_query)?;
        match source {
            "owner" => Ok((id, 0)),
            "member" => Ok((i64::MAX, id)),
            _ => Err(invalid_query()),
        }
    }
}

#[derive(FromMysqlRow)]
struct Candidate {
    cursor_key: String,
    entity_id: String,
    display_name: Option<String>,
}

#[derive(Serialize)]
struct GroupTarget {
    entity_type: &'static str,
    entity_id: String,
    display_name: String,
}

#[derive(Serialize)]
struct GroupPage {
    items: Vec<GroupTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

fn page(rows: Vec<Candidate>) -> GroupPage {
    let mut items = Vec::new();
    let mut after = None;
    for (index, row) in rows.into_iter().enumerate() {
        if index == SCAN_LIMIT || (items.len() == PAGE_SIZE && row.display_name.is_some()) {
            return GroupPage {
                items,
                next_cursor: after,
            };
        }
        after = Some(row.cursor_key);
        if let Some(display_name) = row.display_name {
            items.push(GroupTarget {
                entity_type: "namespace",
                entity_id: row.entity_id,
                display_name,
            });
        }
    }
    GroupPage {
        items,
        next_cursor: None,
    }
}

#[brz_http_server::get("/api/v1/collaboration-agents/access-groups")]
async fn access_groups(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    query: Query<GroupQuery>,
) -> Result<GroupPage, FastApiError> {
    let (owned, joined) = query.0.bounds()?;
    let term = query.0.q.as_deref().unwrap_or_default().trim();
    let uid = user.id.to_string();
    // Start each seek at the caller's owner or membership index. Apply the
    // name filter inside this bounded window, never across all namespaces.
    let limit = SCAN_LIMIT + 1;
    let rows: Vec<Candidate> = mysql.fetch_all(
        format!(
            "SELECT CONCAT(IF(c.source_id=0,'owner:','member:'),c.pos) AS cursor_key,
                    CAST(c.group_id AS CHAR) AS entity_id,
                    COALESCE(NULLIF(TRIM(n.display_name),''),n.name) AS display_name
             FROM (
               (SELECT 0 AS source_id, id AS pos, id AS group_id, TRUE AS eligible
                FROM namespace WHERE owner_user_id=? AND id>? ORDER BY id LIMIT {limit})
               UNION ALL
               (SELECT 1, m.id, m.resource_id, ({GROUP_MEMBER} AND {GROUP_WRITER} AND CAST(m.entity_id AS BINARY)=?)
                FROM resource_members m WHERE m.entity_type='user' AND m.entity_id=?
                  AND m.status='approved' AND m.resource_type='Namespace' AND m.id>?
                ORDER BY m.id LIMIT {limit})
             ) c LEFT JOIN namespace n ON n.id=c.group_id AND c.eligible AND {ACTIVE_GROUP}
                AND (c.source_id=0 OR n.owner_user_id<>?)
                AND (LOCATE(?,n.name)>0 OR LOCATE(?,n.display_name)>0)
             ORDER BY c.source_id,c.pos LIMIT {limit}"
        ),
        (user.id, owned, uid.as_str(), uid.as_str(), joined, user.id, term, term)
    ).await.map_err(internal_error)?;
    Ok(page(rows))
}

#[cfg(test)]
pub(super) async fn verify(state: &crate::AppState) -> anyhow::Result<()> {
    use super::tests::session;
    state.mysql.execute(
        "INSERT INTO namespace(id,name,display_name,owner_user_id,visibility,description,level,is_active) VALUES
         (81001,'pick-one','First',7,'private','','group',TRUE),
         (81002,'pick-two',NULL,7,'private','','group',TRUE),
         (81003,'pick-three',NULL,7,'private','','group',TRUE),
         (81004,'pick-four',NULL,7,'private','','group',TRUE),
         (81005,'pick-five',NULL,7,'private','','group',TRUE),
         (81006,'pick-six','Reviewers',8,'private','','group',TRUE),
         (81007,'pick-view',NULL,8,'private','','group',TRUE),
         (81008,'pick-org',NULL,7,'private','','organization',TRUE),
         (81009,'pick-off',NULL,7,'private','','group',FALSE)", ()
    ).await?;
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,invited_by_user_id,requested_at,created_at,updated_at) VALUES
         ('Namespace',81001,'user','7','Owner','approved',7,NOW(),NOW(),NOW()),
         ('Namespace',81006,'user','7','Developer','approved',8,NOW(),NOW(),NOW()),
         ('Namespace',81007,'user','7','Viewer','approved',8,NOW(),NOW(),NOW())", ()
    ).await?;
    let search = async |q: &str, cursor| {
        access_groups(
            &state.mysql,
            session(state, "qa-owner").await,
            Query(GroupQuery {
                q: Some(q.to_string()),
                cursor,
            }),
        )
        .await
        .unwrap()
    };
    let first = search("pick-", None).await;
    assert_eq!(first.items.len(), PAGE_SIZE);
    assert_eq!(first.items[0].display_name, "First");
    assert!(first.next_cursor.is_some());
    let second = search("pick-", first.next_cursor).await;
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].entity_type, "namespace");
    assert_eq!(second.items[0].entity_id, "81006");
    assert!(second.next_cursor.is_none());
    assert_eq!(search("Reviewers", None).await.items.len(), 1);
    state.mysql.execute(
        "UPDATE resource_members SET status='rejected' WHERE resource_type='Namespace' AND resource_id=81006", ()
    ).await?;
    assert!(search("Reviewers", None).await.items.is_empty());
    Ok(())
}

#[test]
fn sparse_group_search_can_resume_without_skipping_the_next_match() {
    let rows = (1..=SCAN_LIMIT + 1)
        .map(|id| Candidate {
            cursor_key: format!("member:{id}"),
            entity_id: id.to_string(),
            display_name: (id > SCAN_LIMIT).then(|| "Next".into()),
        })
        .collect();
    let first = page(rows);
    assert!(first.items.is_empty());
    let query = GroupQuery {
        cursor: first.next_cursor,
        ..Default::default()
    };
    assert_eq!(query.bounds().unwrap(), (i64::MAX, SCAN_LIMIT as i64));
    for cursor in ["owner:01", "workspace:7", "member:-1"] {
        assert!(
            GroupQuery {
                cursor: Some(cursor.into()),
                ..Default::default()
            }
            .bounds()
            .is_err()
        );
    }
}
