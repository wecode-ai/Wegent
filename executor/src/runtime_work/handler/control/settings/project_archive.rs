use super::*;

impl RuntimeWorkRpcHandler {
    fn archive_binding(
        &self,
        id: &str,
        thread: Option<&str>,
        project: &str,
        index: &CodexGlobalProjectIndex,
        resolve: impl FnOnce(&str) -> String,
    ) -> Result<bool, AppIpcError> {
        let (cloud, path) = self
            .store
            .read_loaded_retained_task(id, |link| {
                if restricted_execution(link) {
                    return Err(control_target_restriction(
                        &self.device_id,
                        id,
                        link.runtime_handle.get("origin"),
                    ));
                }
                if link.thread_id.as_deref() != thread
                    || link.status == "archived"
                    || thread.is_some_and(|id| index.is_projectless_thread(id))
                {
                    return Err(invalid());
                }
                let assigned = Self::assigned_sidebar_project(link, index);
                if assigned.is_none()
                    && (link.workspace_kind() == "chat"
                        || thread
                            .is_some_and(|id| index.sidebar_project_key_for_thread(id).is_some()))
                {
                    return Err(invalid());
                }
                let path = match assigned.or_else(|| Self::direct_task_project(link, index)) {
                    Some(p) if p.key == project && p.remote_host_id.is_none() => None,
                    Some(_) => return Err(invalid()),
                    None => Some(link.workspace_path.clone()),
                };
                Ok((cloud_bound(link), path))
            })
            .ok_or_else(invalid)??;
        if let Some(path) = path {
            let group = resolve(&path);
            if index
                .project_for_thread(thread, &group)
                .is_none_or(|p| p.key != project || p.remote_host_id.is_some())
            {
                return Err(invalid());
            }
        }
        Ok(cloud)
    }

    // The normal archive RPC can wait for preparation or the task send gate.
    // Recheck the approved binding at execution, including after that wait.
    pub(in crate::runtime_work::handler) fn check_project_archive(
        &self,
        id: &str,
        expected: &Value,
    ) -> Result<(), AppIpcError> {
        let index = CodexGlobalProjectIndex::load();
        let cloud = self.archive_binding(
            id,
            expected["threadId"].as_str(),
            expected["project"].as_str().ok_or_else(invalid)?,
            &index,
            |path| {
                self.worktrees.source_path_resolver()(path)
                    .unwrap_or_else(|| crate::runtime_work::util::workspace_group_path(path))
            },
        )?;
        if expected["cloud"] != cloud {
            return Err(invalid());
        }
        Ok(())
    }

    fn archive_cloud_targets(
        &self,
        selection: &Value,
        project: &str,
    ) -> Result<Vec<String>, AppIpcError> {
        let tasks = selection["tasks"].as_array().ok_or_else(invalid)?;
        self.store.refresh_index_from_disk_if_changed();
        let index = CodexGlobalProjectIndex::load();
        let mut cloud_tasks = Vec::new();
        let resolver = std::cell::OnceCell::new();
        let mut groups = BTreeMap::<String, String>::new();
        let mut resolve = |path: &str| {
            groups
                .entry(path.to_owned())
                .or_insert_with(|| {
                    resolver.get_or_init(|| self.worktrees.source_path_resolver())(path)
                        .unwrap_or_else(|| crate::runtime_work::util::workspace_group_path(path))
                })
                .clone()
        };
        for task in tasks {
            let id = task[0].as_str().ok_or_else(invalid)?;
            if self.archive_binding(id, task[1].as_str(), project, &index, &mut resolve)? {
                cloud_tasks.push(id.to_owned());
            }
        }
        Ok(cloud_tasks)
    }

    pub(super) async fn archive_project_settings(
        &self,
        context: &ControlContext,
        mut args: Value,
    ) -> Result<Value, AppIpcError> {
        let mut reply = self.request_desktop_settings(args.clone()).await?;
        let Some(selection) = reply.pointer_mut("/settings/archiveSelection") else {
            return Ok(reply);
        };
        let project = args["target"].as_str().ok_or_else(invalid)?.to_owned();
        let handler = self.clone();
        let selection = selection.take();
        let (mut selection, cloud_tasks) = tokio::task::spawn_blocking(move || {
            let ids = handler.archive_cloud_targets(&selection, &project)?;
            Ok::<_, AppIpcError>((selection, ids))
        })
        .await
        .map_err(|_| invalid())??;
        let mut pending = stream::iter(cloud_tasks.clone())
            .map(|id: String| async move { self.authorize_bound_control_task(context, &id).await })
            .buffer_unordered(4);
        while let Some(result) = pending.next().await {
            result?;
        }
        self.validate_control_origin(context, true)?;
        selection["cloudTasks"] = json!(cloud_tasks);
        args["approvedArchive"] = selection;
        self.request_desktop_settings(args).await
    }
}
