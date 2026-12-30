// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Mutations serialize by project so a concurrent uploader cannot replace a stored object.
mod tree;
use super::{
    CloudFileListRow, CloudFileResponse, FastApiError, StatusCode, cloud_file_not_found,
    cloud_file_response, cloud_project_not_found, delivery_storage, has_permission, internal_error,
    invalid_path, normalize_cloud_path, parse_file_id, parse_project_id, role_for_priority,
};
use crate::{auth::SessionUser, cloud_projects::project_permission_statement, project_store};
use brz_http_server::{HttpResponse, Multipart, Response, Upload};
use brz_mysql::{FromMysqlRow, Mysql, MysqlTransaction, RequestMysql};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

type ApiResult<T> = Result<T, FastApiError>;

#[derive(FromMysqlRow)]
struct Stored {
    cloud_project_id: String,
    name: String,
    kind: String,
    object_key: Option<String>,
    content_type: Option<String>,
}

fn storage_error() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Delivery object storage is unavailable",
    )
}
fn conflict() -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, "Cloud path already exists")
}
fn db_error(err: brz_mysql::MysqlError) -> FastApiError {
    if err.is_duplicate_key() {
        conflict()
    } else {
        internal_error(err)
    }
}
fn check(role: Option<(Option<i64>, Option<i64>)>, required: &str) -> ApiResult<()> {
    let role = role
        .and_then(|(_, v)| v)
        .and_then(role_for_priority)
        .ok_or_else(cloud_project_not_found)?;
    if !has_permission(role, required) {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(())
}

async fn content(
    mysql: &impl Mysql,
    http: &brz_http::RequestHttp<'_>,
    id: &str,
    user: i32,
) -> ApiResult<HttpResponse<delivery_storage::DownloadStream>> {
    let row:Stored=mysql.fetch_optional("SELECT cloud_project_id,name,kind,object_key,content_type FROM loop_items WHERE id=? AND resource_type='file'",(parse_file_id(id)?.to_string(),)).await.map_err(internal_error)?.ok_or_else(cloud_file_not_found)?;
    let project =
        super::project_number(Some(&row.cloud_project_id)).ok_or_else(cloud_project_not_found)?;
    check(
        mysql
            .fetch_optional(project_permission_statement(user, project), ())
            .await
            .map_err(internal_error)?,
        "Viewer",
    )?;
    let key = row
        .object_key
        .filter(|k| !k.is_empty() && row.kind == "file")
        .ok_or_else(|| FastApiError::detail(StatusCode::CONFLICT, "Path is not a file"))?;
    delivery_storage::inline_content(http, &key, &row.name, row.content_type.as_deref()).await
}

async fn writer(tx: &mut impl MysqlTransaction, project: i64, user: i32) -> ApiResult<()> {
    let row: Option<(i64,)> = tx
        .fetch_optional(
            "SELECT 1 FROM loop_items WHERE id=? AND resource_type='project' FOR UPDATE",
            (project.to_string(),),
        )
        .await
        .map_err(internal_error)?;
    row.ok_or_else(cloud_project_not_found)?;
    check(
        tx.fetch_optional(project_permission_statement(user, project), ())
            .await
            .map_err(internal_error)?,
        "Developer",
    )
}

async fn response(tx: &mut impl MysqlTransaction, id: &str) -> ApiResult<CloudFileResponse> {
    let row: CloudFileListRow = tx
        .fetch_one(
            format!(
                "SELECT {} FROM loop_items WHERE id=? AND resource_type='file'",
                super::LOOP_ITEMS_COLUMNS
            ),
            (id,),
        )
        .await
        .map_err(internal_error)?;
    Ok(cloud_file_response(&row))
}

struct NewFile<'a> {
    path: String,
    description: &'a str,
    upload: Option<&'a Upload>,
}

fn validate_lengths(path: &str) -> ApiResult<()> {
    if path.chars().count() > 700
        || path
            .rsplit('/')
            .next()
            .is_some_and(|v| v.chars().count() > 255)
    {
        return Err(invalid_path());
    }
    Ok(())
}
fn checked_path(body: &Value) -> ApiResult<String> {
    let path = body["path"]
        .as_str()
        .filter(|s| (1..=700).contains(&s.chars().count()))
        .ok_or_else(invalid_path)?;
    normalize_cloud_path(path)
}
fn folder(body: &Value) -> ApiResult<NewFile<'_>> {
    Ok(NewFile {
        path: checked_path(body)?,
        description: match body.get("description") {
            None => "",
            Some(v) => v.as_str().ok_or_else(invalid_path)?,
        },
        upload: None,
    })
}
fn file(form: &Multipart) -> ApiResult<NewFile<'_>> {
    let missing = |name: &str| {
        FastApiError::validation(
            json!([{"type":"missing","loc":["body",name],"msg":"Field required","input":null}]),
        )
    };
    let upload = form.get("file").ok_or_else(|| missing("file"))?;
    let path = form.get("path").ok_or_else(|| missing("path"))?;
    let path = normalize_cloud_path(std::str::from_utf8(&path.bytes).map_err(|_| invalid_path())?)?;
    if upload.bytes.len() > delivery_storage::max_bytes() {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Cloud workspace file is too large",
        ));
    }
    Ok(NewFile {
        path,
        description: "",
        upload: Some(upload),
    })
}

async fn create(
    mysql: &RequestMysql<'_>,
    http: Option<&brz_http::RequestHttp<'_>>,
    project: &str,
    user: i32,
    input: NewFile<'_>,
) -> ApiResult<Response> {
    let project = parse_project_id(project)?;
    validate_lengths(&input.path)?;
    let id = project_store::id();
    let mut values = json!({"id":id,"cloud_project_id":project.to_string(),"name":input.path.rsplit('/').next(),"path":input.path,
            "kind":"folder","description":input.description,"created_by_user_id":user,"updated_by_user_id":user});
    let mut staged = None;
    if let Some(upload) = input.upload {
        let http = http.ok_or_else(storage_error)?;
        check(
            mysql
                .fetch_optional(project_permission_statement(user, project), ())
                .await
                .map_err(internal_error)?,
            "Developer",
        )?;
        let prefix: Option<(Option<String>,)> = mysql
            .fetch_optional(
                "SELECT storage_prefix FROM loop_items WHERE id=? AND resource_type='project'",
                (project.to_string(),),
            )
            .await
            .map_err(internal_error)?;
        let prefix = prefix
            .and_then(|(p,)| p)
            .filter(|s| !s.is_empty())
            .ok_or_else(storage_error)?;
        let key = format!(
            "{prefix}/{}/shared/{}",
            project_store::new_uuid(),
            input.path
        );
        let mime = upload
            .content_type
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream");
        values["kind"] = json!("file");
        values["object_key"] = json!(key);
        values["content_type"] = json!(mime);
        values["size_bytes"] = json!(upload.bytes.len());
        values["sha256"] = json!(format!("{:x}", Sha256::digest(&upload.bytes)));
        delivery_storage::write_attachment(http, &key, &upload.bytes, mime)
            .await
            .map_err(|_| storage_error())?;
        staged = Some(tree::Object { id, key });
    }
    let outcome=transaction_outcome::run(
        mysql,
        async |tx| {
            writer(tx,project,user).await?;
            let sql="SELECT id FROM loop_items WHERE cloud_project_id=? AND resource_type='file' AND path=? LIMIT 1";
            let existing:Option<brz_mysql::MysqlRow>=tx.fetch_optional(sql,(project.to_string(),input.path.as_str())).await.map_err(internal_error)?;
            if existing.is_some(){return Err(conflict())}
            let id=project_store::insert(tx,"file",values).await.map_err(db_error)?;
            Ok(Completion::Commit(response(tx,&id).await?))
        },
        FastApiError::internal
    ).await;
    if outcome.is_err()
        && let (Some(http), Some(object)) = (http, staged)
        && tree::cleanup(mysql, http, &project.to_string(), &[object])
            .await
            .is_err()
    {
        tracing::error!("Cloud upload cleanup failed");
    }
    let bytes = serde_json::to_vec(&outcome?).map_err(|_| FastApiError::internal())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, bytes).content_type("application/json"))
}
// HTTP entry points
#[brz_http_server::patch("/api/v1/cloud-projects/files/:file_id",group = project_coordination)]
async fn move_file(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    file_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> ApiResult<Response> {
    tree::change(
        &mysql,
        &http,
        file_id,
        user.id,
        tree::Action::rename(&body)?,
    )
    .await
}
#[brz_http_server::delete("/api/v1/cloud-projects/files/:file_id",group = project_coordination)]
async fn delete_file(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    file_id: &str,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<tree::DeleteQuery>,
) -> ApiResult<Response> {
    tree::change(
        &mysql,
        &http,
        file_id,
        user.id,
        tree::Action::remove(query.0)?,
    )
    .await
}
#[brz_http_server::get("/api/v1/cloud-projects/files/:file_id/content",group = project_coordination)]
async fn read_file(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    file_id: &str,
    #[auth] user: SessionUser,
) -> ApiResult<HttpResponse<delivery_storage::DownloadStream>> {
    content(&mysql, &http, file_id, user.id).await
}
#[brz_http_server::post("/api/v1/cloud-projects/:project_id/folders",group = project_coordination)]
async fn create_folder(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> ApiResult<Response> {
    create(&mysql, None, project_id, user.id, folder(&body)?).await
}
#[brz_http_server::post("/api/v1/cloud-projects/:project_id/files",group = project_coordination)]
async fn upload_file(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
    form: Multipart,
) -> ApiResult<Response> {
    create(&mysql, Some(&http), project_id, user.id, file(&form)?).await
}
#[brz_http_server::patch("/api/v1/projects/files/:file_id",group = project_coordination)]
async fn move_file_alias(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    file_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> ApiResult<Response> {
    tree::change(
        &mysql,
        &http,
        file_id,
        user.id,
        tree::Action::rename(&body)?,
    )
    .await
}
#[brz_http_server::delete("/api/v1/projects/files/:file_id",group = project_coordination)]
async fn delete_file_alias(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    file_id: &str,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<tree::DeleteQuery>,
) -> ApiResult<Response> {
    tree::change(
        &mysql,
        &http,
        file_id,
        user.id,
        tree::Action::remove(query.0)?,
    )
    .await
}
#[brz_http_server::get("/api/v1/projects/files/:file_id/content",group = project_coordination)]
async fn read_file_alias(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    file_id: &str,
    #[auth] user: SessionUser,
) -> ApiResult<HttpResponse<delivery_storage::DownloadStream>> {
    content(&mysql, &http, file_id, user.id).await
}
#[brz_http_server::post("/api/v1/projects/:project_id/folders",group = project_coordination)]
async fn create_folder_alias(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> ApiResult<Response> {
    create(&mysql, None, project_id, user.id, folder(&body)?).await
}
#[brz_http_server::post("/api/v1/projects/:project_id/files",group = project_coordination)]
async fn upload_file_alias(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
    form: Multipart,
) -> ApiResult<Response> {
    create(&mysql, Some(&http), project_id, user.id, file(&form)?).await
}
#[test]
fn cloud_file_operations_registered() {
    let routes = crate::registered_routes();
    for (path, method) in [
        ("/api/v1/cloud-projects/files/:file_id", 16),
        ("/api/v1/cloud-projects/files/:file_id", 1),
        ("/api/v1/cloud-projects/files/:file_id/content", 2),
        ("/api/v1/cloud-projects/:project_id/folders", 32),
        ("/api/v1/cloud-projects/:project_id/files", 32),
        ("/api/v1/projects/files/:file_id", 16),
        ("/api/v1/projects/files/:file_id", 1),
        ("/api/v1/projects/files/:file_id/content", 2),
        ("/api/v1/projects/:project_id/folders", 32),
        ("/api/v1/projects/:project_id/files", 32),
    ] {
        assert!(
            routes.iter().any(|(p, m)| *p == path && m & method != 0),
            "{path}"
        );
    }
}
