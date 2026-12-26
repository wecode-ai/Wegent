use super::*;

fn invalid() -> AppIpcError {
    AppIpcError::new(
        "bad_request",
        "Invalid settings target or patch. Read get_workbench_settings for writable fields.",
    )
}

const MODEL_FIELDS: [&str; 4] = [
    "modelSelection",
    "projectAiModelSelection",
    "supervisorModelSelection",
    "friendlyTaskTitleModel",
];

fn model_options(patch: &Value) -> impl Iterator<Item = &Value> {
    MODEL_FIELDS
        .into_iter()
        .filter_map(|key| patch[key].get("options"))
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_workbench_settings(
        &self,
        context: &ControlContext,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        if context.use_runtime_backend
            || (context.task_authority.is_some()
                && self.trusted_control_account_scope(context).await?.is_none())
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "Desktop configuration requires a direct owner task",
            ));
        }
        self.validate_control_origin(context, true)?;

        if let Some(patch) = args.get("patch") {
            for options in model_options(patch) {
                let mut public = options.clone();
                redact_execution_profile_secrets(&mut public);
                if &public != options {
                    return Err(invalid());
                }
            }
        }
        let mut reply = self.resolve_settings(context, args).await?;
        for key in MODEL_FIELDS {
            if let Some(options) = reply["settings"]
                .get_mut(key)
                .and_then(|model| model.get_mut("options"))
            {
                redact_execution_profile_secrets(options);
            }
        }
        Ok(reply)
    }

    async fn resolve_settings(
        &self,
        context: &ControlContext,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        let patch = args.get("patch");
        if patch.is_some_and(|value| {
            value
                .as_object()
                .is_none_or(|object| object.is_empty() || object.len() > 64)
        }) {
            return Err(invalid());
        }
        let scope = args["scope"].as_str().unwrap_or("desktop");
        if matches!(scope, "project" | "task_sidebar" | "project_sidebar") {
            let key = string_field(&args, "target").ok_or_else(invalid)?;
            if args.get("offset").is_some() {
                return Err(invalid());
            }
            return match scope {
                "project" => project_settings(key, patch.cloned()).await,
                _ => self.sidebar_settings(context, scope, key, patch).await,
            };
        }
        if scope == "project_management" {
            if args.get("offset").is_some() {
                return Err(invalid());
            }
            let mut args = args;
            if let Some(roots) = args
                .pointer_mut("/patch/roots")
                .and_then(Value::as_array_mut)
            {
                for root in roots {
                    let path = root.as_str().ok_or_else(invalid)?;
                    if !std::path::Path::new(path.trim()).is_absolute()
                        || path.chars().any(char::is_control)
                    {
                        return Err(invalid());
                    }
                    *root =
                        Value::String(crate::runtime_work::util::normalize_workspace_path(path));
                }
            }
            return self.request_desktop_settings(args).await;
        }
        if scope == "app_package" {
            if args.get("target").is_none() || args.get("offset").is_some() {
                return Err(invalid());
            }
            return self.request_desktop_settings(args).await;
        }
        let targeted = matches!(
            scope,
            "smart_app"
                | "plugin"
                | "hook"
                | "quick_phrase"
                | "app_lifecycle"
                | "app_market"
                | "workspace_tabs"
        );
        if args.get("offset").is_some()
            && (!targeted || args.get("target").is_some() || patch.is_some())
            || args.get("target").is_some() && !targeted
            || targeted && patch.is_some() && args.get("target").is_none()
        {
            return Err(invalid());
        }
        let schema = match scope {
            "hook" => return self.hook_settings(&args, patch).await,
            "runtime" => {
                let limit = json!({"type":"integer","minimum":MIN_MAX_CONCURRENT_TASKS,"maximum":MAX_MAX_CONCURRENT_TASKS});
                json!({"maxConcurrentTasks":limit,"maxConcurrentStandInTasks":limit,"maxConcurrentAgentTasks":limit})
            }
            "worktree" => {
                json!({"worktreeRoot":{"type":"string"},"autoCleanupEnabled":{"type":"boolean"},"keepCount":{"type":"integer","minimum":1}})
            }
            _ => return self.request_desktop_settings(args).await,
        };
        validate_patch(&schema, patch)?;
        let settings = match (scope, patch) {
            ("runtime", Some(value)) => self.update_runtime_settings(value.clone()).await?,
            ("runtime", None) => self.get_runtime_settings().await?,
            ("worktree", Some(value)) => self.update_worktree_settings(value.clone()).await?,
            ("worktree", None) => self.get_worktree_settings().await?,
            _ => return Err(invalid()),
        };
        Ok(json!({"settings":settings,"schema":schema}))
    }
}

fn validate_patch(schema: &Value, patch: Option<&Value>) -> Result<(), AppIpcError> {
    if let Some(value) = patch {
        for (key, field) in value.as_object().ok_or_else(invalid)? {
            let rule = schema.get(key).ok_or_else(invalid)?;
            if !workbench_control::matches_schema(rule, field) {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

async fn project_settings(key: String, patch: Option<Value>) -> Result<Value, AppIpcError> {
    use crate::runtime_work::codex_global_state::patch_local_project_ai_settings;
    let text = json!({"type":"string","minLength":1,"maxLength":256});
    let schema = json!({
        "instructions":{"type":"string","maxLength":16384},
        "modelSelection":{"type":["object","null"],"properties":{
            "modelName":text,"modelType":{"enum":["public","user","runtime","group",null]},
            "options":{"type":"object","additionalProperties":{"type":"string"}}
        },"required":["modelName"],"additionalProperties":false},
        "quickPhrases":{"type":"array","maxItems":100,"items":{"type":"object","required":["id","title","content","mode"],"additionalProperties":false,"properties":{
            "id":text,"title":text,"content":{"type":"string","minLength":1,"maxLength":16384},"mode":{"enum":["normal","plan","goal"]}
        }}}
    });
    validate_patch(&schema, patch.as_ref())?;
    let value = tokio::task::spawn_blocking(move || match patch {
        Some(Value::Object(fields)) => {
            patch_local_project_ai_settings(&key, fields).map_err(|_| {
                AppIpcError::new(
                    "project_state_error",
                    "Could not save local project AI settings",
                )
            })
        }
        None => {
            let index = CodexGlobalProjectIndex::load();
            let project = index
                .project_for_key(&key)
                .filter(|p| p.key == key && p.source == "local_project")
                .ok_or_else(invalid)?;
            Ok(project.ai_settings.clone().unwrap_or(Value::Null))
        }
        _ => Err(invalid()),
    })
    .await
    .map_err(|_| AppIpcError::new("project_state_error", "Local project settings unavailable"))??;
    // Only project public fields that match their declared shape. An older or
    // larger unrelated field must not turn a committed patch into a failed write.
    let mut settings = json!({"instructions":"","modelSelection":null,"quickPhrases":[]});
    let mut schema = schema;
    if let Value::Object(fields) = &mut settings {
        fields.retain(|key, output| {
            let Some(saved) = value.get(key) else {
                return true;
            };
            if !workbench_control::matches_schema(&schema[key], saved) {
                schema[key]["currentValueUnavailable"] = json!(true);
                return false;
            }
            *output = saved.clone();
            true
        });
    }
    Ok(json!({"settings":settings,"schema":schema}))
}

impl RuntimeWorkRpcHandler {
    async fn sidebar_settings(
        &self,
        context: &ControlContext,
        scope: &str,
        key: String,
        patch: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        let schema = json!({"pinned":{"type":"boolean"}});
        validate_patch(&schema, patch)?;
        let task = scope == "task_sidebar";
        let id = if task {
            let (local, thread, cloud) =
                self.read_control_target(&json!({"conversation_id":key}), |link| {
                    if patch.is_some() && restricted_execution(link) {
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
            thread.filter(|id| !id.trim().is_empty()).unwrap_or(local)
        } else {
            key
        };
        let desired = patch.and_then(|fields| fields["pinned"].as_bool());
        let pinned = tokio::task::spawn_blocking(move || {
            let index = CodexGlobalProjectIndex::load();
            let previous = if task {
                index.pinned_thread_order(&id).is_some()
            } else {
                index
                    .project_for_key(&id)
                    .filter(|p| p.key == id)
                    .ok_or_else(invalid)?
                    .pinned
            };
            let Some(pinned) = desired.filter(|pin| *pin != previous) else {
                return Ok(previous);
            };
            if task {
                set_codex_global_thread_pinned(&id, pinned, None)
            } else {
                set_codex_global_project_pinned(&id, pinned, None)
            }
            .map_err(|_| {
                AppIpcError::new("codex_global_state_error", "Could not save sidebar pin")
            })?;
            Ok::<_, AppIpcError>(pinned)
        })
        .await
        .map_err(|_| AppIpcError::new("settings_unavailable", "Sidebar unavailable"))??;
        Ok(json!({"schema":schema,"settings":{"pinned":pinned}}))
    }

    async fn hook_settings(
        &self,
        args: &Value,
        patch: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        let schema = json!({"enabled":{"type":"boolean"}});
        validate_patch(&schema, patch)?;
        let target = string_field(args, "target");
        let offset = args["offset"].as_u64().unwrap_or_default() as usize;
        let registry = self.hook_service.registry().clone();
        let settings = if let Some(fields) = patch {
            let id = target.ok_or_else(invalid)?;
            let enabled = fields["enabled"].as_bool().ok_or_else(invalid)?;
            let target_id = id.clone();
            let name =
                tokio::task::spawn_blocking(move || registry.update_enabled(&target_id, enabled))
                    .await
                    .map_err(|_| {
                        AppIpcError::new("settings_unavailable", "Hook registry unavailable")
                    })?
                    .map_err(|_| invalid())?;
            self.emit_hooks_changed(&id);
            json!({"id":id,"displayName":name,"enabled":enabled,"canToggle":true})
        } else {
            tokio::task::spawn_blocking(move || {
                let mut plugins = registry.discover().into_iter().map(|plugin| {
                    json!({
                        "id":plugin.manifest.id,"displayName":plugin.manifest.name,
                        "enabled":plugin.enabled,"canToggle":plugin.policy.can_disable
                    })
                });
                if let Some(id) = target {
                    return plugins.find(|item| item["id"] == id).ok_or_else(invalid);
                }
                let mut page = plugins.skip(offset);
                let items: Vec<_> = page.by_ref().take(25).collect();
                let next = page.next().map(|_| offset + items.len());
                Ok(json!({"items":items,"nextOffset":next}))
            })
            .await
            .map_err(|_| AppIpcError::new("settings_unavailable", "Hook discovery failed"))??
        };
        Ok(json!({"settings":settings,"schema":schema}))
    }
}
