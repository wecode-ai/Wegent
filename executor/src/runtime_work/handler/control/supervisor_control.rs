use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_supervisor(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
        operation: &str,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        self.require_desktop_owner(context).await?;
        let binding = Self::local_control_binding(link);
        let run_now = operation == "run_conversation_supervisor_now";
        self.validate_supervisor_target(link, &binding, run_now)?;
        // The desktop resolves the selected model and keeps provider credentials private.
        let mut reply=self.request_desktop_settings(json!({
            "scope":"supervisor_control","target":link.local_task_id,
            "patch":{"binding":binding,"runNow":run_now,"mode":args["mode"],"model":args["model"],
                     "instructions":args["instructions"],"intervalSeconds":args["interval_seconds"]}
        })).await?;
        Ok(reply["settings"].take())
    }

    pub(super) fn local_control_binding(link: &RuntimeTaskLink) -> Value {
        json!({
            "taskId":link.local_task_id,"runtime":link.runtime,"threadId":link.thread_id,
            "workspacePath":link.workspace_path,"sessionId":runtime_session_id_from_link(link)
        })
    }

    pub(super) fn validate_local_control_target(
        &self,
        link: &RuntimeTaskLink,
        binding: &Value,
    ) -> Result<(), AppIpcError> {
        let origin = crate::runtime_work::util::runtime_origin(&link.runtime_handle);
        if binding["taskId"] != link.local_task_id
            || binding["runtime"] != link.runtime
            || binding["threadId"].as_str() != link.thread_id.as_deref()
            || binding["workspacePath"] != link.workspace_path
            || binding["sessionId"].as_str() != runtime_session_id_from_link(link).as_deref()
            || binding
                .get("expiresAt")
                .is_some_and(|expiry| expiry.as_i64().unwrap_or_default() <= now_ms())
            || link.status == "archived"
            || workbench_control::restricted_origin(origin)
            || cloud_bound(link)
            || origin.is_some_and(|value| {
                value["type"] == "issue_dispatch"
                    || value
                        .get("loopItemId")
                        .or_else(|| value.get("loop_item_id"))
                        .is_some_and(|id| !id.is_null())
            })
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "Conversation target changed or is read-only",
            ));
        }
        Ok(())
    }

    pub(in crate::runtime_work::handler) fn validate_supervisor_target(
        &self,
        link: &RuntimeTaskLink,
        binding: &Value,
        run_now: bool,
    ) -> Result<(), AppIpcError> {
        self.validate_local_control_target(link, binding)?;
        if run_now
            && (runtime_session_id_from_link(link).is_none()
                || !link
                    .supervisor
                    .as_ref()
                    .is_some_and(|state| !matches!(state.status.as_str(), "checking" | "disabled")))
        {
            return Err(AppIpcError::new(
                "bad_request",
                "Supervisor requires a ready session and an idle configured supervisor",
            ));
        }
        Ok(())
    }
}
