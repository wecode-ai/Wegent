use super::*;
use brz_http_server::{Binary, HttpResponse};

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
pub(super) fn origin(ticket: &str) -> Api<String> {
    let template = std::env::var("WEGENT_WORKBENCH_ASSET_ORIGIN").map_err(|_| missing())?;
    let label = format!("wb-{:x}", Sha256::digest(ticket));
    let label = &label[..43];
    let url = url::Url::parse(&template.replace("{instance}", label)).map_err(|_| invalid())?;
    let domain = url.domain().ok_or_else(invalid)?;
    if !domain.starts_with(&format!("{label}."))
        || !(url.scheme() == "https" || (domain.ends_with(".localhost") && url.scheme() == "http"))
    {
        return Err(invalid());
    }
    Ok(url.origin().ascii_serialization())
}
#[derive(FromMysqlRow)]
pub(super) struct File {
    pub(super) content: Vec<u8>,
}
// Resolve the ticket and reuse the project's direct/inherited membership policy in
// one snapshot. No app data, grant, or user permission survives a request.
fn asset_query() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(||{
        let access=include_str!("../collaboration_access.sql")
          .replace("{columns}", "loop_items.id")
          .replace("{parent_filter}"," AND resource_id=(SELECT project_id FROM active_session)")
          .replace("{membership_filter}"," AND ((resource_type='CloudProject' AND resource_id=(SELECT project_id FROM active_session)) OR (resource_type='Workspace' AND resource_id IN (SELECT workspace_id FROM parents)))")
          .replace("{candidate_filter}"," AND loop_items.id=(SELECT CAST(project_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin FROM active_session)")
          .replace("'{user_id}'","(SELECT CAST(user_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci FROM active_session)")
          .replace("{user_id}","(SELECT user_id FROM active_session)")
          .replace("{project_filter}","AND (access.direct_priority IS NOT NULL OR access.inherited_priority IS NOT NULL)")
          .replace("{workspace_filter}","");
        format!("WITH active_session AS (
          SELECT CAST(i.parent_id AS SIGNED) AS project_id,i.path AS release_id,s.user_id {}
          WHERE s.storage_prefix=CONCAT('wb:t:',?)
        ) SELECT FROM_BASE64(a.metadata->>'$.content') AS content FROM active_session s JOIN loop_items a
          ON a.resource_type='wb_asset' AND a.storage_prefix=CONCAT('wb:f:',s.release_id,':',SHA2(?,256)) WHERE EXISTS ({access})",LIVE)
    })
}
async fn asset(
    state: &ProjectState,
    host: Option<&str>,
    ticket: &str,
    path: &str,
    preview: bool,
) -> Result<HttpResponse<Binary>, FastApiError> {
    if !enabled() {
        return Err(missing());
    }
    let mime = mime(path).ok_or_else(missing)?;
    let domain = origin(ticket)?;
    if host != domain.split_once("://").map(|(_, d)| d) {
        return Err(missing());
    }
    let content = if preview {
        preview::load(state, ticket, path).await?
    } else {
        let f: File = state
            .mysql
            .fetch_optional(asset_query(), (ticket, path))
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
        f.content
    };
    let mut response = HttpResponse::new(Binary::new(content));
    for (name, value) in [
        ("content-type", mime),
        ("x-content-type-options", "nosniff"),
        ("cache-control", "private, no-store"),
        ("referrer-policy", "no-referrer"),
        (
            "content-security-policy",
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; sandbox allow-scripts allow-same-origin",
        ),
    ] {
        response = response.header(name, value).map_err(|_| invalid())?;
    }
    Ok(response)
}
#[brz_http_server::get("/api/v1/workbench-assets/:ticket/:filename",group=project_coordination,access=public)]
async fn root_file(
    #[inject(state)] state: &ProjectState,
    #[header("host")] host: Option<&str>,
    ticket: &str,
    filename: &str,
) -> Result<HttpResponse<Binary>, FastApiError> {
    asset(state, host, ticket, filename, false).await
}
#[brz_http_server::get("/api/v1/workbench-assets/:ticket/:folder/:filename",group=project_coordination,access=public)]
async fn top_file(
    #[inject(state)] state: &ProjectState,
    #[header("host")] host: Option<&str>,
    ticket: &str,
    folder: &str,
    filename: &str,
) -> Result<HttpResponse<Binary>, FastApiError> {
    asset(state, host, ticket, &format!("{folder}/{filename}"), false).await
}
#[brz_http_server::get("/api/v1/workbench-assets/:ticket/:folder/:subfolder/:filename",group=project_coordination,access=public)]
async fn nested_file(
    #[inject(state)] state: &ProjectState,
    #[header("host")] host: Option<&str>,
    ticket: &str,
    folder: &str,
    subfolder: &str,
    filename: &str,
) -> Result<HttpResponse<Binary>, FastApiError> {
    asset(
        state,
        host,
        ticket,
        &format!("{folder}/{subfolder}/{filename}"),
        false,
    )
    .await
}
#[brz_http_server::get("/api/v1/workbench-assets/:ticket/:folder/:subfolder/:nested/:filename",group=project_coordination,access=public)]
async fn deep_file(
    #[inject(state)] state: &ProjectState,
    #[header("host")] host: Option<&str>,
    ticket: &str,
    folder: &str,
    subfolder: &str,
    nested: &str,
    filename: &str,
) -> Result<HttpResponse<Binary>, FastApiError> {
    asset(
        state,
        host,
        ticket,
        &format!("{folder}/{subfolder}/{nested}/{filename}"),
        false,
    )
    .await
}
#[brz_http_server::get("/api/v1/workbench-preview-assets/:ticket/:folder/:filename",group=project_coordination,access=public)]
async fn preview_top_file(
    #[inject(state)] state: &ProjectState,
    #[header("host")] host: Option<&str>,
    ticket: &str,
    folder: &str,
    filename: &str,
) -> Result<HttpResponse<Binary>, FastApiError> {
    asset(state, host, ticket, &format!("{folder}/{filename}"), true).await
}
#[brz_http_server::get("/api/v1/workbench-preview-assets/:ticket/:folder/:subfolder/:filename",group=project_coordination,access=public)]
async fn preview_nested_file(
    #[inject(state)] state: &ProjectState,
    #[header("host")] host: Option<&str>,
    ticket: &str,
    folder: &str,
    subfolder: &str,
    filename: &str,
) -> Result<HttpResponse<Binary>, FastApiError> {
    asset(
        state,
        host,
        ticket,
        &format!("{folder}/{subfolder}/{filename}"),
        true,
    )
    .await
}
#[brz_http_server::get("/api/v1/workbench-preview-assets/:ticket/:folder/:subfolder/:nested/:filename",group=project_coordination,access=public)]
async fn preview_deep_file(
    #[inject(state)] state: &ProjectState,
    #[header("host")] host: Option<&str>,
    ticket: &str,
    folder: &str,
    subfolder: &str,
    nested: &str,
    filename: &str,
) -> Result<HttpResponse<Binary>, FastApiError> {
    asset(
        state,
        host,
        ticket,
        &format!("{folder}/{subfolder}/{nested}/{filename}"),
        true,
    )
    .await
}
#[cfg(test)]
mod tests {
    use super::*;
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
