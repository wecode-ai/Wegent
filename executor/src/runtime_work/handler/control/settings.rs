use super::*;

fn invalid() -> AppIpcError {
    AppIpcError::new(
        "bad_request",
        "Invalid settings target or patch. Read get_workbench_settings for writable fields.",
    )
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

        let patch = args.get("patch");
        if patch.is_some_and(|value| {
            value
                .as_object()
                .is_none_or(|object| object.is_empty() || object.len() > 64)
        }) {
            return Err(invalid());
        }
        let scope = args["scope"].as_str().unwrap_or("desktop");
        if scope == "project" {
            let key = string_field(&args, "target").ok_or_else(invalid)?;
            if args.get("offset").is_some() {
                return Err(invalid());
            }
            return project_settings(key, patch.cloned()).await;
        }
        let targeted = matches!(scope, "smart_app" | "plugin");
        if args.get("offset").is_some()
            && (!targeted || args.get("target").is_some() || patch.is_some())
            || args.get("target").is_some() && !targeted
            || targeted && patch.is_some() && args.get("target").is_none()
        {
            return Err(invalid());
        }
        let schema = match scope {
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
