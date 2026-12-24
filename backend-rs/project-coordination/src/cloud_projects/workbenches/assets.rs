use super::*;

pub(super) const MAX_FILES: usize = 512;
pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;

pub(super) fn mime(path: &str) -> Option<&'static str> {
    if !path.starts_with("dist/")
        || path.len() > 255
        || path.split('/').count() > 4
        || path.split('/').any(|p| {
            p.is_empty()
                || p.starts_with('.')
                || !p
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return None;
    }
    Some(match path.rsplit_once('.')?.1 {
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        _ => return None,
    })
}

// Both preview and live requests select the authorized release first. The
// (parent_id, resource_type) index bounds the read to one scanned build.
pub(super) const RELEASE: &str = "r.id AS release_id,
    r.metadata->>'$.manifest.entry' COLLATE utf8mb4_unicode_ci AS entry_path,
    CAST(r.metadata->>'$.report.fileCount' AS SIGNED) AS file_count";
pub(super) const FILES: &str = "SELECT s.entry_path, s.file_count,
    a.relative_path COLLATE utf8mb4_unicode_ci AS path,
    a.metadata->>'$.content' COLLATE utf8mb4_unicode_ci AS content
    FROM active_release s JOIN loop_items a
    ON a.parent_id=s.release_id AND a.resource_type='wb_asset'";

#[derive(FromMysqlRow)]
pub(super) struct File {
    entry_path: String,
    file_count: i64,
    path: String,
    content: String,
}

pub(super) fn bundle(rows: Vec<File>) -> Api<Value> {
    let first = rows.first().ok_or_else(missing)?;
    if rows.len() > MAX_FILES || first.file_count != rows.len() as i64 {
        return Err(missing());
    }
    let entry = first.entry_path.clone();
    let mut files = serde_json::Map::with_capacity(rows.len());
    let mut size = 0;
    for file in rows {
        size += file.content.len();
        if size > MAX_BYTES
            || mime(&file.path).is_none()
            || files
                .insert(file.path, Value::String(file.content))
                .is_some()
        {
            return Err(missing());
        }
    }
    if !entry.ends_with(".html") || !files.contains_key(&entry) {
        return Err(missing());
    }
    let mut result = json!({"entry":entry});
    result["files"] = Value::Object(files);
    Ok(result)
}

// Read the live revision and the caller's current direct/inherited membership
// in the same snapshot as the package. No anonymous asset URL is issued.
fn asset_query() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(||{
        let access=include_str!("../collaboration_access.sql")
          .replace("{columns}", "loop_items.id")
          .replace("{parent_filter}"," AND resource_id=(SELECT project_id FROM active_release)")
          .replace("{membership_filter}"," AND ((resource_type='CloudProject' AND resource_id=(SELECT project_id FROM active_release)) OR (resource_type='Workspace' AND resource_id IN (SELECT workspace_id FROM parents)))")
          .replace("{candidate_filter}"," AND loop_items.id=(SELECT CAST(project_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin FROM active_release)")
          .replace("'{user_id}'","(SELECT CAST(user_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci FROM active_release)")
          .replace("{user_id}","(SELECT user_id FROM active_release)")
          .replace("{project_filter}","AND (access.direct_priority IS NOT NULL OR access.inherited_priority IS NOT NULL)")
          .replace("{workspace_filter}","");
        format!("WITH active_release AS (
          SELECT CAST(i.parent_id AS SIGNED) AS project_id, s.user_id, {RELEASE} {LIVE}
          WHERE s.id=? AND s.user_id=? AND r.metadata->>'$.report.digest'=r.sha256
        ) {FILES} WHERE EXISTS ({access}) LIMIT {}", MAX_FILES + 1)
    })
}

pub(super) async fn live(state: &ProjectState, session: &str, user: i32) -> Api<Value> {
    let rows = state
        .mysql
        .fetch_all(asset_query(), (session, user))
        .await
        .map_err(db)?;
    bundle(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_complete_scanned_packages_with_their_entry_can_launch() {
        let file = |path: &str| File {
            entry_path: "dist/app.html".into(),
            file_count: 2,
            path: path.into(),
            content: "YQ==".into(),
        };
        let html = || file("dist/app.html");
        let js = || file("dist/main.js");
        assert!(bundle(vec![]).is_err());
        assert!(bundle(vec![html()]).is_err());
        assert!(bundle(vec![html(), html()]).is_err());
        assert!(bundle(vec![js(), file("dist/alt.html")]).is_err());
        assert!(bundle(vec![html(), file("dist/../escape.js")]).is_err());
        assert_eq!(
            bundle(vec![html(), js()]).unwrap(),
            json!({
                "entry":"dist/app.html", "files":{"dist/app.html":"YQ==","dist/main.js":"YQ=="}
            })
        );
    }

    #[test]
    fn reject_traversal_and_unsafe_paths() {
        for bad in [
            "index.html",
            "dist/../x.js",
            "dist/'x.js",
            "dist/x%2fy.js",
            "dist/a.exe",
            "dist//x.js",
        ] {
            assert!(mime(bad).is_none());
        }
        assert!(mime("dist/assets/app-1.js").is_some());
    }
}
