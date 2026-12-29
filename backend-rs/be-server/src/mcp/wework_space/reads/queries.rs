// SPDX-License-Identifier: Apache-2.0

//! Short-lived, principal-bound materialized scans shared across MCP replicas.
use super::*;
use crate::issue_write_schema::LoopNodeSchema;
use brz_mysql::{Json, MysqlTransaction};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::{
    collections::{BTreeMap, HashSet},
    time::{Duration, Instant},
};
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;

const MAX_BYTES: usize = 64 * 1024 * 1024;
const TTL: i64 = 600;
const EXPIRED: &str = "Query expired or is unavailable";
const SCOPE_CHANGED: &str = "Query visibility changed; start a new query";
const OVER_BUDGET: &str = "Narrow the query projection or scope";
const CAPACITY: &str = "Query capacity exceeded; wait for expiry";

fn token() -> ToolResult<String> {
    let mut bytes = [0; 24];
    getrandom::getrandom(&mut bytes).map_err(unavailable)?;
    Ok(URL_SAFE.encode(bytes))
}

fn visibility(items: &[Value]) -> Value {
    let mut visible = json!({});
    for item in items {
        visible[text_field(item, "id")] = item["permissions"].clone();
    }
    visible
}

fn still_visible(guard: &Value, items: &[Value]) -> bool {
    let current = visibility(items);
    guard["visible"].as_object().is_some_and(|saved| {
        saved
            .iter()
            .all(|(id, permissions)| current.get(id) == Some(permissions))
    })
}

fn offset(cursor: &Value, binding: &str) -> Option<usize> {
    let value = decode(cursor).ok()?;
    if value["binding"] != binding {
        return None;
    }
    value["offset"].as_u64()?.try_into().ok()
}

struct Scan {
    id: String,
    version: Option<i64>,
    data: Value,
}

impl Reader<'_> {
    async fn discover(&self, args: &Value) -> ToolResult<Vec<Value>> {
        let query = casefold(text_field(args, "query"));
        let workspace = text_field(args, "workspace_id");
        let project = self
            .context
            .project
            .as_deref()
            .map(|id| id.parse::<i64>())
            .transpose()
            .map_err(|_| NOT_FOUND)?;
        let workspace_filter = match workspace {
            "" => None,
            value => match value.parse::<i64>() {
                Ok(id) => Some(id),
                Err(_) => return Ok(Vec::new()),
            },
        };
        let projects = self
            .projects
            .mysql
            .with_transaction(async |tx| {
                cloud_projects::collaboration_access::authorized_projects_on(
                    &mut &mut *tx,
                    self.user.id,
                    project,
                    workspace_filter,
                )
                .await
            })
            .await
            .map_err(unavailable)?;
        let mut result = Vec::new();
        for project in projects {
            if self
                .context
                .project
                .as_ref()
                .is_some_and(|id| id != &project.project.id)
            {
                continue;
            }
            let row = project.project;
            let name = row.name.as_deref().unwrap_or_default();
            if (!workspace.is_empty() && project.workspace.id != workspace)
                || !casefold(name).contains(&query)
            {
                continue;
            }
            let metadata = row.metadata.as_ref().and_then(|m| m.0.value.as_ref());
            let tags = metadata
                .and_then(|m| m.tags.as_ref())
                .map(|tags| tags.to_value())
                .unwrap_or_else(|| json!([]));
            result.push(json!({
                "space":{"project_store":"backend","space_id":row.id},
                "workspace_id":project.workspace.id,"id":row.id,"name":name,
                "project_key":row.project_key,"version":row.version,
                "description":row.description.as_deref().unwrap_or_default(),
                "task_provider":metadata.and_then(|m|m.task_provider.as_deref()).unwrap_or("local"),
                "membership_mode":metadata.map_or("inherit",|m|m.membership_mode()),"tags":tags
            }));
        }
        result.sort_by(|a, b| text_field(a, "id").cmp(text_field(b, "id")));
        Ok(result)
    }
    pub(super) async fn list_spaces(&self, args: &Value) -> ToolResult<Value> {
        let binding = digest(json!([self.owner(), args["query"], args["workspace_id"]]));
        let start = match args.get("cursor") {
            None => 0,
            Some(cursor) => match offset(cursor, &binding) {
                Some(n) => n,
                None => return Ok(member_error("cursor_expired", "Invalid discovery cursor")),
            },
        };
        let rows = self.discover(args).await?;
        let limit = page_limit(args, 50, 200);
        let end = start.saturating_add(limit);
        let cursor = (end < rows.len()).then(|| encode(json!({"binding":binding,"offset":end})));
        Ok(
            json!({"items":&rows[start.min(rows.len())..end.min(rows.len())],"next_cursor":cursor,"matched_total":rows.len(),"coverage":{"complete":true}}),
        )
    }

    async fn start(&self, args: &Value) -> ToolResult<Scan> {
        let scope = &args["scope"];
        let mut spaces: Vec<_> = if scope["kind"] == "projects" {
            array(&scope["spaces"]).to_vec()
        } else {
            self.discover(scope)
                .await?
                .into_iter()
                .map(|mut v| v["space"].take())
                .collect()
        };
        let mut seen = HashSet::new();
        spaces.retain(|space| seen.insert(digest(space.clone())));
        Ok(Scan {
            id: token()?,
            version: None,
            data: json!({"owner":self.owner(),"expires":now()+TTL as f64,"filters":args,"spaces":spaces,"position":0,"items":[],"guards":[],"sources":[],"cursor_key":token()?}),
        })
    }
    async fn load(&self, id: &str) -> ToolResult<Scan> {
        let user = self.user.id;
        let sql = "SELECT version,metadata FROM loop_items WHERE id=? AND kind='board_query' \
            AND created_by_user_id=?";
        let row: Option<(i64, Json<Value>)> = self
            .projects
            .mysql
            .with_transaction(async |tx| tx.fetch_optional(sql, (id, user)).await)
            .await
            .map_err(unavailable)?;
        let (version, Json(data)) = row.ok_or(EXPIRED)?;
        if data["owner"] != self.owner() || data["expires"].as_f64().unwrap_or_default() < now() {
            return Err(EXPIRED);
        }
        Ok(Scan {
            id: id.to_owned(),
            version: Some(version),
            data,
        })
    }
    async fn guard_valid(&self, guard: &Value) -> ToolResult<bool> {
        let id = self.space_id(&guard["space"])?;
        let permission = access(&self.projects.mysql, id, self.user.id).await?;
        let provider = permission.project.task_provider();
        if guard
            .get("provider")
            .is_some_and(|saved| saved != provider.as_str())
        {
            return Ok(false);
        }
        // External visibility belongs to the provider. Legacy snapshots also
        // lack a role guard and need the original per-item permission check.
        if guard.get("ids").is_none() || matches!(provider.as_str(), "github" | "gitlab") {
            let rows = list(
                &self.projects.mysql,
                &self.scan.queue.auth,
                &self.projects.user_reader,
                &self.projects.attachment_http,
                self.user,
                id,
                false,
            )
            .await?;
            return Ok(still_visible(guard, array(&rows)));
        }
        // Native permissions depend on the current project role. Re-run the
        // same live/related predicate as list() without projecting Issue details.
        if guard["role"] != permission.role {
            return Ok(false);
        }
        let live = wegent_project_coordination::project_store::scheduled::LIVE;
        let mut sql = format!(
            "SELECT loop_items.id FROM loop_items WHERE loop_items.cloud_project_id=? \
            AND loop_items.resource_type='task' AND {live}"
        );
        if !has_permission(&permission.role, "Maintainer") {
            sql.push_str(&visible_item_filter_sql(
                self.user.id,
                permission.project.default_issue_security(),
            ));
        }
        let ids: Vec<(String,)> = self
            .projects
            .mysql
            .with_transaction(async |tx| tx.fetch_all(sql.as_str(), (id.to_string(),)).await)
            .await
            .map_err(unavailable)?;
        let visible: HashSet<_> = ids.iter().map(|(key,)| key.as_str()).collect();
        Ok(array(&guard["ids"])
            .iter()
            .all(|id| id.as_str().is_some_and(|key| visible.contains(key))))
    }

    async fn check_guards(&self, scan: &Scan) -> ToolResult<()> {
        for guard in array(&scan.data["guards"]) {
            let permitted = self.guard_valid(guard).await.unwrap_or(false);
            if !permitted {
                self.projects.mysql.execute("DELETE FROM loop_items WHERE id=? AND kind='board_query' AND created_by_user_id=?",(scan.id.as_str(),self.user.id)).await.map_err(unavailable)?;
                return Err(SCOPE_CHANGED);
            }
        }
        Ok(())
    }

    // Never hold a connection across a provider scan. Compare the version
    // in the update to prevent concurrent requests from erasing cursors.
    async fn save(&self, scan: &Scan) -> ToolResult<()> {
        let user = self.user.id;
        let id = scan.id.as_str();
        if scan.data["expires"].as_f64().unwrap_or_default() < now() {
            return Err(EXPIRED);
        }
        let bytes = wegent_python_compat::py_json::python_dumps(&scan.data);
        if bytes.len() > MAX_BYTES {
            return Err(OVER_BUDGET);
        }
        self.projects.mysql.with_transaction(async |tx| {
            if let Some(version)=scan.version {
                let changed=tx.execute(
                    "UPDATE loop_items SET metadata=?,version=version+1,updated_at=now() \
                    WHERE id=? AND kind='board_query' AND created_by_user_id=? AND version=?",
                    (bytes.as_str(),id,user,version)
                ).await?;
                if changed.rows_affected!=1{return Ok(Err(EXPIRED))}
            }else{
                tx.execute(
                    "DELETE FROM loop_items WHERE kind='board_query' \
                    AND created_at < DATE_SUB(UTC_TIMESTAMP(),INTERVAL 600 SECOND) LIMIT 32",()
                ).await?;
                let (count,):(i64,)=tx.fetch_one(
                    "SELECT COUNT(*) FROM loop_items WHERE kind='board_query' AND created_by_user_id=? AND created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 600 SECOND)",
                    (user,)
                ).await?;
                if count>=128{return Ok(Err(CAPACITY))}
                let schema=LoopNodeSchema::load(tx).await?;
                let fields=BTreeMap::from([
                    ("id",quote(id)),("resource_type",quote("node")),
                    ("kind",quote("board_query")),("created_by_user_id",user.to_string()),
                    ("metadata",quote(&bytes))
                ]);
                schema.insert(tx,fields).await?;
            }
            Ok(Ok(()))
        }).await.map_err(unavailable)?
    }

    async fn source(
        &self,
        space: &Value,
        filters: &Value,
        source: &mut Value,
    ) -> ToolResult<(Vec<Value>, Value)> {
        let id = self.space_id(space)?;
        let permission = access(&self.projects.mysql, id, self.user.id).await?;
        if matches!(
            permission.project.task_provider().as_str(),
            "github" | "gitlab"
        ) {
            source["state"] = json!("partial");
            source["reason"] = json!("provider_snapshot_incomplete");
        }
        if filters.get("include_archived").is_some() {
            return Err("unsupported_filter");
        }
        let mine = filters["participation"] == "mine";
        let result = list(
            &self.projects.mysql,
            &self.scan.queue.auth,
            &self.projects.user_reader,
            &self.projects.attachment_http,
            self.user,
            id,
            mine,
        )
        .await?;
        let items = if mine {
            array(&result["items"])
        } else {
            array(&result)
        };
        let all;
        let board = if mine && filters.get("has_children").is_some() {
            all = list(
                &self.projects.mysql,
                &self.scan.queue.auth,
                &self.projects.user_reader,
                &self.projects.attachment_http,
                self.user,
                id,
                false,
            )
            .await?;
            array(&all)
        } else {
            items
        };
        let provider = permission.project.task_provider();
        let guard = if matches!(provider.as_str(), "github" | "gitlab") {
            json!({"space":space,"provider":provider,"visible":visibility(board)})
        } else {
            let ids: Vec<_> = board.iter().map(|item| &item["id"]).collect();
            json!({"space":space,"provider":provider,"role":permission.role,"ids":ids})
        };
        Ok((filters::select(space, items, board, filters), guard))
    }
    async fn scan(&self, data: &mut Value) -> ToolResult<()> {
        let start = Instant::now();
        let mut index = data["position"].as_u64().ok_or(EXPIRED)? as usize;
        while index < array(&data["spaces"]).len() && start.elapsed() < Duration::from_secs(40) {
            let space = &data["spaces"][index];
            let mut source =
                json!({"space":space,"state":"complete","started_at":Utc::now().to_rfc3339()});
            match self.source(space, &data["filters"], &mut source).await {
                Ok((items, guard)) => {
                    data["items"].as_array_mut().ok_or(EXPIRED)?.extend(items);
                    data["guards"].as_array_mut().ok_or(EXPIRED)?.push(guard);
                }
                Err(message) => {
                    let code = match message {
                        "unsupported_filter" => message,
                        "This MCP server cannot access local devices" => "unsupported_operation",
                        _ => "source_unavailable",
                    };
                    source["state"] = json!("unavailable");
                    source["error"] = json!({"code":code});
                }
            }
            source["finished_at"] = json!(Utc::now().to_rfc3339());
            data["sources"].as_array_mut().ok_or(EXPIRED)?.push(source);
            index += 1;
            data["position"] = json!(index);
        }
        Ok(())
    }

    async fn run_query(&self, args: &Value, aggregate: Option<&Value>) -> ToolResult<Value> {
        let cursor = args
            .get("cursor")
            .or_else(|| args.get("continuation_cursor"))
            .map(decode)
            .transpose()
            .map_err(|_| EXPIRED)?;
        let query_id = args["query_id"].as_str();
        let (mut scan, offset) = if let Some(cursor) = cursor {
            let id = cursor["query_id"].as_str().ok_or(EXPIRED)?;
            if query_id.is_some_and(|expected| expected != id) {
                return Err(EXPIRED);
            }
            let scan = self.load(id).await?;
            let offset = scan.position(&cursor, &Value::Null)?;
            (scan, offset)
        } else if let Some(id) = query_id {
            (self.load(id).await?, 0)
        } else {
            (self.start(args).await?, 0)
        };
        self.check_guards(&scan).await?;
        let changed = scan.version.is_none() || scan.data["sorted"] != true;
        if changed {
            self.scan(&mut scan.data).await?;
            if scan.data.get("cursor_key").is_none() {
                scan.data["cursor_key"] = json!(token()?);
            }
            scan.sort_ready()?;
        }
        let result = scan.page(args, aggregate, offset)?;
        if changed {
            self.save(&scan).await?;
        }
        Ok(result)
    }

    pub(super) async fn query(&self, args: &Value, aggregate: bool) -> ToolResult<Value> {
        let search;
        let values = if aggregate {
            if args.get("query_id").is_some() == args.get("search").is_some() {
                return Ok(member_error(
                    "invalid_request",
                    "Provide query_id or search, exclusively",
                ));
            }
            if let Some(values) = args.get("search") {
                if let Err(msg) = catalog::validate("search_board_items", values) {
                    return Ok(member_error("invalid_request", &msg));
                }
                values
            } else {
                search = json!({"query_id":args["query_id"]});
                &search
            }
        } else {
            args
        };
        if let Err(message) = filters::validate(values) {
            return Ok(member_error("invalid_request", message));
        }
        match self.run_query(values, aggregate.then_some(args)).await {
            Err(message) => {
                let code = match message {
                    EXPIRED => "cursor_expired",
                    SCOPE_CHANGED => "query_scope_changed",
                    OVER_BUDGET | CAPACITY => "query_budget_exceeded",
                    "Invalid source timestamp" => "unsupported_sort",
                    _ => return Err(message),
                };
                Ok(member_error(code, message))
            }
            value => value,
        }
    }
}

impl Scan {
    fn sort_ready(&mut self) -> ToolResult<()> {
        if self.data["position"] == array(&self.data["spaces"]).len() && self.data["sorted"] != true
        {
            let filters = self.data["filters"].clone();
            filters::sort(self.data["items"].as_array_mut().ok_or(EXPIRED)?, &filters)?;
            self.data["sorted"] = json!(true);
        }
        Ok(())
    }

    // Keep completed snapshots immutable. The per-query secret remains in
    // storage, binding each opaque cursor to its offset and grouping.
    fn signature(&self, offset: usize, group: &Value) -> ToolResult<Hmac<Sha256>> {
        let key = self.data["cursor_key"].as_str().ok_or(EXPIRED)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).map_err(unavailable)?;
        mac.update(json!([self.id, offset, group]).to_string().as_bytes());
        Ok(mac)
    }
    fn cursor(&self, offset: usize, group: &Value) -> ToolResult<String> {
        let token = URL_SAFE.encode(self.signature(offset, group)?.finalize().into_bytes());
        Ok(encode(
            json!({"query_id":self.id,"offset":offset,"token":token}),
        ))
    }
    fn position(&self, cursor: &Value, group: &Value) -> ToolResult<usize> {
        if cursor["query_id"] != self.id {
            return Err(EXPIRED);
        }
        let token = text_field(cursor, "token");
        if cursor.get("offset").is_none() && group.is_null() {
            return self.data["cursors"][token]
                .as_u64()
                .map(|v| v as usize)
                .ok_or(EXPIRED);
        }
        let offset = cursor["offset"].as_u64().ok_or(EXPIRED)? as usize;
        let bytes = URL_SAFE.decode(token).map_err(|_| EXPIRED)?;
        self.signature(offset, group)?
            .verify_slice(&bytes)
            .map_err(|_| EXPIRED)?;
        Ok(offset)
    }
    fn page(&self, args: &Value, aggregate: Option<&Value>, offset: usize) -> ToolResult<Value> {
        let ready = self.data["position"] == array(&self.data["spaces"]).len();
        let complete = ready
            && array(&self.data["sources"])
                .iter()
                .all(|s| s["state"] == "complete");
        let expires = chrono::DateTime::from_timestamp_micros(
            (self.data["expires"].as_f64().ok_or(EXPIRED)? * 1_000_000.0) as i64,
        )
        .ok_or(EXPIRED)?;
        let mut result = json!({"query_id":self.id,"state":if complete{"ready"}else if ready{"partial"}else{"collecting"},"coverage":{"complete":complete,"sources":self.data["sources"]},"consistency":"materialized_scan","expires_at":expires.to_rfc3339()});
        let items = array(&self.data["items"]);
        if !ready {
            result["items"] = json!([]);
            result["matched_so_far"] = json!(items.len());
            result["continuation_cursor"] = json!(self.cursor(0, &Value::Null)?);
            return Ok(result);
        }
        let count = items.len();
        result["matched_total"] = json!(count);
        if let Some(values) = aggregate {
            let dimensions = array(&values["group_by"]);
            let offset = if let Some(cursor) = values.get("cursor") {
                if let Some(saved) =
                    self.data["aggregate_cursors"][digest(json!([dimensions, cursor]))].as_u64()
                {
                    saved as usize
                } else {
                    self.position(&decode(cursor).map_err(|_| EXPIRED)?, &values["group_by"])?
                }
            } else {
                0
            };
            let buckets = filters::buckets(items, dimensions);
            let limit = page_limit(values, 50, 200);
            if offset > buckets.len() {
                return Err(EXPIRED);
            }
            let end = (offset + limit).min(buckets.len());
            result["buckets"] = json!(&buckets[offset..end]);
            result["next_cursor"] = if end < buckets.len() {
                json!(self.cursor(end, &values["group_by"])?)
            } else {
                Value::Null
            };
            result["count_mode"] = if dimensions.contains(&json!("tag")) {
                json!("memberships")
            } else {
                json!("distinct_items")
            };
        } else {
            let limit = page_limit(args, 50, 200);
            result["items"] = json!(filters::page(items, &self.data["filters"], offset, limit));
            result["next_cursor"] = if offset.saturating_add(limit) < count {
                json!(self.cursor(offset + limit, &Value::Null)?)
            } else {
                Value::Null
            };
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot() -> Scan {
        Scan {
            id: "scan".into(),
            version: Some(1),
            data: json!({"filters":{"sort":[{"field":"due_at","direction":"desc"}]},"position":1,
            "spaces":[{"project_store":"backend","space_id":"1"}],"sources":[{"state":"complete"}],
            "items":[
                {"id":"x","target":{"item_id":"x"},"description":"private","tags":["alpha","beta"],"due_at":"2026-01-02T10:00:00+08:00"},
                {"id":"y","target":{"item_id":"y"},"tags":["beta"],"due_at":"2026-01-02T04:00:00Z"}],
            "expires":now()+600.0,"cursor_key":"test"}),
        }
    }

    #[test]
    fn starting_and_resuming_a_scan_preserves_partial_coverage_and_order() {
        let mut scan = snapshot();
        scan.data["position"] = json!(0);
        let pending = scan.page(&json!({}), None, 0).unwrap();
        assert_eq!(pending["state"], "collecting");
        assert_eq!(pending["items"], json!([]));
        let continuation = decode(&pending["continuation_cursor"]).unwrap();
        assert_eq!(continuation["query_id"], "scan");
        assert_eq!(scan.position(&continuation, &Value::Null).unwrap(), 0);
        scan.data["position"] = json!(1);
        scan.sort_ready().unwrap();
        scan.data["sources"][0]["state"] = json!("partial");
        let page = scan.page(&json!({"limit":1}), None, 0).unwrap();
        assert_eq!(page["state"], "partial");
        assert_eq!(page["coverage"]["complete"], false);
        assert_eq!(page["items"][0]["id"], "y");
        let mut cursor = decode(&page["next_cursor"]).unwrap();
        assert_eq!(scan.position(&cursor, &Value::Null).unwrap(), 1);
        cursor["offset"] = json!(0);
        assert_eq!(scan.position(&cursor, &Value::Null), Err(EXPIRED));
        let last = scan.page(&json!({"limit":1}), None, 1).unwrap();
        assert_eq!(last["items"][0]["id"], "x");
        assert!(last["items"][0].get("description").is_none());
        assert!(last["next_cursor"].is_null());
    }

    #[test]
    fn group_cursor_is_bound_to_dimensions_and_counts_all_memberships() {
        let scan = snapshot();
        let mut args = json!({"group_by":["tag"],"limit":1});
        let page = scan.page(&json!({}), Some(&args), 0).unwrap();
        assert_eq!(page["count_mode"], "memberships");
        assert_eq!(page["matched_total"], 2);
        args["cursor"] = page["next_cursor"].clone();
        let last = scan.page(&json!({}), Some(&args), 0).unwrap();
        assert_eq!(
            page["buckets"][0]["count"].as_i64().unwrap()
                + last["buckets"][0]["count"].as_i64().unwrap(),
            3
        );
        assert!(last["next_cursor"].is_null());
        args["group_by"] = json!(["space"]);
        assert_eq!(scan.page(&json!({}), Some(&args), 0), Err(EXPIRED));
    }
    #[test]
    fn stale_permissions_or_lost_visibility_invalidate_materialized_items() {
        let guard = json!({"visible":{"x":{"edit":true}}});
        assert!(!still_visible(&guard, &[]));
        assert!(!still_visible(
            &guard,
            &[json!({"id":"x","permissions":{"edit":false}})]
        ));
        assert!(still_visible(
            &guard,
            &[json!({"id":"x","permissions":{"edit":true}})]
        ));
    }

    #[test]
    fn cursors_reject_rebinding_expiry_and_invalid_history() {
        let discovery = json!(encode(json!({"binding":"owner","offset":7})));
        assert_eq!(offset(&discovery, "owner"), Some(7));
        assert_eq!(offset(&discovery, "other"), None);
        let entry = |expires: f64| json!({"mode":"after","cursor":encode(json!({"target":"target","expires_at":expires,"after":17,"history_from_start":false}))});
        assert_eq!(
            comment_cursor(&entry(now() + 60.0), "target"),
            Ok((17, false))
        );
        assert!(comment_cursor(&entry(now() - 60.0), "target").is_err());
        assert!(comment_cursor(&entry(now() + 60.0), "other").is_err());
        assert!(comment_cursor(&json!({"mode":"oldest","cursor":"oops"}), "target").is_err());
        assert_eq!(
            comment_cursor(&json!({"mode":"oldest"}), "target"),
            Ok((0, true))
        );
    }
}
