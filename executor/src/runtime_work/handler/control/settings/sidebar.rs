use super::*;
use crate::runtime_work::codex_global_state::change_project_color;

fn save_error(_: String) -> AppIpcError {
    AppIpcError::new(
        "codex_global_state_error",
        "Could not save sidebar settings",
    )
}

struct Task {
    local: String,
    id: String,
    project: Option<String>,
    workspace: Option<String>,
}

struct Address {
    key: String,
    cloud: bool,
    thread: Option<String>,
    write: bool,
}

impl RuntimeWorkRpcHandler {
    async fn authorize_sidebar_task(
        &self,
        context: &ControlContext,
        key: String,
        write: bool,
    ) -> Result<Address, AppIpcError> {
        let (local, thread, cloud) =
            self.read_control_target(&json!({"conversation_id":key}), |link| {
                if write && restricted_execution(link) {
                    return Err(control_target_restriction(
                        &self.device_id,
                        &link.local_task_id,
                        link.runtime_handle.get("origin"),
                    ));
                }
                Ok((
                    link.local_task_id.clone(),
                    link.thread_id.clone(),
                    cloud_bound(link),
                ))
            })??;
        if cloud {
            self.authorize_bound_control_task(context, &local).await?;
        }
        Ok(Address {
            key,
            cloud,
            thread,
            write,
        })
    }

    // Recheck both addresses after all asynchronous authorization. Resolve
    // worktree paths outside the task store lock.
    fn sidebar_task(
        &self,
        address: Address,
        index: &CodexGlobalProjectIndex,
        moving: bool,
    ) -> Result<Task, AppIpcError> {
        let (mut task, path) =
            self.read_control_target(&json!({"conversation_id":address.key}), |link| {
                if address.cloud != cloud_bound(link)
                    || address.thread != link.thread_id
                    || (address.write && restricted_execution(link))
                {
                    return Err(invalid());
                }
                let thread = link.thread_id.as_deref().filter(|s| !s.trim().is_empty());
                let mut item = Task {
                    local: link.local_task_id.clone(),
                    id: thread.unwrap_or(&link.local_task_id).to_owned(),
                    project: None,
                    workspace: thread
                        .filter(|_| {
                            moving && crate::runtime_work::util::is_codex_runtime(&link.runtime)
                        })
                        .map(|_| link.workspace_path.clone()),
                };
                let Some(id) = thread.filter(|id| {
                    crate::runtime_work::util::is_codex_runtime(&link.runtime)
                        && !index.is_projectless_thread(id)
                }) else {
                    return Ok((item, None));
                };
                let assigned = Self::assigned_sidebar_project(link, index);
                if assigned.is_none()
                    && (link.workspace_kind() == "chat"
                        || index.sidebar_project_key_for_thread(id).is_some())
                {
                    return Ok((item, None));
                }
                item.project = assigned
                    .or_else(|| Self::direct_task_project(link, index))
                    .map(|p| p.key.clone());
                let path = item.project.is_none().then(|| link.workspace_path.clone());
                Ok((item, path))
            })??;
        if let Some(path) = path {
            let group = self.worktrees.source_path_resolver()(&path)
                .unwrap_or_else(|| crate::runtime_work::util::workspace_group_path(&path));
            task.project = index
                .project_for_thread(Some(&task.id), &group)
                .map(|p| p.key.clone());
        }
        Ok(task)
    }

    pub(super) async fn sidebar_settings(
        &self,
        context: &ControlContext,
        scope: &str,
        key: String,
        patch: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        if scope == "task_project" {
            let schema = json!({"project_id":{"type":"string","minLength":1,"maxLength":256,"description":"Explicitly move this conversation to another project on its device. Does not change the working directory."},"root_index":{"type":"integer","minimum":0,"description":"Optional zero-based index into project_management roots for availability verification. Defaults to the first root."}});
            validate_patch(&schema, patch)?;
            let root_index =
                usize::try_from(patch.and_then(|p| p["root_index"].as_u64()).unwrap_or(0))
                    .map_err(|_| invalid())?;
            let destination = patch
                .map(|p| {
                    p["project_id"]
                        .as_str()
                        .map(str::to_owned)
                        .ok_or_else(invalid)
                })
                .transpose()?;
            let target = self
                .authorize_sidebar_task(context, key, patch.is_some())
                .await?;
            self.validate_control_origin(context, true)?;
            let handler = self.clone();
            return tokio::task::spawn_blocking(move || {
                let index = CodexGlobalProjectIndex::load();
                let item = handler.sidebar_task(target, &index, true)?;
                let project = task_project(&handler, &index, item, destination, root_index)?;
                Ok(json!({"schema":schema,"settings":{"project_id":project}}))
            })
            .await
            .map_err(|_| AppIpcError::new("settings_unavailable", "Sidebar unavailable"))?;
        }
        let task = scope == "task_sidebar";
        let mut schema = json!({"pinned":{"type":"boolean"},"before":{"type":["string","null"],"minLength":1,"maxLength":256,"description":if task {"Conversation ID in this project, or null for the end. Does not move tasks between projects."}else{"Project ID in the same pin group, or null for the end."}}});
        if !task {
            schema["color"] = json!({"enum":["black","blue","green","orange","pink","purple","red","yellow",null]});
        }
        validate_patch(&schema, patch)?;
        if patch.is_some_and(|v| v.as_object().is_none_or(|m| m.len() != 1)) {
            return Err(invalid());
        }
        let unavailable = |_| AppIpcError::new("settings_unavailable", "Sidebar unavailable");
        let before = patch
            .and_then(|p| p.get("before"))
            .map(|v| v.as_str().map(str::to_owned));
        let pin = patch.and_then(|p| p["pinned"].as_bool());
        let color = patch
            .and_then(|p| p.get("color"))
            .map(|v| v.as_str().map(str::to_owned));
        let settings = if task {
            let target = self
                .authorize_sidebar_task(context, key, patch.is_some())
                .await?;
            let anchor = match before.as_ref().and_then(Option::as_ref) {
                Some(id) => Some(
                    self.authorize_sidebar_task(context, id.clone(), true)
                        .await?,
                ),
                None => None,
            };
            self.validate_control_origin(context, true)?;
            let handler = self.clone();
            tokio::task::spawn_blocking(move || {
                let index = CodexGlobalProjectIndex::load();
                let item = handler.sidebar_task(target, &index, false)?;
                let anchor = anchor
                    .map(|a| handler.sidebar_task(a, &index, false))
                    .transpose()?;
                task_settings(&handler, &index, item, pin, before.is_some(), anchor)
            })
            .await
        } else {
            tokio::task::spawn_blocking(move || {
                project_settings(&CodexGlobalProjectIndex::load(), &key, pin, before, color)
            })
            .await
        }
        .map_err(unavailable)??;
        if task && settings["project_id"].is_null() {
            if let Some(fields) = schema.as_object_mut() {
                fields.remove("before");
            }
        }
        Ok(json!({"schema":schema,"settings":settings}))
    }
}

fn task_project(
    handler: &RuntimeWorkRpcHandler,
    index: &CodexGlobalProjectIndex,
    item: Task,
    destination: Option<String>,
    root_index: usize,
) -> Result<Option<String>, AppIpcError> {
    let workspace = item.workspace.as_deref().ok_or_else(invalid)?;
    if item
        .project
        .as_deref()
        .and_then(|key| index.project_for_key(key))
        .is_some_and(|p| p.remote_host_id.is_some())
    {
        return Err(invalid());
    }
    let Some(key) = destination else {
        return Ok(item.project);
    };
    if !std::path::Path::new(workspace).is_dir() {
        return Err(invalid());
    }
    let project = index
        .project_for_key(&key)
        .filter(|p| p.key == key && p.remote_host_id.is_none())
        .ok_or_else(invalid)?;
    let root = project.roots.get(root_index).ok_or_else(invalid)?;
    if item.project.as_ref() == Some(&key) || !std::path::Path::new(root).is_dir() {
        return Err(invalid());
    }
    index
        .move_project_thread(&key, &item.id, || {
            handler
                .store
                .guard_thread_bindings(std::iter::once((item.local.as_str(), item.id.as_str())))
        })
        .map_err(save_error)?;
    let saved = CodexGlobalProjectIndex::load();
    if saved.sidebar_project_key_for_thread(&item.id) != Some(key.as_str()) {
        return Err(AppIpcError::new(
            "codex_global_state_error",
            "Could not verify task project",
        ));
    }
    emit_runtime_work_changed(&handler.event_tx, &handler.device_id, &item.local);
    Ok(Some(key))
}

fn task_settings(
    handler: &RuntimeWorkRpcHandler,
    index: &CodexGlobalProjectIndex,
    item: Task,
    pin: Option<bool>,
    sort: bool,
    anchor: Option<Task>,
) -> Result<Value, AppIpcError> {
    let pinned = index.pinned_thread_order(&item.id).is_some();
    if let Some(desired) = pin.filter(|v| *v != pinned) {
        set_codex_global_thread_pinned(&item.id, desired, None).map_err(save_error)?;
    }
    if sort {
        let key = item.project.as_deref().ok_or_else(invalid)?;
        if anchor
            .as_ref()
            .is_some_and(|other| other.id == item.id || other.project != item.project)
        {
            return Err(invalid());
        }
        index
            .sort_existing_project_thread(
                key,
                &item.id,
                anchor.as_ref().map(|t| t.id.as_str()),
                || {
                    handler.store.guard_thread_bindings(
                        std::iter::once(&item)
                            .chain(anchor.iter())
                            .map(|t| (t.local.as_str(), t.id.as_str())),
                    )
                },
            )
            .map_err(save_error)?;
    }
    let refreshed = (sort || pin.is_some_and(|v| v != pinned)).then(CodexGlobalProjectIndex::load);
    let saved = refreshed.as_deref().unwrap_or(index);
    let position = item
        .project
        .as_deref()
        .filter(|key| saved.is_thread_in_manual_order(key, &item.id))
        .map(|key| saved.thread_sort_order(key, &item.id, 0));
    Ok(
        json!({"pinned":saved.pinned_thread_order(&item.id).is_some(),"project_id":item.project,"manualPosition":position}),
    )
}

fn project_settings(
    index: &CodexGlobalProjectIndex,
    key: &str,
    pin: Option<bool>,
    before: Option<Option<String>>,
    color: Option<Option<String>>,
) -> Result<Value, AppIpcError> {
    let project = index
        .project_for_key(key)
        .filter(|p| p.key == key)
        .ok_or_else(invalid)?;
    let changed = before.is_some() || color.is_some() || pin.is_some_and(|v| v != project.pinned);
    if let Some(desired) = pin.filter(|v| *v != project.pinned) {
        set_codex_global_project_pinned(key, desired, None).map_err(save_error)?;
    }
    if let Some(color) = color {
        change_project_color(key, color.as_deref()).map_err(save_error)?;
    }
    if let Some(before) = before {
        if let Some(id) = before.as_deref() {
            index
                .project_for_key(id)
                .filter(|p| p.key == id && id != key && p.pinned == project.pinned)
                .ok_or_else(invalid)?;
        }
        index
            .sort_existing_project(project, before.as_deref())
            .map_err(save_error)?;
    }
    let refreshed = changed.then(CodexGlobalProjectIndex::load);
    let saved = refreshed.as_deref().unwrap_or(index);
    let project = saved
        .project_for_key(key)
        .filter(|p| p.key == key)
        .ok_or_else(invalid)?;
    let color = project
        .appearance
        .as_ref()
        .and_then(|a| a["color"].as_str());
    Ok(
        json!({"pinned":project.pinned,"color":color,"position":project.pinned_order.or_else(||saved.project_position(key))}),
    )
}
