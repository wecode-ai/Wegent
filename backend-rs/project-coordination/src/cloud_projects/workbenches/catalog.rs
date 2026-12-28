use super::*;
use operations::cursor;

#[derive(serde::Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Query {
    summary: Option<i32>,
    installed_only: Option<i32>,
    catalog_only: Option<i32>,
    upgrade_id: Option<String>,
    issue_id: Option<String>,
    archived: Option<i32>,
    installation_id: Option<String>,
    cursor: Option<String>,
    catalog_cursor: Option<String>,
    switcher: Option<i32>,
}
impl Query {
    pub(super) fn installed() -> Self {
        Self {
            installed_only: Some(1),
            ..Self::default()
        }
    }

    fn includes_catalog(&self) -> bool {
        self.installed_only != Some(1)
            && self.issue_id.is_none()
            && self.summary != Some(1)
            && self.switcher != Some(1)
            && self.archived != Some(1)
    }

    fn only_catalog(&self) -> bool {
        self.catalog_only == Some(1) || self.upgrade_id.is_some()
    }
}
const PAGE: usize = 30;
const RELEASE:&str="JSON_OBJECT('id',r.id,'appId',r.metadata->>'$.app','name',a.display_name,
 'version',r.name,'manifest',r.metadata->'$.manifest','granted',IFNULL(g.status='enabled',0),'owned',a.owner_user_id=?)";
#[brz_http_server::get("/api/v1/cloud-projects/:project_id/workbenches", group = project_coordination)]
async fn read_workbenches(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<Query>,
) -> Result<Value, FastApiError> {
    if !enabled() {
        return Ok(
            json!({"disabled":true,"defaultInstallationId":null,"installations":[],"catalog":[],"canManage":false}),
        );
    }
    let m = member(state, parse_project_id(project_id)?, user.0.id).await?;
    if let Some(issue) = query.issue_id.as_deref() {
        if issue.is_empty()
            || issue.len() > 64
            || query.archived == Some(1)
            || query.summary == Some(1)
        {
            return Err(invalid());
        }
        operations::require_issue(state, &user, m.project, issue, false).await?;
    }
    listing(state, &m, &query).await
}
fn after(cursor: Option<&str>) -> Api<(i64, &str)> {
    let Some(s) = cursor else { return Ok((0, "")) };
    let (n, id) = s.split_once(':').ok_or_else(invalid)?;
    if id.len() > 64 {
        return Err(invalid());
    }
    Ok((n.parse().map_err(|_| invalid())?, id))
}
#[derive(FromMysqlRow)]
struct Candidate {
    boundary: String,
    position: i64,
    entry: Option<Json<Value>>,
}

fn installation_query(q: &Query, manage: bool) -> String {
    // Materialize only the indexed keys before joining manifests or testing grants.
    // A hidden candidate contributes an encrypted boundary, never its payload.
    let window = if q.summary == Some(1) {
        "SELECT id FROM loop_items WHERE parent_id=CONCAT(?) AND resource_type=IF(?,'wb_archive','wb_install')
         AND id=COALESCE(?,(SELECT name FROM loop_items WHERE resource_type='wb_preference' AND storage_prefix=CONCAT('wb:p:',?))) LIMIT 1"
    } else {
        "SELECT id FROM loop_items FORCE INDEX(idx_loop_items_parent_type) WHERE parent_id=CONCAT(?) AND resource_type=IF(?,'wb_archive','wb_install')
         AND (sort_order>? OR (sort_order=? AND id>?)) ORDER BY sort_order,id LIMIT 31"
    };
    let mut visible = "a.id IS NOT NULL AND r.id IS NOT NULL".to_string();
    if !manage || q.issue_id.is_some() || q.switcher == Some(1) {
        visible.push_str(" AND i.status='enabled' AND g.status='enabled' AND r.status='passed'");
    }
    if q.issue_id.is_some() {
        visible.push_str(" AND JSON_TYPE(r.metadata->'$.manifest.issuePanel')='OBJECT' AND JSON_CONTAINS(i.metadata->'$.config.approved',JSON_QUOTE('ui.issuePanel')) AND JSON_CONTAINS(i.metadata->'$.config.approved',JSON_QUOTE('issues.read'))");
    }
    format!(
        "SELECT i.id COLLATE utf8mb4_unicode_ci AS boundary,CAST(i.sort_order AS SIGNED) AS position,
           CASE WHEN {visible} THEN JSON_OBJECT(
             'id',i.id,'enabled',i.status='enabled' AND IFNULL(g.status='enabled',0) AND r.status='passed',
             'archived',i.resource_type='wb_archive',
             'canRollback',IFNULL(previous.status='passed' AND
               COALESCE(previous.metadata->>'$.manifest.dataSchemaVersion','1')
                =COALESCE(r.metadata->>'$.manifest.dataSchemaVersion','1'),0),
             'revision',i.version,'release',{RELEASE},'settings',i.metadata->'$.config.settings',
             'approved',i.metadata->'$.config.approved','name',i.metadata->>'$.config.name','default',NULLIF(p.name,'')
           ) END AS entry
         FROM ({window}) candidates STRAIGHT_JOIN loop_items i ON i.id=candidates.id
         LEFT JOIN loop_items r ON r.resource_type='wb_release' AND r.id=i.path
         LEFT JOIN loop_items previous ON previous.resource_type='wb_release' AND previous.id=i.metadata->>'$.previousRelease'
         LEFT JOIN smart_apps a ON a.id=CAST(i.metadata->>'$.app' AS SIGNED)
         LEFT JOIN loop_items g ON g.resource_type='wb_grant'
            AND g.storage_prefix=CONCAT('wb:g:',i.parent_id,':',i.metadata->>'$.app')
         LEFT JOIN loop_items p ON p.resource_type='wb_preference' AND p.storage_prefix=CONCAT('wb:p:',i.parent_id)
         ORDER BY i.sort_order,i.id"
    )
}

fn installation_page(
    mut rows: Vec<Candidate>,
    key: &aes_gcm::Aes256Gcm,
) -> Api<(Vec<Value>, Option<String>)> {
    let next = if rows.len() > PAGE {
        rows.truncate(PAGE);
        let row = &rows[PAGE - 1];
        Some(cursor::seal(
            key,
            &format!("{}:{}", row.position, row.boundary),
        )?)
    } else {
        None
    };
    Ok((
        rows.into_iter()
            .filter_map(|r| r.entry.map(|v| v.0))
            .collect(),
        next,
    ))
}

async fn installations(
    state: &ProjectState,
    m: &Member,
    q: &Query,
) -> Api<(Vec<Value>, Option<String>)> {
    let archived = q.archived == Some(1);
    if archived && !m.manage() {
        return Err(denied());
    }
    let key = cursor::cipher(
        b"project-workbench-installation-page/",
        &state.jwt_key,
        m.project,
        m.user,
    )?;
    let sql = installation_query(q, m.manage());
    let rows = if q.summary == Some(1) {
        state
            .mysql
            .fetch_all(
                sql,
                (
                    m.user,
                    m.project,
                    archived,
                    q.installation_id.as_deref(),
                    m.project,
                ),
            )
            .await
    } else {
        let token = q.cursor.as_deref().unwrap_or_default();
        if token.len() > 256 {
            return Err(invalid());
        }
        let decoded = cursor::open(&key, token)?;
        let (pos, id) = after((!decoded.is_empty()).then_some(decoded.as_str()))?;
        state
            .mysql
            .fetch_all(sql, (m.user, m.project, archived, pos, pos, id))
            .await
    }
    .map_err(db)?;
    installation_page(rows, &key)
}
#[derive(FromMysqlRow)]
struct MarketRow {
    app_id: i64,
    name: String,
    item: Option<Json<Value>>,
}

// Page author identities by the existing (owner_user_id, name) key first,
// then project grants. Negative cursor IDs distinguish the grant phase.
#[derive(FromMysqlRow)]
struct Identity {
    app_id: i64,
    duplicate: i64,
}

const IDENTITIES: &str =
    "SELECT apps.app_id,CAST(apps.phase=1 AND owner.owner_user_id=? AS SIGNED) AS duplicate FROM (
    (SELECT id AS app_id,0 AS phase,name COLLATE utf8mb4_unicode_ci AS boundary
       FROM smart_apps WHERE owner_user_id=? AND ?>=0
       AND name>=COALESCE((SELECT name FROM smart_apps WHERE id=? AND owner_user_id=?),'')
       ORDER BY name LIMIT 32)
    UNION ALL
    (SELECT -CAST(name AS SIGNED),1,path COLLATE utf8mb4_unicode_ci
       FROM loop_items FORCE INDEX(idx_loop_items_project_path)
       WHERE cloud_project_id <=> DEFAULT(cloud_project_id) AND resource_type='wb_grant'
       AND path>=CONCAT('wb:g:',?,':',LPAD(?,20,'0')) AND path<CONCAT('wb:g:',?,':Z')
       ORDER BY path LIMIT 32)
    ) apps JOIN smart_apps owner ON owner.id=ABS(apps.app_id) ORDER BY phase,boundary LIMIT 32";

// MySQL cannot seek a correlated LATERAL path range. Batch constant ranges
// in one statement and join only the final page to the release manifests.
// Interpolate only typed database integers. Bind the user's cursor once.
fn version_window(identities: &[Identity], cursor: i64) -> String {
    identities.iter().enumerate().map(|(rank, row)| {
        let signed_id = row.app_id;
        let app = signed_id.unsigned_abs();
        if row.duplicate != 0 {
            return format!("SELECT {rank} AS seq,{signed_id} AS boundary,{app} AS app_id,NULL AS id,NULL AS path");
        }
        let lower = if signed_id == cursor {
            format!("CONCAT('wb:r:{app}:',HEX(?))")
        } else {
            format!("'wb:r:{app}:'")
        };
        let source = format!("(SELECT id,path FROM loop_items FORCE INDEX(idx_loop_items_project_path)
            WHERE cloud_project_id <=> DEFAULT(cloud_project_id) AND resource_type='wb_release'
              AND path>{lower} AND path<'wb:r:{app}:Z' ORDER BY path LIMIT 31) v");
        let join = if signed_id == cursor { "JOIN" } else { "LEFT JOIN" };
        format!("SELECT {rank} AS seq,{signed_id} AS boundary,{app} AS app_id,v.id,v.path
            FROM (SELECT 1) seed {join} {source} ON TRUE")
    }).collect::<Vec<_>>().join(" UNION ALL ")
}

async fn market_rows(
    mysql: &brz_mysql::MysqlService,
    user: i32,
    project: Option<i64>,
    token: Option<&str>,
) -> Api<Vec<MarketRow>> {
    let (app, version) = after(token)?;
    if app < 0 && project.is_none() {
        return Err(invalid());
    }
    let mut identities: Vec<Identity> = mysql
        .fetch_all(
            IDENTITIES,
            (
                user,
                user,
                app,
                app,
                user,
                project,
                app.saturating_neg().max(0),
                project,
            ),
        )
        .await
        .map_err(db)?;
    identities.retain(|row| row.app_id != app || row.duplicate == 0);
    if identities.is_empty() {
        return Ok(Vec::new());
    }
    let resumes = identities.iter().any(|row| row.app_id == app);
    let window = version_window(&identities, app);
    let release = if project.is_none() {
        format!(
            "JSON_SET({RELEASE},'$.scanStatus',r.status,'$.scanReport',JSON_REMOVE(r.metadata->'$.report','$.files'))"
        )
    } else {
        // Only public marketplace descriptions may accompany a separate project grant.
        format!(
            "JSON_SET({RELEASE},'$.publisher',IF(a.owner_user_id=0,'Wegent',u.user_name),
             '$.summary',IF(a.status='published' AND a.visibility='public',a.summary,''))"
        )
    };
    let publisher = if project.is_some() {
        "LEFT JOIN users u ON u.id=a.owner_user_id"
    } else {
        ""
    };
    // Recheck both authorization sources after the identity read. An owner
    // grant is a sparse boundary, never a second copy of an owned release.
    let sql = format!("WITH candidates AS (
        SELECT * FROM ({window}) versions ORDER BY seq,path LIMIT 31
      )
      SELECT CAST(c.boundary AS SIGNED) AS app_id,a.display_name AS name,
        CASE WHEN r.status='passed' AND
          IF(c.boundary>0,a.owner_user_id=?,a.owner_user_id<>? AND g.status='enabled')
          THEN {release} END AS item
      FROM candidates c STRAIGHT_JOIN smart_apps a ON a.id=c.app_id
      {publisher}
      LEFT JOIN loop_items r ON r.resource_type='wb_release' AND r.id=c.id
      LEFT JOIN loop_items g ON g.resource_type='wb_grant' AND g.storage_prefix=CONCAT('wb:g:',?,':',a.id)
      ORDER BY c.seq,c.path");
    if resumes {
        mysql
            .fetch_all(sql, (version, user, user, user, project))
            .await
            .map_err(db)
    } else {
        mysql
            .fetch_all(sql, (user, user, user, project))
            .await
            .map_err(db)
    }
}

// Keep the installation and grant as constant key lookups. A lateral subquery
// makes MySQL scan all versions to advance past a deep cursor.
async fn upgrade_rows(
    state: &ProjectState,
    m: &Member,
    installation: &str,
    token: Option<&str>,
) -> Api<Vec<MarketRow>> {
    if installation.is_empty() || installation.len() > 64 {
        return Err(invalid());
    }
    let (app, version) = after(token)?;
    let sql = format!(
        "SELECT CAST(i.metadata->>'$.app' AS SIGNED) AS app_id,a.display_name AS name,
            CASE WHEN r.id IS NOT NULL AND r.status='passed' THEN {RELEASE} END AS item
         FROM loop_items i
         JOIN loop_items g ON g.resource_type='wb_grant' AND g.storage_prefix=CONCAT('wb:g:',i.parent_id,':',i.metadata->>'$.app') AND g.status='enabled'
         JOIN smart_apps a ON a.id=CAST(i.metadata->>'$.app' AS SIGNED)
         JOIN loop_items r FORCE INDEX(idx_loop_items_project_path) ON r.resource_type='wb_release' AND r.cloud_project_id <=> DEFAULT(r.cloud_project_id)
           AND r.path>CONCAT('wb:r:',i.metadata->>'$.app',':',HEX(?))
           AND r.path<CONCAT('wb:r:',i.metadata->>'$.app',':','Z')
         WHERE i.id=? AND CAST(i.parent_id AS SIGNED)=? AND i.resource_type='wb_install' ORDER BY r.path LIMIT 31"
    );
    let rows: Vec<MarketRow> = state
        .mysql
        .fetch_all(sql, (m.user, version, installation, m.project))
        .await
        .map_err(db)?;
    let first = rows.first().ok_or_else(missing)?;
    if token.is_some() && first.app_id != app {
        return Err(invalid());
    }
    Ok(rows)
}

async fn releases(
    state: &ProjectState,
    m: &Member,
    q: &Query,
) -> Api<(Vec<Value>, Option<String>)> {
    if !m.manage() || !q.includes_catalog() {
        return Ok((Vec::new(), None));
    }
    let token = q.catalog_cursor.as_deref();
    let rows = if let Some(id) = &q.upgrade_id {
        upgrade_rows(state, m, id, token).await?
    } else {
        market_rows(&state.mysql, m.user, Some(m.project), token).await?
    };
    Ok(market_page(rows, false))
}
pub(super) async fn listing(state: &ProjectState, m: &Member, q: &Query) -> Api<Value> {
    let mut default = Value::Null;
    let mut apps = Vec::new();
    let mut has_feed = false;
    let (rows, next) = if q.only_catalog() {
        if !m.manage() {
            return Err(denied());
        }
        if !q.includes_catalog() {
            return Err(invalid());
        }
        (Vec::new(), None)
    } else {
        installations(state, m, q).await?
    };
    for mut v in rows {
        default = v["default"].take();
        for field in ["enabled", "canRollback", "archived"] {
            v[field] = json!(is_true(&v[field]));
        }
        v.as_object_mut().ok_or_else(invalid)?.remove("default");
        normalize_release(&mut v["release"]);
        has_feed |= v["release"]["manifest"]["projectFeed"].is_string();
        apps.push(v);
    }
    let (catalog, next_catalog) = releases(state, m, q).await?;
    let invitation = if m.manage() && q.includes_catalog() && q.upgrade_id.is_none() {
        Some(management::invitation(&state.jwt_key, m.project)?)
    } else {
        None
    };
    let mut listing = json!({
        "invitationRef":invitation,"defaultInstallationId":default,"installations":apps,
        "catalog":catalog,"canManage":m.manage(),"nextCursor":next,"nextCatalogCursor":next_catalog
    });
    if has_feed && m.manage() {
        listing["modelGatewayConfigured"] = json!(operations::inference_configured());
    }
    Ok(listing)
}

#[derive(serde::Deserialize)]
struct AuthorPage {
    cursor: Option<String>,
}

#[brz_http_server::get("/api/v1/smart-apps/project-releases",group=project_coordination)]
async fn project_releases(
    #[inject(state)] state: &ProjectState,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<AuthorPage>,
) -> Result<Value, FastApiError> {
    let rows = market_rows(&state.mysql, user.0.id, None, query.cursor.as_deref()).await?;
    let (items, next) = market_page(rows, true);
    Ok(json!({"items":items,"nextCursor":next}))
}

fn market_page(mut rows: Vec<MarketRow>, author: bool) -> (Vec<Value>, Option<String>) {
    let next = if rows.len() > PAGE {
        rows.truncate(PAGE);
        let last = &rows[PAGE - 1];
        let version = last
            .item
            .as_ref()
            .and_then(|v| v.0["version"].as_str())
            .unwrap_or_default();
        Some(format!("{}:{version}", last.app_id))
    } else {
        None
    };
    let items = rows
        .into_iter()
        .filter_map(|row| {
            let release = row.item.map(|Json(mut value)| {
                normalize_release(&mut value);
                value
            });
            if author {
                Some(json!({"appId":row.app_id.to_string(),"name":row.name,"release":release}))
            } else {
                release
            }
        })
        .collect();
    (items, next)
}
#[cfg(test)]
mod mysql_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sparse_installations_resume_after_hidden_boundary_without_skipping_lookahead() {
        let key = cursor::cipher(b"test/", "secret", 1, 2).unwrap();
        let rows = (1..=31)
            .map(|pos| Candidate {
                boundary: format!("private-{pos}"),
                position: pos,
                entry: (pos == 31).then(|| Json(json!({"enabled":true}))),
            })
            .collect();
        let (items, next) = installation_page(rows, &key).unwrap();
        assert!(items.is_empty());
        let token = next.unwrap();
        assert_eq!(cursor::open(&key, &token).unwrap(), "30:private-30");
        assert!(cursor::open(&cursor::cipher(b"other/", "secret", 1, 2).unwrap(), &token).is_err());
        assert!(installation_page(vec![], &key).unwrap().1.is_none());
    }
    #[test]
    fn scope_flags_separate_versions_from_installations() {
        let upgrade: Query = serde_json::from_value(json!({"upgradeId":"instance"})).unwrap();
        assert!(upgrade.only_catalog() && upgrade.includes_catalog());
        let archived: Query = serde_json::from_value(json!({"archived":1})).unwrap();
        assert!(!archived.includes_catalog());
        assert!(!Query::installed().includes_catalog());
        let catalog: Query = serde_json::from_value(json!({"catalogOnly":1})).unwrap();
        assert!(catalog.only_catalog() && catalog.includes_catalog());
        let all = Query::default();
        assert!(!all.only_catalog() && all.includes_catalog());
    }
    #[test]
    fn author_page_keeps_desktop_only_identities_and_resumes_past_them() {
        let rows = || {
            (1..=31)
                .map(|id| MarketRow {
                    app_id: id,
                    name: "desktop".to_owned(),
                    item: None,
                })
                .collect()
        };
        let (catalog, resume) = market_page(rows(), false);
        assert!(catalog.is_empty());
        assert_eq!(after(resume.as_deref()).unwrap(), (30, ""));
        let (items, next) = market_page(rows(), true);
        let response = json!({"items":items,"nextCursor":next});
        assert_eq!(response["items"].as_array().unwrap().len(), PAGE);
        assert_eq!(response["items"][29]["appId"], "30");
        assert_eq!(response["items"][29]["release"], Value::Null);
        assert_eq!(after(response["nextCursor"].as_str()).unwrap(), (30, ""));
    }
}
