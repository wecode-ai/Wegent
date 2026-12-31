// SPDX-License-Identifier: Apache-2.0
//! A delivery draft belongs to a live execution, not just the user holding a token.
use super::*;
use crate::background_jobs::robot::QueueScan;
use crate::{
    delivery_update, loop_node_storage,
    project_activity_comments::{change_recipients_for_item_on, queue_item_changes},
};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlError, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use sha2::{Digest, Sha256};
use wegent_project_coordination::project_store::new_uuid;
mod changes;
mod http_routes;
mod manifest;
use manifest::{StageError, StagedManifest};
mod snapshots;

fn valid_delivery_input(body: &Value) -> bool {
    body.is_object()
        && ["title", "markdown"]
            .iter()
            .all(|k| body.get(*k).is_none_or(Value::is_string))
        && arg(body, "title").chars().nth(255).is_none()
}

pub(super) struct Board<'a> {
    pub mysql: &'a MysqlService,
    pub user: i32,
    pub project: &'a str,
    pub public: &'a str,
    pub item: &'a str,
    pub task: Option<i64>,
}
#[derive(FromMysqlRow)]
struct Binding {
    id: String,
    device_id: Option<String>,
    task_id: String,
    metadata: Option<Json<Value>>,
}
#[derive(FromMysqlRow)]
struct Issue {
    status: String,
    version: i64,
    created_by_user_id: Option<i32>,
    metadata: Option<Json<Value>>,
}
#[derive(FromMysqlRow)]
struct Delivery {
    id: String,
    title: Option<String>,
    version: i64,
    loop_item_id: String,
    created_by_user_id: i32,
    source_task_binding_id: Option<String>,
    source_task_snapshot: Option<Json<Value>>,
    status: String,
    created_at: NaiveDateTime,
    delivered_at: Option<NaiveDateTime>,
    metadata: Option<Json<Value>>,
    markdown_object_key: String,
    chat_object_key: Option<String>,
}
#[derive(FromMysqlRow, serde::Serialize, PartialEq)]
struct Asset {
    #[serde(skip)]
    delivery_id: String,
    id: String,
    kind: String,
    display_name: String,
    relative_path: String,
    content_type: Option<String>,
    size_bytes: i64,
    sha256: String,
    #[serde(skip)]
    object_key: String,
}
const DELIVERY: &str = "SELECT id,title,version,loop_item_id,created_by_user_id,source_task_binding_id,source_task_snapshot,status,created_at,delivered_at,metadata,markdown_object_key,chat_object_key FROM loop_items WHERE resource_type='delivery' AND loop_item_id=?";
const ASSETS: &str = "SELECT delivery_id,id,kind,display_name,relative_path,NULLIF(content_type,'') AS content_type,size_bytes,sha256,object_key FROM loop_items WHERE resource_type='delivery_asset'";
const MISMATCH: &str = "Delivery not found on this board item";
const DRAFT: &str = "Delivery draft does not belong to the authenticated Task";
const UNBOUND: &str = "Authenticated Task is not bound to this board item";
const STORE: &str = "Delivery object storage is unavailable";
const BINDING: &str = "SELECT id,device_id,task_id,metadata FROM loop_items WHERE resource_type='execution' AND loop_item_id=? AND task_user_id=? AND backend_task_id=? AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) LIMIT 1 FOR UPDATE";

fn denied(reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: format!("delivery: {reason}"),
    }
}
fn write_error(error: MysqlError) -> ToolResult<Value> {
    match error {
        MysqlError::InvalidQuery { reason } => reason
            .strip_prefix("delivery: ")
            .map(|message| json!({"error":message}))
            .ok_or("Delivery write failed"),
        e => Err(unavailable(e)),
    }
}
fn date(value: NaiveDateTime) -> String {
    let format = if value.and_utc().timestamp_subsec_micros() == 0 {
        "%Y-%m-%dT%H:%M:%S"
    } else {
        "%Y-%m-%dT%H:%M:%S%.6f"
    };
    value.format(format).to_string()
}
fn metadata(raw: &Option<Json<Value>>) -> Value {
    raw.as_ref()
        .filter(|v| v.0.is_object())
        .map(|v| v.0.clone())
        .unwrap_or_else(|| json!({}))
}
impl Delivery {
    fn view(&self, assets: &[Asset]) -> Value {
        let m = metadata(&self.metadata);
        let snapshot = metadata(&self.source_task_snapshot);
        let results = m["fulfillments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| v.is_object())
            .collect::<Vec<_>>();
        json!({"id":self.id,"title":self.title.as_deref().unwrap_or_default(),"version":self.version,
        "loop_item_id":self.loop_item_id,"created_by_user_id":self.created_by_user_id,
        "source_task_binding_id":self.source_task_binding_id.as_ref().and_then(|v|v.parse::<i64>().ok()),
        "source_task_snapshot":(snapshot!=json!({})).then_some(snapshot),
        "status":self.status,"created_at":date(self.created_at),"delivered_at":self.delivered_at.filter(|v|v.and_utc().timestamp()>1).map(date),
        "has_notes":m["has_notes"],"message_count":m["message_count"],"delivery_correlation_id":(self.status=="delivered").then_some(&m["delivery_correlation_id"]),
        "assets":assets,"fulfillments":results})
    }
    fn chat(&self) -> Option<&str> {
        self.chat_object_key
            .as_deref()
            .filter(|key| !key.is_empty())
    }
}
pub(super) async fn item_id(mysql: &MysqlService, id: &str) -> ToolResult<String> {
    #[derive(FromMysqlRow)]
    struct Owner {
        loop_item_id: String,
    }
    let row: Owner = mysql
        .fetch_optional(
            "SELECT loop_item_id FROM loop_items WHERE resource_type='delivery' AND id=?",
            (id,),
        )
        .await
        .map_err(unavailable)?
        .ok_or(MISMATCH)?;
    Ok(row.loop_item_id)
}
impl Board<'_> {
    async fn list(&self) -> ToolResult<Value> {
        let mysql = self.mysql;
        let rows: Vec<Delivery> = mysql
            .fetch_all(
                format!("{DELIVERY} AND status='delivered' ORDER BY delivered_at DESC"),
                (self.item,),
            )
            .await
            .map_err(unavailable)?;
        let assets:Vec<Asset>=mysql.fetch_all(format!("{ASSETS} AND delivery_id IN (SELECT id FROM loop_items WHERE resource_type='delivery' AND loop_item_id=? AND status='delivered') ORDER BY relative_path"),(self.item,)).await.map_err(unavailable)?;
        let mut by_id = std::collections::HashMap::<_, Vec<_>>::new();
        for asset in assets {
            by_id
                .entry(asset.delivery_id.clone())
                .or_default()
                .push(asset)
        }
        Ok(Value::Array(
            rows.iter()
                .map(|d| d.view(by_id.get(&d.id).map_or(&[], Vec::as_slice)))
                .collect(),
        ))
    }
    async fn detail(
        &self,
        http: &brz_http::Client,
        id: &str,
        asset_id: Option<&str>,
    ) -> ToolResult<Value> {
        let mysql = self.mysql;
        let row: Delivery = mysql
            .fetch_optional(format!("{DELIVERY} AND id=?"), (self.item, id))
            .await
            .map_err(unavailable)?
            .ok_or(MISMATCH)?;
        let assets: Vec<Asset> = mysql
            .fetch_all(
                format!("{ASSETS} AND delivery_id=? ORDER BY relative_path"),
                (id,),
            )
            .await
            .map_err(unavailable)?;
        if let Some(aid) = asset_id {
            let asset = assets
                .iter()
                .find(|a| a.id == aid)
                .ok_or("Delivery asset not found")?;
            if asset.size_bytes > INLINE as i64 {
                return Err("Content exceeds the 1 MiB MCP inline read limit");
            }
            return read(
                http,
                &asset.object_key,
                asset.content_type.as_deref(),
                &asset.display_name,
            )
            .await;
        }
        let mut view = row.view(&assets);

        let bytes =
            delivery_storage::read_object_limited(http, &row.markdown_object_key, 2 * INLINE + 1)
                .await
                .map_err(|_| STORE)?;
        if bytes.len() > 2 * INLINE {
            return Err("Delivery text is too large");
        }
        view["markdown"] = Value::String(String::from_utf8(bytes).map_err(unavailable)?);
        view["chat"] = if let Some(key) = row.chat() {
            let bytes = delivery_storage::read_object_limited(http, key, 10 * INLINE + 1)
                .await
                .map_err(|_| STORE)?;
            if bytes.len() > 10 * INLINE {
                return Err("Delivery text is too large");
            }
            serde_json::from_slice(&bytes).map_err(unavailable)?
        } else {
            Value::Null
        };
        Ok(view)
    }
    pub(super) async fn execute(
        &self,
        scan: &QueueScan,
        name: &str,
        args: &Value,
    ) -> ToolResult<Value> {
        let http = &scan.attachment_http;
        let id = arg(args, "delivery_id");
        match name {
            "list_deliveries" => return self.list().await,
            "read_delivery" => return self.detail(http, id, None).await,
            "download_delivery_asset" => {
                return self.detail(http, id, Some(arg(args, "asset_id"))).await;
            }
            "create_delivery"
            | "upload_delivery_asset"
            | "finalize_delivery"
            | "discard_delivery_draft" => {}
            _ => return Err("Unknown delivery tool"),
        }
        let task = self
            .task
            .ok_or("Delivery writes require an authenticated board Task")?;
        if self.public.is_empty() {
            return Err("Delivery project not found");
        }
        let mut written = Vec::new();
        let mut removed = Vec::new();
        let chat = if name == "create_delivery" {
            if !valid_delivery_input(args) {
                return Err("Invalid delivery");
            }
            self.select_chat(args).await?
        } else {
            None
        };
        // New drafts have unique keys. Stage their content outside the lock,
        // then revalidate the live binding before publishing the database row.
        let new_id = new_uuid();
        if name == "create_delivery" {
            let live: Option<Binding> = self
                .mysql
                .fetch_optional(
                    BINDING.trim_end_matches(" FOR UPDATE"),
                    (self.item, self.user, task),
                )
                .await
                .map_err(unavailable)?;
            if live.is_none() {
                return Err(UNBOUND);
            }
            let prefix = self.prefix(&new_id);
            let md = arg(args, "markdown");
            let data = chat.as_ref().map(Value::to_string);
            if md.len() > 2 * INLINE || data.as_ref().is_some_and(|d| d.len() > 10 * INLINE) {
                return Err("Delivery text is too large");
            }
            let staged = async {
                self.put(
                    http,
                    &mut written,
                    format!("{prefix}/markdown.md"),
                    md.as_bytes(),
                )
                .await?;
                if let Some(data) = data {
                    self.put(
                        http,
                        &mut written,
                        format!("{prefix}/chat.json"),
                        data.as_bytes(),
                    )
                    .await?
                }
                Ok::<_, MysqlError>(())
            }
            .await;
            if staged.is_err() {
                delivery_update::cleanup(
                    http,
                    &written.iter().map(String::as_str).collect::<Vec<_>>(),
                )
                .await;
                return Err(STORE);
            }
        }
        let mut manifest = if name == "finalize_delivery" {
            match self.stage_manifest(http, id, args).await {
                Ok(staged) => Some(staged),
                Err(StageError::Invalid(message)) => return write_error(denied(message)),
                Err(StageError::Write(e)) => return write_error(e),
            }
        } else {
            None
        };
        let result = self.mysql.with_transaction(async |tx| {
            let issue: Issue = tx.fetch_optional(
                "SELECT version,status,created_by_user_id,metadata FROM loop_items
                 WHERE resource_type='task' AND id=? AND cloud_project_id=? FOR UPDATE",
                (self.item,self.project)
            ).await?.ok_or_else(||denied(NOT_FOUND))?;
            let binding:Binding=tx.fetch_optional(BINDING,(self.item,self.user,task)).await?.ok_or_else(||denied(UNBOUND))?;
            if name=="create_delivery"{
                if issue.status=="completed"{return Err(denied("TODO is already completed"))}
                let view=self.create(tx,Some(&binding),args,chat.as_ref(),&new_id,None).await?;
                return Ok((view,None))
            }
            let draft=self.draft(tx,id,&binding).await?;
            let lock = if manifest.is_some() { " FOR UPDATE" } else { "" };
            let assets:Vec<Asset>=tx.fetch_all(format!("{ASSETS} AND delivery_id=? ORDER BY relative_path,id{lock}"),(id,)).await?;
            match name{
                "discard_delivery_draft"=>{
                    if draft.created_by_user_id!=self.user{return Err(denied("Only the creator can discard a draft"))}
                    removed.push(draft.markdown_object_key.clone());
                    removed.extend(draft.chat().map(str::to_owned));
                    removed.extend(assets.into_iter().map(|a|a.object_key));
                    tx.execute("DELETE FROM loop_items WHERE resource_type='delivery_asset' AND delivery_id=?",(id,)).await?;
                    tx.execute("DELETE FROM loop_items WHERE resource_type='delivery' AND id=? AND status='draft'",(id,)).await?;
                    Ok((json!({"discarded":true}),None))
                }
                "upload_delivery_asset"=>Ok((self.upload(http, tx,&draft,&assets,args,&mut written).await?,None)),
                _=>{
                    let staged = manifest.as_mut().ok_or_else(|| denied(MISMATCH))?;
                    let view=self.finalize(tx,draft,&issue,&assets,Some(&binding),staged).await?;
                    let recipients = change_recipients_for_item_on(
                    &mut &mut *tx,
                    self.item,
                    self.project.to_owned(),
                    issue.version+1,
                    i64::from(issue.created_by_user_id.unwrap_or_default()),
                    i64::from(self.user),
                    ).await?;
                    Ok((view,Some((recipients,issue.status!="completed"))))
                }
            }
        }).await;
        if result.is_err()
            && let Some(staged) = manifest
        {
            staged.cleanup(self.mysql, http).await;
        }
        let cleanup = if result.is_err() { &written } else { &removed };
        delivery_update::cleanup(
            http,
            &cleanup.iter().map(String::as_str).collect::<Vec<_>>(),
        )
        .await;
        let (view, changes) = match result {
            Ok(v) => v,
            Err(e) => return write_error(e),
        };
        if let Some((recipients, wake)) = changes {
            queue_item_changes(
                scan.queue.redis.clone(),
                self.item,
                recipients,
                "delivery_finalized",
            );
            if wake
                && let Err(error) =
                    crate::background_jobs::robot::consume_queues_background(scan).await
            {
                tracing::warn!(%error,"delivery queue notification failed");
            }
        }
        Ok(view)
    }
    fn prefix(&self, id: &str) -> String {
        format!(
            "projects/{}/loop-items/{}/deliveries/{id}",
            self.public, self.item
        )
    }
    async fn put(
        &self,
        http: &brz_http::Client,
        keys: &mut Vec<String>,
        key: String,
        data: &[u8],
    ) -> MysqlResult<()> {
        keys.push(key.clone());
        delivery_storage::write_object(http, &key, data)
            .await
            .map_err(|_| denied(STORE))
    }
    async fn draft(
        &self,
        tx: &mut impl MysqlTransaction,
        id: &str,
        binding: &Binding,
    ) -> MysqlResult<Delivery> {
        let row: Delivery = tx
            .fetch_optional(format!("{DELIVERY} AND id=? FOR UPDATE"), (self.item, id))
            .await?
            .ok_or_else(|| denied(MISMATCH))?;
        if row.status != "draft" || row.source_task_binding_id.as_deref() != Some(&binding.id) {
            return Err(denied(DRAFT));
        }
        Ok(row)
    }
    async fn create(
        &self,
        tx: &mut impl MysqlTransaction,
        binding: Option<&Binding>,
        args: &Value,
        chat: Option<&Value>,
        id: &str,
        shared: Option<&crate::background_jobs::project::runtime_rpc::SharedTask>,
    ) -> MysqlResult<Value> {
        let prefix = self.prefix(id);
        let markdown = format!("{prefix}/markdown.md");
        let chat_key = format!("{prefix}/chat.json");
        let md = arg(args, "markdown");
        let mut meta = json!({"has_notes":!md.trim().is_empty(),"message_count":delivery_update::message_count(chat)});
        if let Some(task) = shared {
            meta["shared_task"] = json!({"id": task.id, "claim":task.claim});
        }
        let snapshot = binding.map(|binding| {
        let mut snapshot = json!({"taskId":binding.task_id,"deviceId":binding.device_id,"userId":shared.map_or(i64::from(self.user), |task|task.owner),"backendTaskId":self.task});
        let labels = metadata(&binding.metadata);
        for (source, dest) in [
            ("human_assignment_id", "humanAssignmentId"),
            ("dispatch_id", "dispatchId"),
            ("dispatch_round_id", "dispatchRoundId"),
            ("assignment_id", "assignmentId"),
        ] {
            if !arg(&labels, source).is_empty() {
                snapshot[dest] = labels[source].clone()
            }
        }
        snapshot
        });
        let required = loop_node_storage::required_columns(tx).await?;
        let sql = loop_node_storage::insert_sql(
            &[
                "id",
                "resource_type",
                "project_space",
                "loop_item_id",
                "created_by_user_id",
                "source_task_binding_id",
                "source_task_snapshot",
                "metadata",
                "markdown_object_key",
                "chat_object_key",
                "status",
                "title",
                "description",
                "sort_order",
                "assignee_agent_id",
                "next_item_number",
                "version",
                "created_at",
                "updated_at",
            ],
            &[
                "?",
                "'delivery'",
                "'default'",
                "?",
                "?",
                "?",
                "?",
                "?",
                "?",
                "?",
                "'draft'",
                "?",
                "''",
                "0",
                "''",
                "1",
                "1",
                "UTC_TIMESTAMP()",
                "UTC_TIMESTAMP()",
            ],
            &required,
        );
        let chat_key = chat
            .map(|_| chat_key.as_str())
            .or_else(|| required.contains("chat_object_key").then_some(""));
        tx.execute(
            sql,
            (
                id,
                self.item,
                self.user,
                binding
                    .map(|b| b.id.as_str())
                    .or_else(|| required.contains("source_task_binding_id").then_some("")),
                snapshot.map(|v| v.to_string()).or_else(|| {
                    required
                        .contains("source_task_snapshot")
                        .then(|| "{}".into())
                }),
                meta.to_string(),
                markdown.as_str(),
                chat_key,
                arg(args, "title").trim(),
            ),
        )
        .await?;
        let existing:Option<(String,)>=tx.fetch_optional(
            "SELECT id FROM loop_items WHERE resource_type='collaborator' AND loop_item_id=? AND user_id=? LIMIT 1",
            (self.item,self.user)
        ).await?;
        if existing.is_none() {
            let sql = loop_node_storage::insert_sql(
                &[
                    "id",
                    "resource_type",
                    "project_space",
                    "loop_item_id",
                    "user_id",
                    "added_by_user_id",
                    "source",
                    "description",
                    "sort_order",
                    "assignee_agent_id",
                    "next_item_number",
                    "version",
                    "created_at",
                    "updated_at",
                ],
                &[
                    "?",
                    "'collaborator'",
                    "'default'",
                    "?",
                    "?",
                    "?",
                    "'delivery'",
                    "''",
                    "0",
                    "''",
                    "1",
                    "1",
                    "UTC_TIMESTAMP()",
                    "UTC_TIMESTAMP()",
                ],
                &required,
            );
            tx.execute(sql, (new_uuid(), self.item, self.user, self.user))
                .await?;
        }
        let row: Delivery = tx
            .fetch_optional(format!("{DELIVERY} AND id=?"), (self.item, id))
            .await?
            .ok_or_else(|| denied(MISMATCH))?;
        Ok(row.view(&[]))
    }
    async fn upload(
        &self,
        http: &brz_http::Client,
        tx: &mut impl MysqlTransaction,
        row: &Delivery,
        assets: &[Asset],
        args: &Value,
        written: &mut Vec<String>,
    ) -> MysqlResult<Value> {
        let raw = arg(args, "relative_path");
        let path = snapshots::relative_path(raw).map_err(denied)?;
        if assets.iter().any(|a| a.relative_path == path) {
            return Err(denied("Asset path already exists"));
        }
        let bytes = decode(args).map_err(denied)?;
        if bytes.len() > max_size() {
            return Err(denied("Delivery asset is too large"));
        }
        let id = new_uuid();
        let key = format!("{}/files/{path}", self.prefix(&row.id));
        self.put(http, written, key.clone(), &bytes).await?;
        let display = arg(args, "display_name");
        let display = if display.is_empty() { raw } else { display };
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let sql =
            delivery_update::asset_insert_sql(&loop_node_storage::required_columns(tx).await?);
        tx.execute(
            sql,
            (
                id.as_str(),
                self.project,
                self.item,
                row.id.as_str(),
                display,
                path.as_str(),
                key.as_str(),
                mime(args),
                bytes.len() as i64,
                digest.as_str(),
            ),
        )
        .await?;
        Ok(
            json!({"id":id,"kind":"file","display_name":display,"relative_path":path,"content_type":mime(args),"size_bytes":bytes.len(),"sha256":digest}),
        )
    }
    async fn finalize(
        &self,
        tx: &mut impl MysqlTransaction,
        row: Delivery,
        issue: &Issue,
        assets: &[Asset],
        binding: Option<&Binding>,
        manifest: &mut StagedManifest,
    ) -> MysqlResult<Value> {
        manifest.verify(&row, assets)?;
        if let Some(binding) = binding {
            self.bind_changes(tx, binding, &manifest.results).await?;
        }
        let key = manifest.key.as_str();
        let mut meta = metadata(&row.metadata);
        meta["fulfillments"] = Value::Array(std::mem::take(&mut manifest.results));
        if arg(&meta, "delivery_correlation_id").is_empty() {
            meta["delivery_correlation_id"] = json!(new_uuid())
        }
        tx.execute("UPDATE loop_items SET metadata=?,manifest_object_key=?,status='delivered',delivered_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP() WHERE id=? AND resource_type='delivery' AND status='draft'",(meta.to_string(),key,row.id.as_str())).await?;
        let mut updated = metadata(&issue.metadata);
        let next = updated["content_revision"].as_i64().unwrap_or(1).max(1) + 1;
        updated["content_revision"] = json!(next);
        if !updated["read_revisions"].is_object() {
            updated["read_revisions"] = json!({})
        }
        updated["read_revisions"][self.user.to_string()] = json!(next);
        // Task timestamps use the database session zone, unlike delivery timestamps.
        tx.execute(
            "UPDATE loop_items SET current_delivery_id=?,metadata=?,version=version+1,updated_at=now() \
             WHERE id=? AND resource_type='task'",
            (row.id.as_str(), updated.to_string(), self.item),
        )
        .await?;
        let final_row: Delivery = tx
            .fetch_optional(format!("{DELIVERY} AND id=?"), (self.item, row.id.as_str()))
            .await?
            .ok_or_else(|| denied(MISMATCH))?;
        Ok(final_row.view(assets))
    }
}
