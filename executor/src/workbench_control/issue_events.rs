//! Project executors can only use one-shot subscriptions on their bound task.
//! They never acquire personal control or a connected-account credential.
use super::*;

pub(crate) fn issue_event_operation(name: &str) -> bool {
    matches!(
        name,
        "send_project_message"
            | "list_connection_event_providers"
            | "list_connection_event_resources"
            | "subscribe_connection_events"
            | "list_connection_event_subscriptions"
            | "cancel_connection_event_subscription"
    )
}

pub(crate) fn issue_event_tools() -> &'static [Value] {
    static TOOLS: std::sync::LazyLock<Vec<Value>> = std::sync::LazyLock::new(|| {
        let mut list:Vec<Value>=tools().iter()
        .filter(|tool|tool["name"].as_str().is_some_and(issue_event_operation))
        .cloned().map(|mut tool|{
            if tool["name"]=="list_connection_event_providers" {
                tool["description"]=json!("Discover project-authorized connections, temporary sources and the timer. Use list_connection_event_resources with an empty query to see the granted resources. No personal catalog is available.");
            }
            if tool["name"]=="list_connection_event_resources" {
                tool["description"]=json!("For project connections use provider_id, kind and query '' or a name. Follow nextCursor. Copy the entire returned item as source. For wework/timer use kind delay and query minutes.");
            }
            tool
        }).collect();
        list.push(json!({"name":"send_project_message","description":"Send one natively confirmed message via an exact allowSend project source. Arm a matching one-shot subscription with timeout_seconds before sending when a reply matters. Email requires to and subject. DingTalk direct requires to equal the contact id. For a group use the member id and include <@memberId> in text. Reuse message_key for the same message. Verify uncertain outcomes before retrying. Submitted does not prove delivery.",
            "inputSchema":{"type":"object","properties":{"source":{"type":"object"},"message_key":{"type":"string","minLength":1},"text":{"type":"string","minLength":1},"to":{"type":"string","minLength":1},"subject":{"type":"string","minLength":1}},"required":["source","message_key","text","to"],"additionalProperties":false},
            "annotations":{"readOnlyHint":false,"openWorldHint":true},"outputSchema":output_schema::capability("send_project_message")}));
        list
    });
    &TOOLS
}

pub(crate) fn issue_event_binding(origin: Option<&Value>) -> Option<Value> {
    let origin = origin?;
    if origin["type"] != "board_task"
        || origin["dispatch_role"] != "executor"
        || !origin["dispatch_id"].is_null()
        || !origin["dispatchId"].is_null()
        || !origin["dispatchRole"].is_null()
        || !origin["project_coordination"].is_null()
        || !origin["collaboration_group"].is_null()
        || origin["executionId"].as_i64()? <= 0
        || !["cloudProjectId", "loopItemId"]
            .into_iter()
            .all(|k| origin[k].as_str().is_some_and(|v| !v.is_empty()))
    {
        return None;
    }
    Some(
        json!({"project":origin["cloudProjectId"],"issue":origin["loopItemId"],"execution":origin["executionId"]}),
    )
}

impl ControlContext {
    pub(crate) fn for_issue_events(request: &ExecutionRequest) -> Option<Self> {
        let (device_id, task_id) = Self::address(request)?;
        issue_event_binding(request.extra.get("origin"))?;
        if external_work_kind(request).is_some() {
            return None;
        }
        let mut scoped = ExecutionRequest::default();
        for key in ["origin", "runtimeDeviceId", "runtimeLocalTaskId"] {
            scoped
                .extra
                .insert(key.into(), request.extra.get(key)?.clone());
        }
        Some(Self {
            request: scoped,
            device_id: device_id.into(),
            task_id: task_id.into(),
            use_runtime_backend: false,
            task_authority: None,
        })
    }
    pub(crate) fn issue_event_call(&self, operation: &str) -> bool {
        (operation != "send_project_message" || project_message_review(&self.request))
            && issue_event_operation(operation)
            && !self.use_runtime_backend
            && self.task_authority.is_none()
            && Self::address(&self.request) == Some((&self.device_id, &self.task_id))
            && external_work_kind(&self.request).is_none()
            && issue_event_binding(self.request.extra.get("origin")).is_some()
    }
}

pub(crate) fn project_message_review(request: &ExecutionRequest) -> bool {
    request.extra.get("origin").is_some_and(|o| {
        o["projectConnectionSend"] == true && issue_event_binding(Some(o)).is_some()
    })
}
