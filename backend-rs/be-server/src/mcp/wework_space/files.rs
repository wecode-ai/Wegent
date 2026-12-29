// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Board file, attachment and delivery tools. Every object lookup is scoped to
//! the authorized project and (for attachments and deliveries) the actual Issue.
use super::*;
use crate::config::AuthConfig;
use crate::delivery_storage;
use base64::{Engine, engine::general_purpose::STANDARD};
use brz_mysql::FromMysqlRow;
use brz_mysql::MysqlService;
use wegent_project_coordination::{
    cloud_files::cloud_files,
    loop_item_attachments::{
        self as attachments, AttachmentResponse, AttachmentUpload,
        handler::require_item_view_access,
        repository::{get_attachment, get_task_item, list_attachments},
    },
    loop_tasks::{external_item, issue_invitation, loop_repository::LoopItemRepository},
};

mod deliveries;
const INLINE: usize = 1024 * 1024;
const MIME: &str = "application/octet-stream";
const MISSING: &str = "Attachment not found on this board item";
fn arg<'a>(args: &'a Value, key: &str) -> &'a str {
    args[key].as_str().unwrap_or_default()
}
fn mime(args: &Value) -> &str {
    args["content_type"]
        .as_str()
        .filter(|v| !v.is_empty())
        .unwrap_or(MIME)
}
fn max_size() -> usize {
    crate::config::env_or_dotenv("DELIVERY_MAX_ASSET_SIZE_MB")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(2048)
        .saturating_mul(INLINE)
}
fn decode(args: &Value) -> ToolResult<Vec<u8>> {
    let b64 = arg(args, "content_base64");
    if !b64.is_empty() {
        return STANDARD
            .decode(b64)
            .map_err(|_| "content_base64 is invalid");
    }
    let text = arg(args, "content_text");
    if text.is_empty() {
        return Err("content_text or content_base64 is required");
    }
    Ok(text.as_bytes().to_vec())
}
fn content(bytes: &[u8], mime: &str, filename: &str) -> ToolResult<Value> {
    if bytes.len() > INLINE {
        return Err("Content exceeds the 1 MiB MCP inline read limit");
    }
    let mut value = json!({"filename":filename,"content_type":mime,"size_bytes":bytes.len(),"content_base64":STANDARD.encode(bytes)});
    if mime.starts_with("text/") || matches!(mime, "application/json" | "application/xml") {
        value["content_text"] = json!(String::from_utf8_lossy(bytes));
    }
    Ok(value)
}
fn check_size(size: Option<i64>) -> ToolResult<()> {
    if size.is_some_and(|size| size > INLINE as i64) {
        return Err("Content exceeds the 1 MiB MCP inline read limit");
    }
    Ok(())
}
async fn read(
    attachment_http: &brz_http::Client,
    key: &str,
    mime: Option<&str>,
    filename: &str,
) -> ToolResult<Value> {
    if key.is_empty() {
        return Err("File not found");
    }
    let bytes = match delivery_storage::read_object_limited(attachment_http, key, INLINE + 1).await
    {
        Ok(bytes) => bytes,
        Err(delivery_storage::DeliveryReadError::TooLarge) => {
            return Err("Content exceeds the 1 MiB MCP inline read limit");
        }
        Err(delivery_storage::DeliveryReadError::NotFound) => return Err("File not found"),
        Err(error) => return Err(unavailable(error)),
    };
    content(
        &bytes,
        mime.filter(|v| !v.is_empty()).unwrap_or(MIME),
        filename,
    )
}

#[derive(FromMysqlRow)]
struct File {
    size_bytes: Option<i64>,
    object_key: Option<String>,
    name: String,
    content_type: Option<String>,
}
#[derive(FromMysqlRow)]
struct Parent {
    parent_id: Option<String>,
}
async fn parent_matches(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    attachment_http: &brz_http::Client,
    user: &UserRow,
    permission: &ProjectAccess,
    bound: &str,
    target: &str,
) -> ToolResult<bool> {
    let project = &permission.project;
    if matches!(project.task_provider().as_str(), "github" | "gitlab") {
        let ctx = brz_http_server::Context::current();
        let http = attachment_http.with_context(&ctx);
        let reads = wegent_project_coordination::ExternalIssueReads {
            mysql,
            attachment_http: &http,
            jwt_key: &auth_config.jwt_key,
        };
        let child = Box::pin(external_item(&reads, project, bound, user, false))
            .await
            .map_err(|_| NOT_FOUND)?;
        return Ok(child.parent_id.as_deref() == Some(target));
    }
    let project = project.id.as_str();
    let Some(child) = get_task_item(mysql, bound)
        .await
        .map_err(unavailable)?
        .filter(|i| i.cloud_project_id == project)
    else {
        return Ok(false);
    };
    require_item_view_access(mysql, &child, user.id)
        .await
        .map_err(|_| NOT_FOUND)?;
    let row:Option<Parent>=mysql.fetch_optional("SELECT parent_id FROM loop_items WHERE id=? AND resource_type='task' AND cloud_project_id=?", (bound,project)).await.map_err(unavailable)?;
    Ok(row.and_then(|p| p.parent_id).as_deref() == Some(target))
}

pub(super) async fn execute(
    projects: &wegent_project_coordination::ProjectState,
    scan: &QueueScan,
    user: &UserRow,
    context: &Context,
    name: &str,
    args: &Value,
) -> ToolResult<Value> {
    let pid = context.project_id(arg(args, "space_id"))?;
    let project = access(&projects.mysql, pid, user.id).await?;
    let id = &project.project.id;
    if name == "list_space_files" {
        let list = cloud_files(&projects.mysql, id, user.id, args["prefix"].as_str())
            .await
            .map_err(unavailable)?;
        return Ok(serde_json::to_value(list).map_err(unavailable)?["items"].take());
    }
    if name == "read_space_file" {
        let fid = arg(args, "file_id")
            .parse::<i64>()
            .map_err(|_| "Invalid file_id")?
            .to_string();
        let file:File=projects.mysql.fetch_optional("SELECT object_key,name,content_type,size_bytes FROM loop_items WHERE id=? AND resource_type='file' AND cloud_project_id=?", (fid.as_str(),id.as_str())).await.map_err(unavailable)?.ok_or("File not found in this space")?;
        check_size(file.size_bytes)?;
        return read(
            &projects.attachment_http,
            file.object_key
                .as_deref()
                .filter(|k| !k.is_empty())
                .ok_or("File not found in this space")?,
            file.content_type.as_deref(),
            &file.name,
        )
        .await;
    }
    let requested = arg(args, "item_id");
    let bound = context
        .board_scope
        .as_ref()
        .map(|s| arg(s, "item_id"))
        .unwrap_or_default();
    let inferred: String;
    let item = if !requested.is_empty() {
        requested
    } else if matches!(name, "read_delivery" | "download_delivery_asset") && !context.executor {
        inferred = deliveries::item_id(&projects.mysql, arg(args, "delivery_id")).await?;
        &inferred
    } else {
        bound
    };
    if item.is_empty() {
        return Err("item_id is required");
    }
    if context.executor && item != bound {
        if !matches!(
            name,
            "read_delivery" | "list_deliveries" | "download_delivery_asset"
        ) {
            return Ok(member_error(
                "scope_violation",
                "This operation requires the delegated Issue",
            ));
        }
        if !parent_matches(
            &projects.mysql,
            &scan.queue.auth,
            &projects.attachment_http,
            user,
            &project,
            bound,
            item,
        )
        .await?
        {
            return Ok(member_error(
                "scope_violation",
                "Target is outside the delegated Issue",
            ));
        }
    }
    if matches!(
        project.project.task_provider().as_str(),
        "github" | "gitlab"
    ) {
        if name.ends_with("_attachment") || name == "list_item_attachments" {
            let external = LoopItemRepository::new(&projects.mysql)
                .find_external_project(item)
                .await
                .map_err(unavailable)?
                .ok_or(NOT_FOUND)?;
            if external.id != *id || external.task_provider() != "gitlab" {
                return Err(NOT_FOUND);
            }
            return Box::pin(external_attachment(projects, user, id, item, name, args)).await;
        }
        let ctx = brz_http_server::Context::current();
        let http = projects.attachment_http.with_context(&ctx);
        let reads = wegent_project_coordination::ExternalIssueReads {
            mysql: &projects.mysql,
            attachment_http: &http,
            jwt_key: &scan.queue.auth.jwt_key,
        };
        Box::pin(external_item(&reads, &project.project, item, user, false))
            .await
            .map_err(|_| NOT_FOUND)?;
        if name == "list_deliveries" {
            wegent_project_participation::issue_access::ensure_shadow(
                scan.queue.project_issues(),
                &projects.attachment_http,
                item,
                user.id,
            )
            .await
            .map_err(unavailable)?;
        }
    }
    let task = get_task_item(&projects.mysql, item)
        .await
        .map_err(unavailable)?
        .filter(|i| i.cloud_project_id == *id)
        .ok_or(NOT_FOUND)?;
    require_item_view_access(&projects.mysql, &task, user.id)
        .await
        .map_err(|_| NOT_FOUND)?;
    if matches!(
        name,
        "upload_item_attachment"
            | "delete_item_attachment"
            | "create_delivery"
            | "finalize_delivery"
            | "upload_delivery_asset"
            | "discard_delivery_draft"
    ) && !has_permission(&project.role, "Developer")
        && !issue_invitation::permits_read(&projects.mysql, item, user.id)
            .await
            .map_err(unavailable)?
    {
        return Err("Insufficient permission");
    }
    let public = project.project.public_id.as_deref();
    match name {
        "list_item_attachments" => {
            let rows = list_attachments(&projects.mysql, item)
                .await
                .map_err(unavailable)?;
            Ok(json!(
                rows.iter()
                    .map(AttachmentResponse::from_row)
                    .collect::<Vec<_>>()
            ))
        }
        "upload_item_attachment" => {
            let bytes = decode(args)?;
            let ctx = brz_http_server::Context::current();
            let http = projects.attachment_http.with_context(&ctx);
            let upload = AttachmentUpload {
                item_id: item,
                user_id: user.id,
                project: public,
                name: arg(args, "display_name"),
                mime: mime(args),
                bytes: &bytes,
                max_bytes: max_size(),
            };
            Ok(json!(
                attachments::store_attachment(&projects.mysql, &http, upload)
                    .await
                    .map_err(unavailable)?
            ))
        }
        "read_item_attachment" | "delete_item_attachment" => {
            let aid = arg(args, "attachment_id");
            let row = get_attachment(&projects.mysql, aid)
                .await
                .map_err(unavailable)?
                .filter(|r| r.loop_item_id.as_deref() == Some(item))
                .ok_or(MISSING)?;
            let key = row
                .object_key
                .as_deref()
                .filter(|k| !k.is_empty())
                .ok_or(MISSING)?;
            if name == "read_item_attachment" {
                check_size(row.size_bytes)?;
                return read(
                    &projects.attachment_http,
                    key,
                    row.content_type.as_deref(),
                    row.display_name.as_deref().unwrap_or_default(),
                )
                .await;
            }
            delivery_storage::delete_object(&projects.attachment_http, key)
                .await
                .map_err(unavailable)?;
            projects.mysql.execute("DELETE FROM loop_items WHERE id=? AND loop_item_id=? AND resource_type='attachment'",(aid,item)).await.map_err(unavailable)?;
            Ok(json!({"deleted":true}))
        }
        _ => {
            Box::pin(
                deliveries::Board {
                    mysql: &projects.mysql,
                    user: user.id,
                    item,
                    project: id,
                    public: public.unwrap_or_default(),
                    task: context.task_id,
                }
                .execute(scan, name, args),
            )
            .await
        }
    }
}

async fn external_attachment(
    service: &wegent_project_coordination::ProjectState,
    user: &UserRow,
    project: &str,
    item: &str,
    name: &str,
    args: &Value,
) -> ToolResult<Value> {
    let ctx = brz_http_server::Context::current();
    let http = service.attachment_http.with_context(&ctx);
    let reads = wegent_project_coordination::ExternalIssueReads {
        mysql: &service.mysql,
        attachment_http: &http,
        jwt_key: &service.jwt_key,
    };
    if name == "upload_item_attachment" {
        let filename = arg(args, "display_name");
        let upload = brz_http_server::Upload {
            name: "file".into(),
            filename: Some(filename.to_owned()),
            content_type: Some(mime(args).to_owned()),
            bytes: decode(args)?.into(),
        };
        return Ok(json!(
            attachments::upload_gitlab(
                &reads,
                project,
                item,
                user.id,
                filename,
                &upload,
                max_size(),
                false
            )
            .await
            .map_err(unavailable)?
            .ok_or(MISSING)?
        ));
    }
    let list = attachments::list_external_attachments(service, item, user)
        .await
        .map_err(unavailable)?;
    let aid = arg(args, "attachment_id");
    if name == "list_item_attachments" {
        return Ok(json!(list));
    }
    if !list.iter().any(|row| json!(row)["id"] == aid) {
        return Err(MISSING);
    }
    if name == "delete_item_attachment" {
        attachments::delete_gitlab(&reads, project, item, user.id, aid)
            .await
            .map_err(unavailable)?;
        return Ok(json!({"deleted":true}));
    }
    let (bytes, mime, filename) =
        attachments::attachment_content_limited(service, &http, aid, user, INLINE + 1)
            .await
            .map_err(|error| {
                let error = error.into_fastapi();
                if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    "Content exceeds the 1 MiB MCP inline read limit"
                } else {
                    unavailable(error)
                }
            })?;
    content(&bytes, &mime, &filename)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uploads_prefer_base64_and_never_fall_back_on_invalid_input() {
        assert_eq!(
            decode(&json!({"content_text":"ignore","content_base64":"YQ=="})).unwrap(),
            b"a"
        );
        assert!(decode(&json!({"content_text":"abc","content_base64":"?"})).is_err());
        assert!(decode(&json!({})).is_err());
    }
    #[test]
    fn inline_limit_and_mime() {
        assert!(check_size(Some(INLINE as i64)).is_ok());
        assert!(check_size(Some(INLINE as i64 + 1)).is_err());
        assert!(content(&vec![0; INLINE + 1], MIME, "x").is_err());
        assert!(
            content(&[255], MIME, "x")
                .unwrap()
                .get("content_text")
                .is_none()
        );
        assert_eq!(
            content(&[255], "text/plain", "x").unwrap()["content_text"],
            "�"
        );
    }
}

#[cfg(test)]
mod permissions {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Sql};
    use jsonwebtoken::{EncodingKey, Header, encode};

    #[tokio::test]
    async fn executor_cannot_write_outside_the_delegated_item() {
        let db = MysqlRows::start_results(super::super::tests::fixture).await;
        let state = crate::app_test_support::app(db.mysql.clone());
        let user: UserRow = state
            .mysql
            .fetch_optional(wegent_identity::user_reader::USER_BY_ID_QUERY, (7,))
            .await
            .unwrap()
            .unwrap();
        let context = Context::from_labels(
            &json!({"source":"project_automation","weworkSpaceProjectId":"42","weworkSpaceTaskId":"issue-1","dispatchRole":"executor"}),
        );
        let result = execute(
            &crate::startup::routes::project_state(&state),
            state.queue_scan(),
            &user,
            &context,
            "delete_item_attachment",
            &json!({"item_id":"issue-2","attachment_id":"a"}),
        )
        .await
        .unwrap();
        assert_eq!(result["error"]["code"], "scope_violation");
        assert!(
            db.queries()
                .iter()
                .all(|sql| !sql.contains("IN ('attachment')"))
        );
    }

    #[tokio::test]
    async fn cross_project_file_cannot_reach_storage() {
        let db = MysqlRows::start_results(|sql| {
            if sql.starts_with("SELECT object_key,name,content_type") {
                assert!(sql.contains("resource_type='file' AND cloud_project_id=?"));
                return (
                    vec![
                        ("object_key", Sql::Null),
                        ("name", Sql::Text(String::new())),
                        ("content_type", Sql::Null),
                    ],
                    vec![],
                );
            }
            super::super::tests::fixture(sql)
        })
        .await;
        let state = crate::app_test_support::app(db.mysql.clone());
        let jwt = encode(
            &Header::default(),
            &json!({"sub":"alice","exp":chrono::Utc::now().timestamp()+600}),
            &EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
        )
        .unwrap();
        let bearer = format!("Bearer {jwt}");
        let tool = parse_tool(Some(
            &json!({"name":"read_space_file","arguments":{"space_id":"42","file_id":"1"}}),
        ))
        .unwrap();
        let result = call(&state, Some(&bearer), tool).await;
        assert_eq!(result, Err("File not found in this space"));
    }
}
