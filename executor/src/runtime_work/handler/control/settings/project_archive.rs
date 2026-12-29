use super::*;

impl RuntimeWorkRpcHandler {
    fn archive_binding(
        &self,
        id: &str,
        thread: Option<&str>,
        project: &str,
        index: &CodexGlobalProjectIndex,
        catalog: Option<&RuntimeTaskLink>,
        resolve: impl FnOnce(&str) -> String,
    ) -> Result<bool, AppIpcError> {
        let validate = |link: &RuntimeTaskLink| {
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
                    || thread.is_some_and(|id| index.sidebar_project_key_for_thread(id).is_some()))
            {
                return Err(invalid());
            }
            let path = match assigned.or_else(|| Self::direct_task_project(link, index)) {
                Some(p) if p.key == project && p.remote_host_id.is_none() => None,
                Some(_) => return Err(invalid()),
                None => Some(link.workspace_path.clone()),
            };
            Ok((cloud_bound(link), path))
        };
        let (cloud, path) = match self.store.read_loaded_retained_task(id, validate) {
            Some(result) => result?,
            None => {
                let link = catalog.ok_or_else(invalid)?;
                if thread != Some(id)
                    || link.local_task_id != id
                    || link.ephemeral
                    || !is_codex_runtime(&link.runtime)
                    || self.store.has_loaded_tombstone(id)
                    || !matches!(
                        self.store
                            .loaded_public_catalog_thread(id, RuntimeTaskLink::indexed_summary),
                        Some(None)
                    )
                {
                    return Err(invalid());
                }
                validate(link)?
            }
        };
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
        link: &RuntimeTaskLink,
        expected: &Value,
    ) -> Result<(), AppIpcError> {
        let index = CodexGlobalProjectIndex::load();
        let cloud = self.archive_binding(
            &link.local_task_id,
            expected["threadId"].as_str(),
            expected["project"].as_str().ok_or_else(invalid)?,
            &index,
            Some(link),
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
        catalog: &BTreeMap<String, RuntimeTaskLink>,
    ) -> Result<Vec<String>, AppIpcError> {
        let tasks = selection["tasks"].as_array().ok_or_else(invalid)?;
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
            if self.archive_binding(
                id,
                task[1].as_str(),
                project,
                &index,
                catalog.get(id),
                &mut resolve,
            )? {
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
        // Desktop discovery can include threads beyond the first native catalog page.
        let (selection, missing) = tokio::task::spawn_blocking(move || {
            handler.store.refresh_index_from_disk_if_changed();
            let missing = selection["tasks"]
                .as_array()
                .ok_or_else(invalid)?
                .iter()
                .filter_map(|entry| {
                    entry[0]
                        .as_str()
                        .filter(|id| entry[1].as_str() == Some(*id))
                })
                .filter(|id| {
                    handler
                        .store
                        .read_loaded_retained_task(id, |_| ())
                        .is_none()
                })
                .map(str::to_owned)
                .collect::<std::collections::BTreeSet<_>>();
            Ok::<_, AppIpcError>((selection, missing))
        })
        .await
        .map_err(|_| invalid())??;
        let handler = self.clone();
        let mut catalog = BTreeMap::new();
        let mut native = stream::iter(missing)
            .map(|id: String| async move {
                let link = self.native_archive_link(&id).await?;
                Ok::<_, AppIpcError>((id, link))
            })
            .buffer_unordered(4);
        while let Some(result) = native.next().await {
            let (id, link) = result?;
            catalog.insert(id, link);
        }
        let (mut selection, cloud_tasks) = tokio::task::spawn_blocking(move || {
            if !catalog.is_empty() {
                handler
                    .store
                    .refresh_catalog_visibility()
                    .map_err(|_| invalid())?;
            }
            let ids = handler.archive_cloud_targets(&selection, &project, &catalog)?;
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
