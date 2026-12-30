// SPDX-License-Identifier: Apache-2.0

//! Board MCP reads. Each batch entry and cursor page is authorized afresh.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE};
use chrono::Utc;
use wegent_project_coordination::{cloud_projects, loop_tasks};

mod filters;
mod queries;

struct Reader<'a> {
    projects: &'a wegent_project_coordination::ProjectState,
    scan: &'a QueueScan,
    user: &'a UserRow,
    context: &'a Context,
}

fn digest(mut value: Value) -> String {
    value.sort_all_objects();
    wegent_storage::s3_signing::hex_sha256(
        crate::json_compat::python_json_compact(&value).as_bytes(),
    )
}

fn encode(value: Value) -> String {
    URL_SAFE.encode(value.to_string())
}
fn decode(cursor: &Value) -> ToolResult<Value> {
    let bytes = URL_SAFE
        .decode(cursor.as_str().ok_or("Invalid cursor")?)
        .map_err(|_| "Invalid cursor")?;
    serde_json::from_slice(&bytes).map_err(|_| "Invalid cursor")
}
fn text_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}
fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
fn page_limit(args: &Value, default: usize, max: usize) -> usize {
    args["limit"]
        .as_u64()
        .map_or(default, |n| n as usize)
        .clamp(1, max)
}
fn now() -> f64 {
    Utc::now().timestamp_micros() as f64 / 1_000_000.0
}

/// Python `str.casefold()` full Unicode case folding for text matching and
/// ordering (for example `Straße` matches `STRASSE`).
pub(super) fn casefold(value: &str) -> String {
    unicase::UniCase::new(value).to_folded_case()
}

pub(super) async fn execute(
    projects: &wegent_project_coordination::ProjectState,
    scan: &QueueScan,
    user: &UserRow,
    context: &Context,
    name: &str,
    args: &Value,
) -> ToolResult<Value> {
    let reader = Reader {
        projects,
        scan,
        user,
        context,
    };
    if context.executor
        && !matches!(
            name,
            "get_board_item"
                | "list_board_item_comments"
                | "batch_get_board_items"
                | "batch_list_board_item_comments"
        )
    {
        return Ok(member_error(
            "scope_violation",
            "This operation requires a manager",
        ));
    }
    match name {
        "list_spaces" => reader.list_spaces(args).await,
        "search_board_items" | "aggregate_board_items" => {
            reader.query(args, name == "aggregate_board_items").await
        }
        "get_assignment_candidates" => {
            reader
                .candidates(context.project_id(text_field(args, "space_id"))?, &[])
                .await
        }
        "get_board_item" | "list_board_item_comments" => {
            let id = context.project_id(text_field(args, "space_id"))?;
            let target = reader.resolve_item(text_field(args, "item_id"))?;
            let item = reader
                .authorized_item(id, target, name == "get_board_item")
                .await?;
            if name == "get_board_item" {
                return Ok(item);
            }
            let after = args["after_sequence"].as_i64().unwrap_or_default().max(0);
            Ok(json!(
                crate::project_activity_comments::board_comments(
                    &projects.mysql,
                    &scan.queue.auth,
                    &projects.attachment_http,
                    user,
                    &id.to_string(),
                    target,
                    after,
                    page_limit(args, 200, 500) as i64
                )
                .await
                .map_err(unavailable)?
            ))
        }
        _ => reader.batch(name, args).await,
    }
}

impl Reader<'_> {
    fn owner(&self) -> String {
        digest(json!([
            self.user.id,
            self.context.task_id,
            self.context
                .board_scope
                .clone()
                .unwrap_or_else(|| json!({}))
        ]))
    }
    fn space_id(&self, space: &Value) -> ToolResult<i64> {
        if space["project_store"] != "backend" {
            return Err("This MCP server cannot access local devices");
        }
        self.context.project_id(text_field(space, "space_id"))
    }
    fn resolve_item<'a>(&'a self, requested: &'a str) -> ToolResult<&'a str> {
        if !requested.is_empty() {
            return Ok(requested);
        }
        self.context
            .board_scope
            .as_ref()
            .and_then(|s| s["item_id"].as_str())
            .filter(|id| !id.is_empty())
            .ok_or("item_id is required")
    }
    async fn authorized_item(&self, id: i64, target: &str, detail: bool) -> ToolResult<Value> {
        let permission = access(&self.projects.mysql, id, self.user.id).await?;
        if self.context.executor {
            let bound = self.resolve_item("")?;
            if bound != target
                && self.item(&permission, id, bound, false).await?["parent_id"] != target
            {
                return Err(NOT_FOUND);
            }
        }
        self.item(&permission, id, target, detail).await
    }
    async fn item(
        &self,
        permission: &ProjectAccess,
        id: i64,
        target: &str,
        detail: bool,
    ) -> ToolResult<Value> {
        let project = &permission.project;
        let user = self.user;
        let projects = self.projects;
        if matches!(project.task_provider().as_str(), "github" | "gitlab") {
            let ctx = brz_http_server::Context::current();
            let http = projects.attachment_http.with_context(&ctx);
            let reads = wegent_project_coordination::ExternalIssueReads {
                mysql: &projects.mysql,
                attachment_http: &http,
                jwt_key: &projects.jwt_key,
            };
            return Ok(json!(
                loop_tasks::external_item(&reads, project, target, user, detail)
                    .await
                    .map_err(|_| NOT_FOUND)?
            ));
        }
        let live = wegent_project_coordination::project_store::scheduled::LIVE;
        let sql = format!(
            "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id=? AND loop_items.cloud_project_id=? AND loop_items.resource_type='task' AND {live}"
        );
        let row: TaskItemFullRow = projects
            .mysql
            .fetch_optional(sql, (target, project.id.as_str()))
            .await
            .map_err(unavailable)?
            .ok_or(NOT_FOUND)?;
        let access = loop_tasks::item_access::require_item_access(&projects.mysql, &row, user.id)
            .await
            .map_err(|_| NOT_FOUND)?;
        let reads = LoopItemReads {
            mysql: &projects.mysql,
            user_reader: projects.user_reader.as_ref(),
        };
        let visibility = project.visibility();
        let facts = ProjectFacts {
            number: id,
            visibility: &visibility,
            provider_is_local: project.task_provider() == "local",
            default_issue_security: project.default_issue_security(),
        };
        if access.invited_only {
            return Ok(json!(
                loop_tasks::item_response::response_values_for_invited_item(
                    &reads, &row, user, &facts
                )
                .await
                .map_err(unavailable)?
            ));
        }
        Ok(json!(
            response_values(&reads, &row, user, &facts, Some(permission))
                .await
                .map_err(unavailable)?
        ))
    }

    async fn candidates(&self, id: i64, types: &[Value]) -> ToolResult<Value> {
        let permission = access(&self.projects.mysql, id, self.user.id).await?;
        let mut result = json!({});
        let selected = |kind: &str| types.is_empty() || types.iter().any(|x| x == kind);
        let mysql = &self.projects.mysql;
        if selected("user") {
            let members =
                wegent_project_coordination::board_snapshot::members::list_project_members(
                    mysql,
                    &permission.project,
                    id,
                    permission.workspace_id,
                    self.user.id,
                )
                .await
                .map_err(unavailable)?;
            result["members"] = members
                .iter()
                .map(|v| {
                    json!({
                        "id":v.user_id, "name":v.user_name, "role":v.role,
                        "capability":v.capability_description
                    })
                })
                .collect();
        }
        if selected("agent") {
            let agents = BoardSnapshotRepository::new(mysql)
                .list_agents(&id.to_string(), false)
                .await
                .map_err(unavailable)?;
            result["robots"] = agents
                .iter()
                .filter(|row| {
                    row.created_by_user_id == Some(self.user.id) || row.bot_config().not_private()
                })
                .map(|row| {
                    let name = row
                        .title
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .or(row.name.as_deref())
                        .filter(|s| !s.is_empty())
                        .unwrap_or("AI");
                    json!({"id":row.id,"name":name,"runtime":row.bot_config().runtime(),
                        "capability":row.description.as_deref().unwrap_or_default()})
                })
                .collect();
        }
        if selected("group") {
            result["groups"] = if let Some(workspace) = permission.workspace_id {
                let groups = cloud_projects::project_group_candidates(mysql, id, workspace)
                    .await
                    .map_err(unavailable)?;
                groups
                    .into_iter()
                    .map(|group| {
                        json!({
                            "id": group.id,
                            "name": group.name,
                            "capability": group.capability
                        })
                    })
                    .collect()
            } else {
                json!([])
            };
        }
        Ok(result)
    }

    async fn batch(&self, name: &str, args: &Value) -> ToolResult<Value> {
        let candidates = name == "batch_get_assignment_candidates";
        let entries = array(&args[if candidates { "spaces" } else { "items" }]);
        if !candidates {
            let mut ids = std::collections::HashSet::new();
            if entries
                .iter()
                .any(|entry| !ids.insert(text_field(entry, "request_id")))
            {
                return Ok(member_error(
                    "invalid_request",
                    "request_id must be unique within a batch",
                ));
            }
        }
        let mut results = Vec::new();
        let mut succeeded = 0;
        for (index, entry) in entries.iter().enumerate() {
            let request = if candidates {
                json!(index.to_string())
            } else {
                entry["request_id"].clone()
            };
            let value = if candidates {
                match self.space_id(entry) {
                    Ok(id) => self.candidates(id, array(&args["types"])).await,
                    Err(e) => Err(e),
                }
            } else {
                self.batch_item(name, args, entry).await
            };
            let mut row = json!({"request_id":request});
            match value {
                Ok(value) => {
                    succeeded += 1;
                    if candidates {
                        row["space"] = entry.clone()
                    } else {
                        row["target"] = entry["target"].clone()
                    }
                    row["state"] = json!("succeeded");
                    row["result"] = value;
                }
                Err(error) => {
                    row["target"] = entry["target"].clone();
                    row["state"] = json!("failed");
                    row["committed"] = json!(false);
                    let (code, message) = match error {
                        "Invalid comment cursor" => ("cursor_expired", error),
                        "Only after mode accepts a cursor" => ("invalid_request", error),
                        "This MCP server cannot access local devices"
                        | "This source does not provide complete Issue activity history" => {
                            ("unsupported_operation", error)
                        }
                        _ => ("not_found", "Target is unavailable"),
                    };
                    row["error"] = member_error(code, message)["error"].take();
                }
            }
            results.push(row);
        }
        Ok(
            json!({"counts":{"total":entries.len(),"succeeded":succeeded,"failed":entries.len()-succeeded,"not_executed":0,"unknown":0},"results":results}),
        )
    }

    async fn batch_item(&self, name: &str, args: &Value, entry: &Value) -> ToolResult<Value> {
        let target = &entry["target"];
        let id = self.space_id(&target["space"])?;
        let key = text_field(target, "item_id");
        if name == "batch_list_board_item_comments" {
            if matches!(
                access(&self.projects.mysql, id, self.user.id)
                    .await?
                    .project
                    .task_provider()
                    .as_str(),
                "github" | "gitlab"
            ) {
                return Err("This source does not provide complete Issue activity history");
            }
            self.authorized_item(id, key, false).await?;
            return self.comments(id, key, entry).await;
        }
        let item = self.authorized_item(id, key, true).await?;
        let mut sections = json!({});
        let file_args = json!({"space_id":id.to_string(),"item_id":key});
        for section in array(&args["include"]).iter().filter_map(Value::as_str) {
            let result = match section {
                "permissions" => Ok(item
                    .get("permissions")
                    .cloned()
                    .unwrap_or_else(|| json!({}))),
                "attachment_metadata" | "delivery_summaries" => {
                    let action = if section == "attachment_metadata" {
                        "list_item_attachments"
                    } else {
                        "list_deliveries"
                    };
                    files::execute(
                        self.projects,
                        self.scan,
                        self.user,
                        self.context,
                        action,
                        &file_args,
                    )
                    .await
                }
                _ => Err(NOT_FOUND),
            };
            sections[section] = match result {
                Ok(value) if value.get("error").is_none() => {
                    json!({"state":"complete","value":value})
                }
                _ => json!({"state":"unavailable"}),
            };
        }
        Ok(json!({"item":item,"sections":sections}))
    }
    async fn comments(&self, id: i64, key: &str, entry: &Value) -> ToolResult<Value> {
        let binding = digest(json!([self.owner(), entry["target"]]));
        let (after, from_start) = comment_cursor(entry, &binding)?;
        let latest = entry["mode"] == "latest";
        let limit = page_limit(entry, 100, 500);
        let window = if latest {
            0
        } else if after == 0 {
            -1
        } else {
            after
        };
        let mut rows = crate::project_activity_comments::board_comments(
            &self.projects.mysql,
            &self.scan.queue.auth,
            &self.projects.attachment_http,
            self.user,
            &id.to_string(),
            key,
            window,
            limit as i64 + 1,
        )
        .await
        .map_err(unavailable)?;
        let extra = rows.len() > limit;
        let earlier = if latest {
            if extra {
                rows.remove(0);
            }
            extra
        } else {
            rows.truncate(limit);
            let sql = "SELECT id FROM project_chat_messages WHERE project_id=? AND task_id=? AND id<=? \
                AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) LIMIT 1";
            after > 0
                && self
                    .projects
                    .mysql
                    .fetch_optional::<_, _, (i64,)>(sql, (id.to_string(), key, after))
                    .await
                    .map_err(unavailable)?
                    .is_some()
        };
        let later = !latest && extra;
        let cursor=rows.last().map(|row|encode(json!({"target":binding,"after":row["sequence_number"],"history_from_start":from_start,"expires_at":now()+600.0})));
        Ok(
            json!({"comments":rows,"has_earlier":earlier,"has_later":later,"history_complete":from_start&&!later,"next_cursor":cursor}),
        )
    }
}

fn comment_cursor(entry: &Value, binding: &str) -> ToolResult<(i64, bool)> {
    if entry["mode"] != "after" {
        if !text_field(entry, "cursor").is_empty() {
            return Err("Only after mode accepts a cursor");
        }
        return Ok((0, entry["mode"] == "oldest"));
    }
    const INVALID: &str = "Invalid comment cursor";
    let cursor = decode(&entry["cursor"]).map_err(|_| INVALID)?;
    if cursor["target"] != binding || cursor["expires_at"].as_f64().unwrap_or_default() < now() {
        return Err(INVALID);
    }
    Ok((
        cursor["after"]
            .as_i64()
            .filter(|v| *v >= 0)
            .ok_or(INVALID)?,
        cursor["history_from_start"].as_bool().ok_or(INVALID)?,
    ))
}

pub(super) async fn get_item(
    projects: &wegent_project_coordination::ProjectState,
    scan: &QueueScan,
    user: &UserRow,
    context: &Context,
    id: i64,
    key: &str,
) -> ToolResult<Value> {
    context.project_id(&id.to_string())?;
    Reader {
        projects,
        scan,
        user,
        context,
    }
    .authorized_item(id, key, true)
    .await
}
