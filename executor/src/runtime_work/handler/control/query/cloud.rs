//! Cloud history is read through the existing frontend Task and Subtask APIs.
use super::*;
use crate::runtime_work::reader::invalid_response;

struct CloudRead<'a> {
    control: &'a ControlContext,
    budget: ReadBudget,
}

impl RuntimeWorkRpcHandler {
    async fn cloud_get(&self, context: &CloudRead<'_>, path: &str) -> Result<Value, AppIpcError> {
        context
            .budget
            .read(
                "cloud_history",
                path.split('?').next().unwrap_or(path),
                self.control_http(context.control, reqwest::Method::GET, path, None),
            )
            .await
    }

    pub(super) async fn control_cloud_query(
        &self,
        context: &ControlContext,
        _operation: &str,
        args: &Value,
        budget: ReadBudget,
    ) -> Result<Value, AppIpcError> {
        let read = CloudRead {
            control: context,
            budget,
        };
        let context = &read;
        let active = self.cloud_task_pages(context, false);
        let archived = async {
            if requests_archived(args) {
                self.cloud_task_pages(context, true).await
            } else {
                Ok(Vec::new())
            }
        };
        let (active, archived) = tokio::join!(active, archived);
        let mut tasks = Vec::new();
        let mut reasons = BTreeMap::<String, usize>::new();
        for result in [active, archived] {
            match result {
                Ok(items) => tasks.extend(items),
                Err(error) => {
                    *reasons.entry(error.code).or_insert(0) += 1;
                }
            }
        }
        let mut matching = Vec::new();
        let mut checks = stream::iter(
            tasks
                .into_iter()
                .map(|task| async move {
                    let mut view = cloud_view(&task)?;
                    if !matches_filters(&view, args)? {
                        return Ok(None);
                    }
                    if let Some(query) = args["query"].as_str() {
                        if args["match_by"] == "content" {
                            let id = task["id"].as_i64().ok_or_else(invalid_response)?;
                            let Some(locator) =
                                self.cloud_content_match(context, id, query).await?
                            else {
                                return Ok(None);
                            };
                            view["match"] = locator;
                        } else if !matches_name(&view, query) {
                            return Ok(None);
                        }
                    }
                    Ok::<_, AppIpcError>(Some(view))
                })
                .collect::<Vec<_>>(),
        )
        .buffer_unordered(8);
        while let Some(result) = checks.next().await {
            match result {
                Ok(Some(view)) => matching.push(view),
                Ok(None) => {}
                Err(error) => {
                    *reasons.entry(error.code).or_insert(0) += 1;
                }
            }
        }
        let mut result = page(matching, args)?;
        result["coverage"] =
            json!({"authorized_index_complete":reasons.is_empty(),"unavailable_reasons":reasons});
        Ok(result)
    }

    async fn cloud_task_pages(
        &self,
        context: &CloudRead<'_>,
        archived: bool,
    ) -> Result<Vec<Value>, AppIpcError> {
        let mut tasks = Vec::new();
        let mut seen = HashSet::new();
        let mut page = 1;
        loop {
            let endpoint = if archived {
                "/tasks/archived"
            } else {
                "/tasks"
            };
            let response = self
                .cloud_get(
                    context,
                    &format!("{endpoint}?client_origin=wework&page={page}&limit=100"),
                )
                .await?;
            let items = response["items"].as_array().ok_or_else(invalid_response)?;
            let total = response["total"].as_u64().ok_or_else(invalid_response)?;
            for task in items {
                let id = task["id"].as_i64().ok_or_else(invalid_response)?;
                if !seen.insert(id) {
                    continue;
                }
                if task["client_origin"] == "wework" && task["is_group_chat"] != true {
                    let mut task = task.clone();
                    if archived {
                        task["status"] = json!("archived");
                    }
                    tasks.push(task);
                }
            }
            // The existing list API filters display rows after its database page
            // and may overlap pages. Advance by its requested page, not item count.
            if page * 100 >= total {
                break;
            }
            page += 1;
        }
        Ok(tasks)
    }

    pub(super) async fn control_cloud_read(
        &self,
        context: &ControlContext,
        operation: &str,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let read = CloudRead {
            control: context,
            budget: ReadBudget::default(),
        };
        let context = &read;
        let id = args["conversation_id"]
            .as_str()
            .and_then(|id| id.strip_prefix("cloudconv_"))
            .and_then(|id| id.parse::<i64>().ok())
            .filter(|id| *id > 0)
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid cloud conversation address"))?;
        // The same authorized detail request used by the frontend guards message reads.
        let task = self.cloud_task_detail(context, id).await?;
        if operation == "get_conversation" {
            return cloud_view(&task);
        }
        let cursor = CloudHistoryCursor::parse(id, args["cursor"].as_str())?;
        let count = args["count"].as_u64().unwrap_or(50) as usize;
        let mut window = self
            .cloud_message_window(context, &task, cursor, count + 1)
            .await?;
        let next_cursor = window.get(count).map(|(cursor, _)| cursor.encode());
        window.truncate(count);
        let messages: Vec<_> = window
            .into_iter()
            .rev()
            .map(|(_, message)| message)
            .collect();
        Ok(json!({"messages":messages,"next_cursor":next_cursor}))
    }

    async fn cloud_task_detail(
        &self,
        context: &CloudRead<'_>,
        id: i64,
    ) -> Result<Value, AppIpcError> {
        let task = self
            .cloud_get(context, &format!("/tasks/{id}?client_origin=wework"))
            .await?;
        if task["client_origin"] != "wework" || task["is_group_chat"] == true {
            return Err(AppIpcError::new(
                "permission_denied",
                "Cloud conversation is unavailable",
            ));
        }
        Ok(task)
    }

    async fn cloud_content_match(
        &self,
        context: &CloudRead<'_>,
        id: i64,
        query: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        let task = self.cloud_task_detail(context, id).await?;
        let mut cursor = CloudHistoryCursor::parse(id, None)?;
        loop {
            let mut window = self
                .cloud_message_window(context, &task, cursor, 101)
                .await?;
            let next = if window.len() > 100 {
                window.pop().map(|(next, _)| next)
            } else {
                None
            };
            if let Some((location, message)) = window
                .iter()
                .find(|(_, message)| text_match(&message["content"].to_string(), query).is_some())
            {
                return Ok(Some(
                    json!({"message_id":message["id"],"cursor":location.encode()}),
                ));
            }
            let Some(next) = next else { return Ok(None) };
            cursor = next;
        }
    }

    async fn cloud_message_window(
        &self,
        context: &CloudRead<'_>,
        task: &Value,
        mut cursor: CloudHistoryCursor,
        count: usize,
    ) -> Result<Vec<(CloudHistoryCursor, Value)>, AppIpcError> {
        const SOURCE_PAGE_SIZE: usize = 100;
        let mut window = Vec::new();
        while !cursor.inherited && window.len() < count {
            let page_size = if cursor.offset == 0 {
                count.min(SOURCE_PAGE_SIZE)
            } else {
                SOURCE_PAGE_SIZE
            };
            let page = cursor.offset / page_size + 1;
            let mut path = format!(
                "/subtasks?task_id={}&from_latest=true&page={page}&limit={page_size}",
                cursor.task_id
            );
            if let Some(before) = cursor.before {
                path.push_str(&format!("&before_message_id={before}"));
            }
            let result = self.cloud_get(context, &path).await?;
            let items = result["items"].as_array().ok_or_else(invalid_response)?;
            if cursor.before.is_none() && cursor.offset == 0 {
                cursor.before = items
                    .iter()
                    .filter_map(|item| item["message_id"].as_i64())
                    .max()
                    .and_then(|id| id.checked_add(1));
            }
            if items.len() > page_size {
                return Err(invalid_response());
            }
            let skip = cursor.offset % page_size;
            for item in items.iter().rev().skip(skip).take(count - window.len()) {
                window.push((cursor, cloud_message(item)));
                cursor.offset += 1;
            }
            if items.len() < page_size && cursor.offset % page_size >= items.len() {
                cursor.inherited = true;
                cursor.offset = 0;
            }
        }
        if cursor.inherited {
            let mut seen = HashSet::new();
            let inherited = task["subtasks"]
                .as_array()
                .into_iter()
                .flatten()
                .rev()
                .filter(|item| item["inherited"] == true && seen.insert(item["id"].clone()));
            for item in inherited.skip(cursor.offset).take(count - window.len()) {
                window.push((cursor, cloud_message(item)));
                cursor.offset += 1;
            }
        }
        Ok(window)
    }
}

fn cloud_message(item: &Value) -> Value {
    let role = item["role"].as_str().unwrap_or_default().to_lowercase();
    let content = if role == "user" {
        &item["prompt"]
    } else {
        &item["result"]
    };
    let mut message = json!({"id":item["id"],"role":role,"content":content,"created_at":item["created_at"],
        "message_id":item["message_id"],"attachments":item["contexts"]});
    redact_execution_profile_secrets(&mut message);
    message
}

fn cloud_view(task: &Value) -> Result<Value, AppIpcError> {
    let id = task["id"]
        .as_i64()
        .filter(|id| *id > 0)
        .ok_or_else(invalid_response)?;
    let timestamp = |key: &str| {
        task[key]
            .as_i64()
            .or_else(|| {
                task[key].as_str().and_then(|value| {
                    chrono::DateTime::parse_from_rfc3339(value)
                        .map(|time| time.timestamp_millis())
                        .or_else(|_| {
                            // Backend DATETIME fields are UTC without a zone,
                            // matching the desktop's parseBackendUTCDate.
                            chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
                                .map(|time| time.and_utc().timestamp_millis())
                        })
                        .ok()
                })
            })
            .unwrap_or_default()
    };
    let mut view = task.clone();
    view.as_object_mut()
        .ok_or_else(invalid_response)?
        .remove("subtasks");
    view["conversation_id"] = json!(format!("cloudconv_{id}"));
    view["taskId"] = json!(id.to_string());
    view["source"] = json!("cloud_history");
    view["created_at"] = json!(timestamp("created_at"));
    view["updated_at"] = json!(timestamp("updated_at"));
    view["workspacePath"] = task["execution_workspace_path"].clone();
    redact_execution_profile_secrets(&mut view);
    Ok(view)
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize)]
struct CloudHistoryCursor {
    task_id: i64,
    before: Option<i64>,
    offset: usize,
    inherited: bool,
}

impl CloudHistoryCursor {
    fn parse(task_id: i64, cursor: Option<&str>) -> Result<Self, AppIpcError> {
        let Some(cursor) = cursor else {
            return Ok(Self {
                task_id,
                before: None,
                offset: 0,
                inherited: false,
            });
        };
        URL_SAFE_NO_PAD
            .decode(cursor)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|cursor| cursor.task_id == task_id && cursor.offset <= i64::MAX as usize / 100)
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid conversation history cursor"))
    }

    fn encode(self) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&self).expect("cloud history cursor"))
    }
}

#[cfg(test)]
mod tests;
