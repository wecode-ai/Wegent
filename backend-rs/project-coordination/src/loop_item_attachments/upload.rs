// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Local LoopNode attachments are staged in delivery storage before commit.
use super::{
    content::Reader,
    handler::item_role,
    repository::get_task_item,
    response::{AttachmentResponse, datetime_value},
};
use crate::http_compat::FastApiError;
use crate::{
    cloud_projects::{LOOP_ITEMS_COLUMNS, WORKSPACE_ID_COLUMN},
    delivery_storage,
    loop_node_storage::LoopNodeSchema,
    loop_tasks::{
        http_error::HttpError,
        loop_repository::{LoopItemRepository, has_permission},
    },
};
use brz_http_server::{Multipart, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, RequestMysql};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;

#[derive(FromMysqlRow)]
pub(super) struct Project {
    #[mysql(rename = "loop_items_public_id")]
    pub(super) public_id: String,
}

#[derive(FromMysqlRow)]
struct Stored {
    id: String,
    loop_item_id: String,
    display_name: String,
    content_type: Option<String>,
    size_bytes: i64,
    sha256: String,
    created_by_user_id: i32,
    created_at: Option<chrono::NaiveDateTime>,
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/attachments", group = project_coordination)]
async fn add_loop_item_attachment(
    #[inject(state)] state: &crate::ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[auth] reader: Reader,
    item_id: &str,
    multipart: Multipart,
) -> Result<Response, FastApiError> {
    let file = multipart.get("file").ok_or_else(|| {
        FastApiError::validation(serde_json::json!([{
            "type": "missing", "loc": ["body","file"], "msg": "Field required", "input": null
        }]))
    })?;
    let user_id = reader.user.id;
    let max = crate::config::env_or_dotenv("DELIVERY_MAX_ASSET_SIZE_MB")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(2048);
    if let Some(project) = LoopItemRepository::new(&mysql)
        .find_external_project(item_id)
        .await
        .map_err(HttpError::internal)?
    {
        let unsupported = || {
            FastApiError::detail(
                StatusCode::CONFLICT,
                "Attachments are not supported by this Issue provider",
            )
        };
        if project.task_provider() != "gitlab" {
            return Err(unsupported());
        }
        let reads = crate::ExternalIssueReads {
            mysql: &state.mysql,
            attachment_http: &http,
            jwt_key: &state.jwt_key,
        };
        let name = file
            .filename
            .as_deref()
            .filter(|n| !n.is_empty())
            .unwrap_or("attachment");
        let body = Box::pin(super::external::feedback::upload_gitlab(
            &reads,
            &project.id,
            item_id,
            user_id,
            name,
            file,
            max.saturating_mul(1024 * 1024),
            false,
        ))
        .await?
        .ok_or_else(unsupported)?;
        return created(&body);
    }
    let item = get_task_item(&mysql, item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    let project = if item.project().is_none() {
        super::handler::authorize_personal(&mysql, &item, user_id, reader.session).await?;
        None
    } else {
        upload_project(&mysql, &item, user_id).await?
    };
    let name: String = file
        .filename
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("attachment")
        .chars()
        .take(255)
        .collect();
    let mime = file
        .content_type
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream");
    let body = store_attachment(
        &mysql,
        &http,
        AttachmentUpload {
            item_id: &item.id,
            user_id,
            project: project.as_ref().map(|p| p.public_id.as_str()),
            name: &name,
            mime,
            bytes: &file.bytes,
            max_bytes: max.saturating_mul(1024 * 1024),
        },
    )
    .await?;
    created(&body)
}

fn created(body: &AttachmentResponse) -> Result<Response, FastApiError> {
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&body).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

/// Resolve the upload destination only after checking the workspace and
/// direct grants. The access check shares the attachment reader's ORM scope.
async fn upload_project(
    mysql: &impl Mysql,
    item: &super::repository::AttachmentTaskRow,
    user_id: i32,
) -> Result<Option<Project>, FastApiError> {
    require_edit(mysql, item, user_id).await?;
    let project: Option<Project> = mysql
        .fetch_optional(
            format!(
                "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} FROM loop_items \
             WHERE loop_items.id = {} AND loop_items.resource_type IN ('project')",
                quote(item.project().ok_or_else(HttpError::todo_not_found)?)
            ),
            (),
        )
        .await
        .map_err(HttpError::internal)?;
    Ok(project)
}

pub struct AttachmentUpload<'a> {
    pub item_id: &'a str,
    pub user_id: i32,
    pub project: Option<&'a str>,
    pub name: &'a str,
    pub mime: &'a str,
    pub bytes: &'a [u8],
    pub max_bytes: usize,
}

/// Persist a file after the caller has authorized its issue and destination.
pub async fn store_attachment(
    mysql: &impl Mysql,
    http: &brz_http::RequestHttp<'_>,
    upload: AttachmentUpload<'_>,
) -> Result<AttachmentResponse, FastApiError> {
    let staged = stage_attachment(http, upload).await?;
    let write = mysql
        .with_transaction(async |tx| {
            staged.insert(tx).await?;
            refresh(tx, &staged.id).await
        })
        .await;
    match write {
        Ok(stored) => Ok(stored),
        Err(error) => {
            staged.discard(http).await;
            Err(HttpError::internal(error).into())
        }
    }
}

/// The object write runs before taking any transactional locks. A feedback
/// receipt can commit its row, attachment and creation event together.
pub struct StagedAttachment {
    id: String,
    key: String,
    fields: std::collections::BTreeMap<&'static str, String>,
}
impl StagedAttachment {
    pub async fn insert(
        &self,
        tx: &mut impl brz_mysql::MysqlTransaction,
    ) -> brz_mysql::MysqlResult<()> {
        let schema = LoopNodeSchema::load(tx).await?;
        schema.insert(tx, self.fields.clone()).await?;
        Ok(())
    }
    /// A failed commit can mean a lost acknowledgement. Only remove an
    /// unreferenced object, and only after checking the writer.
    pub async fn discard_unreferenced(self, mysql: &impl Mysql, http: &brz_http::RequestHttp<'_>) {
        use brz_mysql::MysqlTransaction;
        let linked:brz_mysql::MysqlResult<Option<(String,)>>=mysql.with_transaction(async |tx|{
            tx.fetch_optional("SELECT id FROM loop_items WHERE id=? AND resource_type='attachment' FOR UPDATE",(self.id.as_str(),)).await
        }).await;
        if matches!(linked, Ok(None)) {
            self.discard(http).await;
        }
    }
    async fn discard(self, http: &brz_http::RequestHttp<'_>) {
        let _ = delivery_storage::delete_object(http, &self.key).await;
    }
}

pub async fn stage_attachment(
    http: &brz_http::RequestHttp<'_>,
    upload: AttachmentUpload<'_>,
) -> Result<StagedAttachment, FastApiError> {
    let AttachmentUpload {
        item_id,
        user_id,
        project,
        name,
        mime,
        bytes,
        max_bytes,
    } = upload;
    let id = crate::project_store::new_uuid();
    let prefix = project
        .map(|p| format!("projects/{}/", p))
        .unwrap_or_default();
    let key = format!("{prefix}loop-items/{}/attachments/{id}", item_id);
    if bytes.len() > max_bytes {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "TODO attachment is too large",
        ));
    }
    let sha = format!("{:x}", Sha256::digest(bytes));
    delivery_storage::write_attachment(http, &key, bytes, mime)
        .await
        .map_err(|_| {
            FastApiError::detail(
                StatusCode::SERVICE_UNAVAILABLE,
                "Delivery object storage is unavailable",
            )
        })?;
    let fields = std::collections::BTreeMap::from([
        ("id", quote(&id)),
        ("resource_type", "'attachment'".into()),
        ("loop_item_id", quote(item_id)),
        ("display_name", quote(name)),
        ("object_key", quote(&key)),
        ("content_type", quote(mime)),
        ("size_bytes", bytes.len().to_string()),
        ("sha256", quote(&sha)),
        ("created_by_user_id", user_id.to_string()),
    ]);
    Ok(StagedAttachment { id, key, fields })
}

pub(super) async fn refresh(
    mut mysql: impl brz_mysql::MysqlExecutor,
    id: &str,
) -> brz_mysql::MysqlResult<AttachmentResponse> {
    let stored: Stored = mysql
        .fetch_one(
            format!(
                "SELECT id, loop_item_id, display_name, content_type, size_bytes, sha256, created_by_user_id, created_at FROM loop_items \
             WHERE loop_items.id = {} AND loop_items.resource_type IN ('attachment')",
                quote(id)
            ),
            (),
        )
        .await?;
    Ok(AttachmentResponse::build(
        stored.id,
        stored.loop_item_id,
        stored.display_name,
        stored.content_type.filter(|s| !s.is_empty()),
        stored.size_bytes,
        stored.sha256,
        stored.created_by_user_id,
        datetime_value(stored.created_at),
        None,
    ))
}

#[tokio::test]
async fn uploads_resolve_workspace_and_direct_grants_before_project_storage() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
    let database = MysqlRows::start_results(|sql| {
        if sql.contains("AS anon_3_priority") {
            let access = vec![
                ("loop_items_id", Value::Text("42".into())),
                ("loop_items_public_id", Value::Null),
                ("loop_items_project_key", Value::Null),
                ("loop_items_name", Value::Null),
                ("loop_items_description", Value::Null),
                ("loop_items_created_by_user_id", Value::I32(7)),
                ("loop_items_status", Value::Text("active".into())),
                ("loop_items_version", Value::I64(1)),
                ("loop_items_created_at", Value::Null),
                ("loop_items_updated_at", Value::Null),
                ("loop_items_metadata", Value::Null),
                ("anon_1", Value::I64(23)),
                ("anon_3_priority", Value::I64(2)),
            ];

            return (access.clone(), vec![access]);
        }
        if sql.contains("FROM kinds") {
            let workspace = vec![
                ("kinds_id", Value::I64(23)),
                ("kinds_user_id", Value::I32(8)),
                ("kinds_kind", Value::Text("CollaborationWorkspace".into())),
                ("kinds_namespace", Value::Text("default".into())),
                ("kinds_is_active", Value::I8(1)),
            ];
            return (workspace.clone(), vec![workspace]);
        }
        if sql.contains("FROM resource_members") && !sql.contains("AS loop_items_public_id") {
            let grant = vec![
                ("resource_members_role", Value::Text("Developer".into())),
                ("resource_members_status", Value::Text("approved".into())),
            ];
            let rows = if sql.contains("'Workspace'") {
                vec![grant.clone()]
            } else {
                Vec::new()
            };
            return (grant, rows);
        }
        let project = vec![("loop_items_public_id", Value::Text("board".into()))];
        (project.clone(), vec![project])
    })
    .await;
    let item = super::repository::AttachmentTaskRow {
        id: "board-1".into(),
        cloud_project_id: "42".into(),
        metadata: None,
    };
    let project = upload_project(&database.mysql, &item, 7)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(project.public_id, "board");
    let queries = database.queries();
    assert_eq!(queries.len(), 5);
    assert!(queries[0].contains("AS anon_3_priority"));
    assert_eq!(queries[1].matches(" AS kinds_").count(), 5);
    for (sql, kind) in queries[2..4].iter().zip(["'Workspace'", "'CloudProject'"]) {
        assert!(sql.contains(kind));
        assert_eq!(sql.matches(" AS resource_members_").count(), 2);
    }
    assert!(queries[4].contains("loop_items.id = '42'"));
}

pub(super) async fn require_edit(
    mysql: &impl Mysql,
    item: &super::repository::AttachmentTaskRow,
    user_id: i32,
) -> Result<(), HttpError> {
    let role = item_role(mysql, item, user_id).await?;
    if !has_permission(&role, "Developer")
        && !crate::loop_tasks::issue_invitation::permits_read(mysql, &item.id, user_id)
            .await
            .map_err(HttpError::internal)?
    {
        return Err(HttpError::insufficient_permission());
    }
    Ok(())
}
