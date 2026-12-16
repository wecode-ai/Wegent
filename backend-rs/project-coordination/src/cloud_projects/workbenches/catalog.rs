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
const RELEASE:&str="JSON_OBJECT('id',r.id,'appId',CAST(r.app_id AS CHAR),'name',a.display_name,
 'version',r.version,'manifest',r.manifest,'granted',IFNULL(g.enabled,0),'owned',a.owner_user_id=?)";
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
        "SELECT id FROM project_workbench_installations WHERE project_id=? AND archived=?
         AND id=COALESCE(?,(SELECT default_id FROM project_workbench_preferences WHERE project_id=?)) LIMIT 1"
    } else {
        "SELECT id FROM project_workbench_installations WHERE project_id=? AND archived=?
         AND (position>? OR (position=? AND id>?)) ORDER BY position,id LIMIT 31"
    };
    let mut visible = "a.id IS NOT NULL AND r.id IS NOT NULL".to_string();
    if !manage || q.issue_id.is_some() || q.switcher == Some(1) {
        visible.push_str(
            " AND i.enabled=1 AND g.enabled=1 AND r.withdrawn=0 AND r.scan_status='passed'",
        );
    }
    if q.issue_id.is_some() {
        visible.push_str(" AND JSON_TYPE(r.manifest->'$.issuePanel')='OBJECT' AND JSON_CONTAINS(i.config->'$.approved',JSON_QUOTE('ui.issuePanel')) AND JSON_CONTAINS(i.config->'$.approved',JSON_QUOTE('issues.read'))");
    }
    format!("SELECT i.id COLLATE utf8mb4_unicode_ci AS boundary, i.position,
       CASE WHEN {visible} THEN JSON_OBJECT('id',i.id,'enabled',i.enabled AND IFNULL(g.enabled,0) AND NOT r.withdrawn,
 'archived',i.archived,'canRollback',IFNULL((previous.id IS NOT NULL AND previous.withdrawn=0 AND previous.scan_status='passed' AND COALESCE(previous.manifest->>'$.dataSchemaVersion','1')=COALESCE(r.manifest->>'$.dataSchemaVersion','1')),0),'revision',i.revision,'release',{RELEASE},'settings',i.config->'$.settings','approved',i.config->'$.approved',
 'name',i.config->>'$.name','default',p.default_id) END AS entry
 FROM ({window}) candidates STRAIGHT_JOIN project_workbench_installations i ON i.id=candidates.id
  LEFT JOIN project_workbench_releases r ON r.id=i.release_id
 LEFT JOIN project_workbench_releases previous ON previous.id=i.previous_release_id
 LEFT JOIN smart_apps a ON a.id=i.app_id
 LEFT JOIN project_workbench_grants g ON g.project_id=i.project_id AND g.app_id=i.app_id
 LEFT JOIN project_workbench_preferences p ON p.project_id=i.project_id
 ORDER BY i.position,i.id")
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

// Select the union of the author's apps and active project grants first. A
// desktop-only identity still advances the cursor. Only expand bounded version
// keys here; load manifests after the final LIMIT, including for prolific apps.
const MARKET:&str="WITH apps AS (
    (SELECT id FROM smart_apps WHERE owner_user_id=? AND id>=? ORDER BY id LIMIT 32)
    UNION
    (SELECT app_id FROM project_workbench_grants WHERE project_id=? AND enabled=1 AND app_id>=? ORDER BY app_id LIMIT 32)
), candidates AS (
    (SELECT r.app_id,r.version FROM apps JOIN project_workbench_releases r ON r.app_id=apps.id
        WHERE r.app_id=? AND r.withdrawn=0 AND r.version>? ORDER BY r.version LIMIT 31)
    UNION ALL
    (SELECT apps.id, fresh.version FROM apps
        LEFT JOIN LATERAL (
            SELECT version FROM project_workbench_releases WHERE app_id=apps.id AND withdrawn=0 ORDER BY version LIMIT 31
        ) fresh ON TRUE WHERE apps.id>?)
    ORDER BY app_id,version LIMIT 31
)";

async fn market_rows(
    state: &ProjectState,
    user: i32,
    project: Option<i64>,
    token: Option<&str>,
) -> Api<Vec<MarketRow>> {
    let (app, version) = after(token)?;
    let release = if project.is_none() {
        format!(
            "JSON_SET({RELEASE},'$.scanStatus',r.scan_status,'$.scanReport',JSON_REMOVE(r.scan_report,'$.files'))"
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
    let sql=format!("{MARKET}
      SELECT a.id AS app_id,a.display_name AS name,CASE WHEN r.id IS NOT NULL AND r.scan_status='passed' THEN {release} END AS item
      FROM candidates c STRAIGHT_JOIN smart_apps a ON a.id=c.app_id
      {publisher}
      LEFT JOIN project_workbench_releases r ON r.app_id=c.app_id AND r.version=c.version
      LEFT JOIN project_workbench_grants g ON g.app_id=a.id AND g.project_id=?
      ORDER BY c.app_id,c.version");
    state
        .mysql
        .fetch_all(
            sql,
            (user, app, project, app, app, version, app, user, project),
        )
        .await
        .map_err(db)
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
        "SELECT i.app_id AS app_id,a.display_name AS name,
            CASE WHEN r.id IS NOT NULL AND r.scan_status='passed' THEN {RELEASE} END AS item
         FROM project_workbench_installations i
         JOIN project_workbench_grants g ON g.project_id=i.project_id AND g.app_id=i.app_id AND g.enabled=1
         JOIN smart_apps a ON a.id=i.app_id
         JOIN project_workbench_releases r ON r.app_id=i.app_id AND r.withdrawn=0 AND r.version>?
         WHERE i.id=? AND i.project_id=? AND i.archived=0 ORDER BY r.version LIMIT 31"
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
        market_rows(state, m.user, Some(m.project), token).await?
    };
    Ok(market_page(rows, false))
}
pub(super) async fn listing(state: &ProjectState, m: &Member, q: &Query) -> Api<Value> {
    let mut default = Value::Null;
    let mut apps = Vec::new();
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
        apps.push(v);
    }
    let (catalog, next_catalog) = releases(state, m, q).await?;
    let invitation = if m.manage() && q.includes_catalog() && q.upgrade_id.is_none() {
        Some(management::invitation(&state.jwt_key, m.project)?)
    } else {
        None
    };
    Ok(
        json!({"invitationRef":invitation,"defaultInstallationId":default,"installations":apps,
       "catalog":catalog,"canManage":m.manage(),"nextCursor":next,"nextCatalogCursor":next_catalog}),
    )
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
    let rows = market_rows(state, user.0.id, None, query.cursor.as_deref()).await?;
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
