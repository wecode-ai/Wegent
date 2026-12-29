//! Bind a wait to its decision turn without persisting callback credentials.
use super::*;
use crate::runtime_work::reader::RuntimeReader;
use crate::workbench_control::read_budget::ReadBudget;

fn scope(link: &RuntimeTaskLink, turn: &str) -> Option<Value> {
    let handle = &link.runtime_handle;
    let origin = &handle["origin"];
    let dispatch = handle["collaborationDispatchTaskId"].as_str()?;
    if !dispatch.starts_with("codex-queue-")
        || origin["dispatchRole"] != "manager"
        || origin["dispatch_kind"] != "collaboration_group"
        || origin["dispatch_protocol_version"] != 2
        || turn.is_empty()
    {
        return None;
    }
    Some(json!({"project_id":origin["cloudProjectId"].as_str()?,
        "loop_item_id":origin["loopItemId"].as_str()?, "dispatch_id":origin["dispatchId"].as_str()?,
        "runtime_task_id":link.local_task_id,"dispatch_task_id":dispatch,"event_turn":turn}))
}

pub(super) fn binding(link: &RuntimeTaskLink, request: &ExecutionRequest) -> Option<Value> {
    let turn = request
        .extra
        .get("manager_event_turn")
        .and_then(Value::as_str)
        .unwrap_or(&request.subtask_id);
    scope(link, turn)
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "The manager event no longer matches the active Issue turn",
    )
}

pub(super) struct Callback {
    binding: Value,
    connection: ConnectionConfig,
    token: String,
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn register_comment_wait(
        &self,
        link: &RuntimeTaskLink,
        binding: &Value,
    ) -> Result<(), AppIpcError> {
        let (_, response) = self.manager_event_request(link, binding, true).await?;
        if response["armed"] != true {
            return Err(denied());
        }
        Ok(())
    }

    async fn manager_event_request(
        &self,
        link: &RuntimeTaskLink,
        binding: &Value,
        arm: bool,
    ) -> Result<(ConnectionConfig, Value), AppIpcError> {
        let turn = binding["event_turn"].as_str().ok_or_else(denied)?;
        if scope(link, turn).as_ref() != Some(binding) {
            return Err(denied());
        }
        let connection = self.backend_connection_snapshot()?.ok_or_else(denied)?;
        let relay = self
            .device_role_relay
            .lock()
            .map_err(|_| denied())?
            .clone()
            .filter(|relay| relay.backend == connection.backend_url)
            .ok_or_else(|| {
                AppIpcError::new(
                    "runtime_unavailable",
                    "Manager event requires the original device connection",
                )
            })?;
        let reader = RuntimeReader::on_device(relay, ReadBudget::new(Duration::from_secs(30)));
        let mut params = binding.clone();
        if arm {
            params["arm_comment"] = json!(true);
        }
        let response = reader.manager_profiles(&self.device_id, params).await?;
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection) {
            return Err(denied());
        }
        if response["code"] == "profiles_unavailable" {
            return Err(AppIpcError::new(
                "runtime_unavailable",
                "Manager authorization temporarily unavailable",
            ));
        }
        Ok((connection, response))
    }

    pub(super) async fn manager_callback(
        &self,
        link: &RuntimeTaskLink,
        binding: &Value,
    ) -> Result<Callback, AppIpcError> {
        let (connection, response) = self.manager_event_request(link, binding, false).await?;
        let token = response["manager_callback_token"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(denied)?;
        Ok(Callback {
            connection,
            token: token.to_owned(),
            binding: binding.clone(),
        })
    }

    pub(super) fn apply_manager_callback(
        &self,
        link: &RuntimeTaskLink,
        callback: Callback,
        request: &mut ExecutionRequest,
    ) -> Result<(), AppIpcError> {
        let Callback {
            connection,
            token,
            binding,
        } = callback;
        let turn = binding["event_turn"].as_str().ok_or_else(denied)?;
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection)
            || scope(link, turn).as_ref() != Some(&binding)
            || !request.project_group_execution()
            || request.extra.get("origin").is_none_or(|origin| {
                origin["dispatchId"] != binding["dispatch_id"]
                    || origin["dispatchRole"] != "manager"
                    || origin["cloudProjectId"] != binding["project_id"]
                    || origin["loopItemId"] != binding["loop_item_id"]
            })
        {
            return Err(denied());
        }
        // The event continues the decision, not the original comment reply.
        // A directed reply would publish the decision comment a second time.
        request.extra.remove("issue_comment_trigger_id");
        request.backend_url = Some(connection.backend_url);
        request.auth_token = Some(token);
        request
            .extra
            .insert("manager_event_turn".into(), json!(turn));
        Ok(())
    }
}
