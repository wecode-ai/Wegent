//! Federated reads. Mutations remain on their explicitly addressed owning Runtime.
use super::*;
use crate::workbench_control::read_budget::ReadBudget;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

mod cloud;
pub(super) mod remote;
use remote::history_request;

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_runtime_reader(
        &self,
        context: &ControlContext,
        budget: ReadBudget,
    ) -> Result<crate::runtime_work::reader::RuntimeReader, AppIpcError> {
        let account = budget
            .read(
                "devices",
                "runtime.account",
                self.control_account_connection(context),
            )
            .await?;
        if let Some(connection) = account {
            return crate::runtime_work::reader::RuntimeReader::connect_account(
                &connection,
                budget,
            )
            .await;
        }
        let connection = self.backend_connection_snapshot()?.ok_or_else(|| {
            AppIpcError::new(
                "backend_connection_unavailable",
                "The desktop Runtime connection is not configured",
            )
        })?;
        crate::runtime_work::reader::RuntimeReader::connect(&context.request, &connection, budget)
            .await
    }

    pub(super) async fn control_query(
        &self,
        context: &ControlContext,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        let budget = if args["match_by"] == "content" {
            ReadBudget::default()
        } else {
            ReadBudget::catalog()
        };
        let local = budget.read(
            &self.device_id,
            operation,
            self.control_local_query(Some(context), operation, args.clone()),
        );
        if args["scope"] == "current_device" {
            if args["device_id"]
                .as_str()
                .is_some_and(|id| id != self.device_id)
            {
                return Err(AppIpcError::new(
                    "bad_request",
                    "device_id conflicts with current_device scope",
                ));
            }
            return local.await.map(conversation_summaries);
        }
        if args["device_id"] == self.device_id {
            return merge_pages(
                vec![remote::source_result(
                    &self.device_id,
                    "current_device",
                    local.await,
                )],
                &args,
            )
            .map(conversation_summaries);
        }
        let remote = self.control_other_sources(context, operation, args.clone(), budget);
        if args["device_id"].is_string() {
            return merge_pages(remote.await, &args).map(conversation_summaries);
        }
        let (local, remote) = tokio::join!(local, remote);
        let mut sources = vec![remote::source_result(
            &self.device_id,
            "current_device",
            local,
        )];
        sources.extend(remote);
        merge_pages(sources, &args).map(conversation_summaries)
    }

    pub(super) async fn control_remote_read(
        &self,
        context: &ControlContext,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        if args["conversation_id"]
            .as_str()
            .is_some_and(|id| id.starts_with("cloudconv_"))
        {
            return self.control_cloud_read(context, operation, &args).await;
        }
        let (device, task) = workbench_control::conversation_address(
            args["conversation_id"].as_str().unwrap_or_default(),
        )?;
        let reader = self
            .control_runtime_reader(context, ReadBudget::default())
            .await?;
        let task_result = reader
            .request(&device, "runtime.tasks.get", json!({"taskId":&task}))
            .await;
        let task_view = match task_result {
            Ok(response) if response["task"]["taskId"].as_str() == Some(task.as_str()) => {
                remote::native_view(&device, response["task"].clone())
            }
            _ => match remote::device_tasks(&reader, &device, true).await {
                Ok((tasks, reasons)) => tasks
                    .into_iter()
                    .find(|item| item["taskId"].as_str() == Some(task.as_str()))
                    .ok_or_else(|| {
                        AppIpcError::new(
                            reasons
                                .keys()
                                .next()
                                .map(String::as_str)
                                .unwrap_or("not_found"),
                            "Conversation could not be read from the device catalog",
                        )
                    }),
                Err(error) => Err(error),
            },
        };
        let result = match task_view {
            Ok(_) if operation != "get_conversation" && reader.enforces_transcript_access() => {
                reader
                    .transcript(&device, history_request(&args, &task))
                    .await
                    .map(native_message_page)
            }
            Ok(view) => match self.authorize_remote_view(context, &device, &view).await {
                Ok(()) if operation == "get_conversation" => Ok(view),
                Ok(()) => reader
                    .transcript(&device, history_request(&args, &task))
                    .await
                    .map(native_message_page),
                Err(error) => Err(error),
            },
            Err(error) => Err(error),
        };
        reader.close().await;
        result
    }

    async fn authorize_remote_view(
        &self,
        context: &ControlContext,
        device: &str,
        view: &Value,
    ) -> Result<(), AppIpcError> {
        if !remote_view_cloud_bound(view) {
            return Ok(());
        }
        self.authorize_cloud_read(context, device, view["taskId"].as_str().unwrap_or_default())
            .await
    }

    pub(super) async fn control_filter_remote_views(
        &self,
        context: &ControlContext,
        device: &str,
        views: Vec<Value>,
        reasons: &mut BTreeMap<String, usize>,
        remaining: Duration,
    ) -> Vec<Value> {
        let mut kept = Vec::new();
        let mut cloud = Vec::new();
        for view in views {
            if view["origin"]["type"] == "stand_in_coordinator"
                && view["interaction_status"].is_null()
            {
                continue;
            }
            if remote_view_cloud_bound(&view) {
                cloud.push(view);
            } else {
                kept.push(view);
            }
        }
        let total_cloud = cloud.len();
        let deadline = tokio::time::Instant::now() + remaining.min(Duration::from_secs(15));
        let mut checks = stream::iter(cloud.into_iter().map(|view| async move {
            let result = self.authorize_remote_view(context, device, &view).await;
            (view, result)
        }))
        .buffer_unordered(8);
        let mut checked = 0usize;
        while let Ok(Some((view, result))) = tokio::time::timeout_at(deadline, checks.next()).await
        {
            checked += 1;
            match result {
                Ok(()) => kept.push(view),
                Err(error) => *reasons.entry(error.code).or_insert(0) += 1,
            }
        }
        if checked < total_cloud {
            *reasons.entry("authorization_timeout".into()).or_insert(0) += total_cloud - checked;
        }
        kept
    }

    pub(super) async fn control_local_query(
        &self,
        context: Option<&ControlContext>,
        operation: &str,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        if matches!(operation, "get_conversation" | "read_conversation") {
            let link = self.control_target(&args)?;
            if let Some(context) = context {
                self.authorize_read_target(context, &link).await?;
            }
            return if operation == "get_conversation" {
                Ok(self.control_task_view(link))
            } else {
                let mut request = history_request(&args, &link.local_task_id);
                request["transcriptProtocolVersion"] = json!(2);
                self.read_transcript(request).await.map(native_message_page)
            };
        }
        let (mut links, mut catalog_complete) = self.collect_query_links(false).await;
        if requests_archived(&args) {
            let (archived, complete) = self.collect_query_links(true).await;
            append_unique_links(&mut links, archived);
            catalog_complete &= complete;
        }
        let index = CodexGlobalProjectIndex::load();
        let mut links = self.visible_links_for_projects(links, &index);
        let mut seen = HashSet::new();
        links.retain(|link| {
            !self.archived_link_is_deleted(link) && seen.insert(link.local_task_id.clone())
        });
        let mut filtered = Vec::new();
        for link in links {
            let item = self.control_task_view(link.clone());
            if matches_filters(&item, &args)?
                && (args["match_by"] != "name"
                    || args["query"]
                        .as_str()
                        .is_some_and(|query| matches_name(&item, query)))
            {
                filtered.push(link);
            }
        }
        let (links, mut reasons) = if let Some(context) = context {
            self.control_authorized_links(context, filtered).await
        } else {
            (filtered, BTreeMap::new())
        };
        if !catalog_complete {
            reasons.insert("native_catalog_unavailable".into(), 1);
        }
        let index = &index;
        let content_query = (args["match_by"] == "content")
            .then(|| args["query"].as_str())
            .flatten();
        let mut checks = stream::iter(links.into_iter().map(|link| async move {
            let mut item = self.control_task_view(link.clone());
            if let Some(project) = link
                .runtime_project_key
                .as_deref()
                .and_then(|key| index.project_for_key(key))
            {
                item["project_name"] = json!(project.name);
            }
            if let Some(query) = content_query {
                let result = self
                    .search_transcript(json!({"taskId":link.local_task_id,"query":query,"limit":1}))
                    .await?;
                let Some(locator) = transcript_match(&result) else {
                    return Ok(None);
                };
                item["match"] = locator;
            }
            Ok::<_, AppIpcError>(Some(item))
        }))
        .buffer_unordered(8);
        let mut items = Vec::new();
        while let Some(result) = checks.next().await {
            match result {
                Ok(Some(item)) => items.push(item),
                Ok(None) => {}
                Err(error) => *reasons.entry(error.code).or_insert(0) += 1,
            }
        }
        let unavailable: usize = reasons.values().sum();
        let mut result = page(items, &args)?;
        result["coverage"] = json!({"scope":"owning_device","device_id":self.device_id,"unavailable_count":unavailable,"unavailable_reasons":reasons,"authorized_index_complete":unavailable == 0});
        Ok(result)
    }
}

fn key(item: &Value) -> (i64, String) {
    (
        item["updated_at"]
            .as_i64()
            .or_else(|| item["updatedAt"].as_i64())
            .unwrap_or_default(),
        item["conversation_id"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
    )
}

fn matches_name(item: &Value, query: &str) -> bool {
    item["title"]
        .as_str()
        .or_else(|| item["name"].as_str())
        .is_some_and(|name| text_match(name, query).is_some())
}

fn transcript_match(result: &Value) -> Option<Value> {
    let first = result["matches"].as_array()?.first()?;
    let id = first.get("messageId").or_else(|| first.get("itemId"));
    Some(json!({"message_id":id,"cursor":first["cursor"]}))
}

fn project_id(item: &Value) -> Option<String> {
    item["project_key"]
        .as_str()
        .or_else(|| item["projectId"].as_str())
        .or_else(|| item["project_id"].as_str())
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            item["project_id"]
                .as_i64()
                .filter(|id| *id > 0)
                .map(|id| id.to_string())
        })
}

fn execution_status(item: &Value) -> &str {
    if let Some(phase) = item["executionState"]["phase"]
        .as_str()
        .filter(|phase| *phase != "idle")
    {
        return phase;
    }
    match item["status"].as_str() {
        Some("running" | "pending" | "queued" | "failed" | "cancelled" | "succeeded") => {
            item["status"].as_str().unwrap()
        }
        Some("done" | "completed") => "succeeded",
        _ => "unknown",
    }
}

fn is_archived(item: &Value) -> bool {
    item["status"] == "archived"
}

fn conversation_summaries(mut page: Value) -> Value {
    if let Some(items) = page["items"].as_array_mut() {
        for item in items {
            let project = project_id(item).map(|id| {
                json!({"project_id":id,
                "name":item.get("project_name").or_else(|| item.get("projectName"))})
            });
            let mut summary = json!({
                "conversation_id":item["conversation_id"],
                "name":item["title"].as_str().or_else(|| item["name"].as_str()).unwrap_or_default(),
                "workspace_path":item["workspacePath"],
                "project":project,
                "belongs_to_project":project.is_some(),
                "archived":is_archived(item),
                "updated_at":key(item).0
            });
            if let Some(locator) = item.get("match") {
                summary["match"] = locator.clone();
            }
            *item = summary;
        }
    }
    page
}

fn native_message_page(value: Value) -> Value {
    let next_cursor = if value["hasMoreBefore"] == true || value["has_more_before"] == true {
        value
            .get("beforeCursor")
            .or_else(|| value.get("before_cursor"))
    } else {
        None
    };
    json!({"messages":value["messages"],"next_cursor":next_cursor})
}

fn remote_view_cloud_bound(view: &Value) -> bool {
    let origin = &view["origin"];
    if origin["projectStore"] == "local" || origin["project_store"] == "local" {
        return false;
    }
    view["cloudProjectId"].is_string()
        || view["cloud_project_id"].is_string()
        || origin["cloudProjectId"].is_string()
        || origin["cloud_project_id"].is_string()
        || ["projectStore", "project_store"]
            .iter()
            .any(|key| matches!(origin[*key].as_str(), Some("backend" | "cloud")))
}
fn page(mut items: Vec<Value>, args: &Value) -> Result<Value, AppIpcError> {
    items.sort_by_key(|item| std::cmp::Reverse(key(item)));
    let mut seen = HashSet::new();
    items.retain(|item| seen.insert(item["conversation_id"].clone().to_string()));
    if let Some(after) = args["cursor"].as_str() {
        let bound: (i64, String) = URL_SAFE_NO_PAD
            .decode(after)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid conversation cursor"))?;
        items.retain(|item| key(item) < bound);
    }
    let limit = args["count"].as_u64().unwrap_or(20) as usize;
    let more = items.len() > limit;
    items.truncate(limit);
    let cursor = if more {
        items.last().map(|item| {
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&key(item)).expect("conversation key"))
        })
    } else {
        None
    };
    Ok(json!({"items":items,"has_more":more,"next_cursor":cursor}))
}
fn requests_archived(args: &Value) -> bool {
    args["include_archived"] == true || args["archived"] == true
}
fn matches_filters(item: &Value, args: &Value) -> Result<bool, AppIpcError> {
    if args["workspace_path"]
        .as_str()
        .is_some_and(|path| item["workspacePath"] != path)
    {
        return Ok(false);
    }
    if args["archived"]
        .as_bool()
        .is_some_and(|archived| archived != is_archived(item))
    {
        return Ok(false);
    }
    let project = project_id(item);
    if args["project_id"]
        .as_str()
        .is_some_and(|id| project.as_deref() != Some(id))
        || args["belongs_to_project"]
            .as_bool()
            .is_some_and(|belongs| belongs != project.is_some())
        || args["execution_status"]
            .as_str()
            .is_some_and(|status| execution_status(item) != status)
    {
        return Ok(false);
    }
    for (name, lower) in [("updated_after", true), ("updated_before", false)] {
        if let Some(time) = args[name].as_str() {
            let time = chrono::DateTime::parse_from_rfc3339(time)
                .map_err(|_| AppIpcError::new("bad_request", "Invalid time filter"))?
                .timestamp_millis();
            if (lower && key(item).0 < time) || (!lower && key(item).0 >= time) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
fn merge_pages(mut sources: Vec<Value>, args: &Value) -> Result<Value, AppIpcError> {
    let mut items = Vec::new();
    let mut reasons = BTreeMap::<String, usize>::new();
    let mut source_has_more = false;
    for source in &mut sources {
        if source["status"] != "available" {
            *reasons
                .entry(
                    source["code"]
                        .as_str()
                        .unwrap_or("source_unavailable")
                        .to_owned(),
                )
                .or_default() += 1;
            continue;
        }
        let result = source
            .as_object_mut()
            .and_then(|source| source.remove("result"))
            .unwrap_or(Value::Null);
        let Some(page_items) = result["items"].as_array() else {
            source["status"] = json!("unavailable");
            source["code"] = json!("invalid_response");
            *reasons.entry("invalid_response".into()).or_default() += 1;
            continue;
        };
        items.extend(page_items.iter().cloned());
        source_has_more |= result["has_more"].as_bool().unwrap_or(false);
        if let Some(unavailable) = result["coverage"]["unavailable_reasons"].as_object() {
            for (code, count) in unavailable {
                *reasons.entry(code.clone()).or_default() +=
                    count.as_u64().unwrap_or_default() as usize;
            }
        }
        source["coverage"] = result["coverage"].clone();
    }
    let mut result = page(items, args)?;
    if source_has_more && result["has_more"] != true {
        if let Some(last) = result["items"].as_array().and_then(|items| items.last()) {
            result["next_cursor"] =
                json!(URL_SAFE_NO_PAD
                    .encode(serde_json::to_vec(&key(last)).expect("conversation key")));
            result["has_more"] = json!(true);
        }
    }
    let unavailable: usize = reasons.values().sum();
    result["coverage"] = json!({"scope":"all","sources":sources,"unavailable_count":unavailable,"unavailable_reasons":reasons,"authorized_index_complete":unavailable == 0});
    if args["device_id"].is_string() {
        result["coverage"]["scope"] = json!("device");
        result["coverage"]["device_id"] = args["device_id"].clone();
    }
    Ok(result)
}

#[cfg(test)]
mod tests;
