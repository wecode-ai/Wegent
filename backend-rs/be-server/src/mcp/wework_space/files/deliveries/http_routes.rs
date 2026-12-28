// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! HTTP drafts can be authored by a person without a running task.
//! The MCP entry point separately requires an authenticated task binding.
use super::*;
use crate::{
    loop_tasks::{auth::FlexibleUser, http_error::HttpError, loop_repository::has_permission},
    transaction_outcome::{self, Completion},
};
use brz_http_server::{Multipart, Response, StatusCode};
use brz_mysql::Mysql;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use wegent_backend_persistence::transaction_view::TransactionView;

fn invalid(msg: &str) -> HttpError {
    HttpError::new(StatusCode::UNPROCESSABLE_ENTITY, msg)
}
fn conflict(msg: &str) -> HttpError {
    HttpError::new(StatusCode::CONFLICT, msg)
}
fn missing() -> HttpError {
    HttpError::new(StatusCode::NOT_FOUND, "Delivery not found")
}
fn failure(e: MysqlError) -> HttpError {
    if let MysqlError::InvalidQuery { reason } = &e
        && let Some(msg) = reason.strip_prefix("delivery: ")
    {
        return if msg == STORE {
            HttpError::new(StatusCode::SERVICE_UNAVAILABLE, msg)
        } else {
            conflict(msg)
        };
    }
    HttpError::internal(e)
}
fn created(value: Value) -> Result<Response, HttpError> {
    let data = serde_json::to_vec(&value).map_err(|_| HttpError::internal_detail())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, data).content_type("application/json"))
}

struct Scope {
    item: String,
    project: String,
    public: String,
}
impl Scope {
    fn board<'a>(&'a self, mysql: &'a MysqlService, user: i32) -> Board<'a> {
        Board {
            mysql,
            user,
            project: &self.project,
            item: &self.item,
            public: &self.public,
            task: None,
        }
    }
}
async fn authorize(
    mysql: &impl Mysql,
    item_id: &str,
    user: i32,
    developer: bool,
) -> Result<Scope, HttpError> {
    let item = get_task_item(mysql, item_id)
        .await
        .map_err(failure)?
        .ok_or_else(HttpError::todo_not_found)?;
    let access = attachments::handler::visible_project(mysql, &item, user)
        .await?
        .ok_or_else(HttpError::cloud_project_not_found)?;
    if developer && !has_permission(&access.role, "Developer") {
        return Err(HttpError::insufficient_permission());
    }
    let public = access
        .project
        .public_id
        .filter(|s| !s.is_empty())
        .ok_or_else(HttpError::internal_detail)?;
    Ok(Scope {
        item: item.id,
        project: item.cloud_project_id,
        public,
    })
}

async fn scope(
    mysql: &MysqlService,
    id: &str,
    user: i32,
    developer: bool,
) -> Result<Scope, HttpError> {
    let (item, status): (String, String) = mysql
        .fetch_optional(
            "SELECT loop_item_id,status FROM loop_items WHERE id=? AND resource_type='delivery'",
            (id,),
        )
        .await
        .map_err(failure)?
        .ok_or_else(missing)?;
    let target = authorize(mysql, &item, user, developer).await?;
    if status != "draft" {
        return Err(conflict("Delivery is immutable"));
    }
    Ok(target)
}
impl Board<'_> {
    async fn lock_issue(
        &self,
        tx: &mut brz_mysql::MysqlTransactionService,
        developer: bool,
    ) -> Result<Issue, HttpError> {
        let issue:Issue=tx.fetch_optional("SELECT version,status,created_by_user_id,metadata FROM loop_items WHERE resource_type='task' AND id=? AND cloud_project_id=? FOR UPDATE",(self.item,self.project)).await.map_err(failure)?.ok_or_else(HttpError::todo_not_found)?;
        let current = authorize(
            &TransactionView::new(tx, self.mysql),
            self.item,
            self.user,
            developer,
        )
        .await?;
        if current.public != self.public || current.project != self.project {
            return Err(conflict("Delivery project changed"));
        }
        Ok(issue)
    }
    async fn locked_draft(
        &self,
        tx: &mut impl MysqlTransaction,
        id: &str,
    ) -> Result<Delivery, HttpError> {
        let row: Delivery = tx
            .fetch_optional(format!("{DELIVERY} AND id=? FOR UPDATE"), (self.item, id))
            .await
            .map_err(failure)?
            .ok_or_else(missing)?;
        if row.status != "draft" {
            return Err(conflict("Delivery is immutable"));
        }
        Ok(row)
    }
}
async fn cleanup(attachment_http: &brz_http::Client, keys: &[String]) {
    delivery_update::cleanup(
        attachment_http,
        &keys.iter().map(String::as_str).collect::<Vec<_>>(),
    )
    .await;
}

#[brz_http_server::delete("/api/v1/deliveries/:delivery_id")]
async fn discard_delivery_draft(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: &brz_http::Client,
    delivery_id: &str,
    #[auth] user: FlexibleUser,
) -> Result<Response, HttpError> {
    let target = scope(mysql, delivery_id, user.id, false).await?;
    let board = target.board(mysql, user.id);
    let keys=transaction_outcome::run(mysql,async |tx|{
        board.lock_issue(tx,false).await?;
        let row=board.locked_draft(tx,delivery_id).await?;
        if row.created_by_user_id!=user.id{return Err(HttpError::new(StatusCode::FORBIDDEN,"Only the creator can discard a draft"))}
        let assets:Vec<(String,)>=tx.fetch_all("SELECT object_key FROM loop_items WHERE resource_type='delivery_asset' AND delivery_id=?",(delivery_id,)).await.map_err(failure)?;
        let mut keys=assets.into_iter().map(|(key,)|key).collect::<Vec<_>>();
        keys.extend(row.chat().map(str::to_owned));
        keys.push(row.markdown_object_key);
        tx.execute("DELETE FROM loop_items WHERE resource_type='delivery_asset' AND delivery_id=?",(delivery_id,)).await.map_err(failure)?;
        tx.execute("DELETE FROM loop_items WHERE resource_type='delivery' AND id=? AND status='draft'",(delivery_id,)).await.map_err(failure)?;
        Ok(Completion::Commit(keys))
    },HttpError::internal_detail).await?;
    cleanup(http, &keys).await;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

#[brz_http_server::post("/api/v1/deliveries/:delivery_id/assets")]
async fn add_delivery_asset(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: &brz_http::Client,
    delivery_id: &str,
    #[auth] user: FlexibleUser,
    form: Multipart,
) -> Result<Response, HttpError> {
    let file = form.get("file").ok_or_else(|| invalid("Missing file"))?;
    let raw = form
        .get("relative_path")
        .and_then(|v| std::str::from_utf8(&v.bytes).ok())
        .ok_or_else(|| invalid("Missing relative path"))?;
    let path = snapshots::relative_path(raw).map_err(invalid)?;
    if file.bytes.len() > max_size() {
        return Err(HttpError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Delivery asset is too large",
        ));
    }
    let target = scope(mysql, delivery_id, user.id, false).await?;
    let board = target.board(mysql, user.id);
    let name = file
        .filename
        .as_deref()
        .filter(|v| !v.is_empty())
        .unwrap_or(raw);
    let mime = file
        .content_type
        .as_deref()
        .filter(|v| !v.is_empty())
        .unwrap_or(MIME);
    let id = new_uuid();
    let key = format!("{}/files/{id}/{path}", board.prefix(delivery_id));
    let exists:Option<(String,)>=mysql.fetch_optional("SELECT id FROM loop_items WHERE resource_type='delivery_asset' AND delivery_id=? AND relative_path=? LIMIT 1",(delivery_id,path.as_str())).await.map_err(failure)?;
    if exists.is_some() {
        return Err(conflict("Asset path already exists"));
    }
    let mut hash = Sha256::new();
    for part in file.bytes.chunks(INLINE) {
        hash.update(part);
        if part.len() == INLINE {
            tokio::task::yield_now().await;
        }
    }
    let digest = format!("{:x}", hash.finalize());
    let size = file.bytes.len() as i64;
    delivery_storage::write_attachment(http, &key, &file.bytes, mime)
        .await
        .map_err(|_| HttpError::new(StatusCode::SERVICE_UNAVAILABLE, STORE))?;
    let result=transaction_outcome::run(mysql,async |tx|{
        board.lock_issue(tx,false).await?;
        board.locked_draft(tx,delivery_id).await?;
        let exists:Option<(String,)>=tx.fetch_optional("SELECT id FROM loop_items WHERE resource_type='delivery_asset' AND delivery_id=? AND relative_path=? LIMIT 1",(delivery_id,path.as_str())).await.map_err(failure)?;
        if exists.is_some(){return Err(conflict("Asset path already exists"))}
        let sql=delivery_update::asset_insert_sql(&loop_node_storage::required_columns(tx).await.map_err(failure)?);
        tx.execute(sql,(id.as_str(),board.project,board.item,delivery_id,name,path.as_str(),key.as_str(),mime,size,digest.as_str())).await.map_err(failure)?;
        Ok(Completion::Commit(()))
    },HttpError::internal_detail).await;
    if let Err(err) = result {
        cleanup(http, &[key]).await;
        return Err(err);
    }
    created(
        json!({"id":id,"kind":"file","display_name":name,"relative_path":path,"content_type":mime,"size_bytes":size,"sha256":digest}),
    )
}

const LIVE: &str = "resource_type='execution' AND loop_item_id=? AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))";
fn unlinked() -> HttpError {
    conflict("Source Task is not linked to this TODO")
}

#[derive(FromMysqlRow)]
struct Source {
    id: String,
    device_id: Option<String>,
    task_id: String,
    metadata: Option<Json<Value>>,
    backend_task_id: Option<i64>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceAddress<'a> {
    #[serde(alias = "device_id")]
    device_id: &'a str,
    #[serde(alias = "task_id")]
    task_id: &'a str,
}

async fn source(
    tx: &mut impl MysqlTransaction,
    board: &Board<'_>,
    task: &Value,
) -> Result<Option<Source>, HttpError> {
    use wegent_backend_persistence::sql_support::quote_sql_literal;
    use wegent_project_coordination::loop_tasks::task_binding::owned_device_aliases_on;
    if task.is_null() {
        return Ok(None);
    }
    let SourceAddress {
        device_id: device,
        task_id: id,
    } = serde::Deserialize::deserialize(task).map_err(|_| invalid("Invalid source task"))?;
    if device.is_empty() || id.is_empty() {
        return Err(invalid("Invalid source task"));
    }
    let aliases = owned_device_aliases_on(tx, board.user, device)
        .await
        .map_err(failure)?;
    if aliases.is_empty() {
        return Err(unlinked());
    }
    let devices = aliases
        .iter()
        .map(|v| quote_sql_literal(v))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT id,device_id,task_id,metadata,backend_task_id FROM loop_items WHERE {LIVE} AND task_user_id=? AND task_id=? AND device_id IN ({devices}) LIMIT 1 FOR UPDATE"
    );
    tx.fetch_optional(sql, (board.item, board.user, id))
        .await
        .map_err(failure)?
        .map(Some)
        .ok_or_else(unlinked)
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/deliveries")]
async fn create_delivery(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: &brz_http::Client,
    item_id: &str,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, HttpError> {
    if !body.is_object()
        || ["title", "markdown"]
            .iter()
            .any(|k| body.get(*k).is_some_and(|v| !v.is_string()))
        || arg(&body, "title").chars().count() > 255
    {
        return Err(invalid("Invalid delivery"));
    }
    let target = authorize(mysql, item_id, user.id, true).await?;
    let board = target.board(mysql, user.id);
    let chat = board.select_chat(&body).await.map_err(invalid)?;
    let markdown = arg(&body, "markdown");
    let data = chat.as_ref().map(Value::to_string);
    if markdown.len() > 2 * INLINE || data.as_ref().is_some_and(|d| d.len() > 10 * INLINE) {
        return Err(HttpError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Delivery text is too large",
        ));
    }
    let id = new_uuid();
    let prefix = board.prefix(&id);
    let mut written = Vec::new();
    let result = async {
        board
            .put(
                http,
                &mut written,
                format!("{prefix}/markdown.md"),
                markdown.as_bytes(),
            )
            .await
            .map_err(failure)?;
        if let Some(data) = data {
            board
                .put(
                    http,
                    &mut written,
                    format!("{prefix}/chat.json"),
                    data.as_bytes(),
                )
                .await
                .map_err(failure)?;
        }
        transaction_outcome::run(
            mysql,
            async |tx| {
                let issue = board.lock_issue(tx, true).await?;
                if issue.status == "completed" {
                    return Err(conflict("TODO is already completed"));
                }
                let source = source(tx, &board, &body["source_task"]).await?;
                let mut draft = target.board(mysql, user.id);
                draft.task = source.as_ref().and_then(|s| s.backend_task_id);
                let binding = source.map(|s| Binding {
                    id: s.id,
                    task_id: s.task_id,
                    device_id: s.device_id,
                    metadata: s.metadata,
                });
                let view = draft
                    .create(tx, binding.as_ref(), &body, chat.as_ref(), &id)
                    .await
                    .map_err(failure)?;
                Ok(Completion::Commit(view))
            },
            HttpError::internal_detail,
        )
        .await
    }
    .await;
    if result.is_err() {
        cleanup(http, &written).await
    }
    created(result?)
}

#[brz_http_server::post("/api/v1/deliveries/:delivery_id/finalize")]
async fn finalize_delivery(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: &brz_http::Client,
    #[inject(redis)] redis: &Option<RedisService>,
    delivery_id: &str,
    #[auth] user: FlexibleUser,
    body: Option<Value>,
) -> Result<Value, HttpError> {
    let target = scope(mysql, delivery_id, user.id, true).await?;
    let board = target.board(mysql, user.id);
    let args = body.unwrap_or_else(|| json!({}));
    if !args.is_object() {
        return Err(invalid("Invalid delivery"));
    }
    let mut staged = board
        .stage_manifest(http, delivery_id, &args)
        .await
        .map_err(|err| match err {
            StageError::Invalid(msg) => invalid(msg),
            StageError::Write(err) => failure(err),
        })?;
    let result=transaction_outcome::run(mysql,async |tx|{
        let issue=board.lock_issue(tx,true).await?;
        let row=board.locked_draft(tx,delivery_id).await?;
        let assets:Vec<Asset>=tx.fetch_all(format!("{ASSETS} AND delivery_id=? ORDER BY relative_path,id FOR UPDATE"),(delivery_id,)).await.map_err(failure)?;
        let binding=if let Some(id)=row.source_task_binding_id.as_deref().filter(|v|!v.is_empty() && *v!="0"){
            Some(tx.fetch_optional(format!("SELECT id,device_id,task_id,metadata FROM loop_items WHERE {LIVE} AND id=? FOR UPDATE"),(board.item,id)).await.map_err(failure)?.ok_or_else(unlinked)?)
        } else {None};
        let view=board.finalize(tx,row,&issue,&assets,binding.as_ref(),&mut staged).await.map_err(failure)?;
        let recipients=change_recipients_for_item_on(&mut &mut *tx,board.item,board.project.to_owned(),issue.version+1,i64::from(issue.created_by_user_id.unwrap_or_default()),i64::from(user.id)).await.map_err(failure)?;
        Ok(Completion::Commit((view,recipients)))
    },HttpError::internal_detail).await;
    if result.is_err() {
        staged.cleanup(mysql, http).await;
    }
    let (view, recipients) = result?;
    queue_item_changes(redis.clone(), board.item, recipients, "delivery_finalized");
    Ok(view)
}

#[test]
fn draft_routes_registered() {
    for (method, path) in [
        (1, "/api/v1/deliveries/:delivery_id"),
        (32, "/api/v1/deliveries/:delivery_id/assets"),
        (32, "/api/v1/loop-items/:item_id/deliveries"),
        (32, "/api/v1/deliveries/:delivery_id/finalize"),
    ] {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>(
            )
            .flat_map(|entry| (entry.0.routes)())
            .any(|r| r.path == path && r.methods & method != 0),
            "{path}"
        );
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangeRequest {
    provider: String,
    url: String,
    number: i64,
    source: String,
    #[serde(alias = "head_branch")]
    head_branch: Option<String>,
    #[serde(alias = "base_branch")]
    base_branch: Option<String>,
    #[serde(alias = "head_commit")]
    head_commit: Option<String>,
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/tasks/:binding_id/change-requests")]
async fn bind_change_request(
    #[inject(mysql)] mysql: &MysqlService,
    item_id: &str,
    binding_id: i64,
    #[auth] actor: crate::auth::SessionUser,
    body: ChangeRequest,
) -> Result<Value, HttpError> {
    if !matches!(
        body.source.as_str(),
        "delivery" | "runtime" | "desktop" | "manual" | "subscription"
    ) || body.url.chars().count() > 2000
        || body.number < 1
        || body
            .head_commit
            .as_deref()
            .is_some_and(|s| !(7..=64).contains(&s.chars().count()))
        || [body.head_branch.as_deref(), body.base_branch.as_deref()]
            .into_iter()
            .flatten()
            .any(|v| v.chars().count() > 255)
    {
        return Err(invalid("Invalid change request"));
    }
    let input = json!({"provider":body.provider,"url":body.url,"number":body.number,"kind":"pull_request",
        "head_branch":body.head_branch,"base_branch":body.base_branch,"head_commit":body.head_commit});
    let value=transaction_outcome::run(mysql,async |tx|{
        let target=authorize(&TransactionView::new(tx,mysql),item_id,actor.id,false).await?;
        let board=target.board(mysql,actor.id);
        let binding:Binding=tx.fetch_optional(format!("SELECT id,device_id,task_id,metadata FROM loop_items WHERE {LIVE} AND id=? AND task_user_id=? FOR UPDATE"),(item_id,binding_id.to_string(),actor.id)).await.map_err(failure)?.ok_or_else(||HttpError::new(StatusCode::NOT_FOUND,"Task binding not found"))?;
        let stored=board.store_changes(tx,&binding,std::slice::from_ref(&input),&body.source).await.map_err(failure)?.ok_or_else(HttpError::internal_detail)?;
        Ok(Completion::Commit(stored))
    },HttpError::internal_detail).await?;
    Ok(
        json!({"provider":value["provider"],"url":value["url"],"number":value["number"],"source":value["source"],
        "headBranch":value["head_branch"],"baseBranch":value["base_branch"],"headCommit":value["head_commit"],
        "instanceUrl":value["instance_url"],"repository":value["repository"],"boundAt":value["bound_at"],"lastConfirmedAt":value["last_confirmed_at"]}),
    )
}

#[test]
fn delivery_source_decodes_executor_addresses_and_rejects_ambiguous_ids() {
    let input = json!({"deviceId":"dev", "taskId":"task"});
    let address: SourceAddress<'_> = serde::Deserialize::deserialize(&input).unwrap();
    assert_eq!((address.device_id, address.task_id), ("dev", "task"));
    let invalid = json!({"deviceId":"dev","device_id":"other","taskId":"task"});
    assert!(<SourceAddress<'_> as serde::Deserialize>::deserialize(&invalid).is_err());
}
