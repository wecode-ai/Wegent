//! Only the authenticated desktop owner can claim and complete a settings request.
//! Keep patches off the event bus and remove them on cancellation or scope change.
use super::*;

#[derive(Default)]
pub(super) struct Requests(Mutex<BTreeMap<Uuid, Request>>);

struct Request {
    arguments: Option<Value>,
    result: oneshot::Sender<Result<Value, AppIpcError>>,
}

type SettingsReply = oneshot::Receiver<Result<Value, AppIpcError>>;

struct Ticket(Weak<AssistantApprovalOwner>, Uuid);

impl Drop for Ticket {
    fn drop(&mut self) {
        if let Some(owner) = self.0.upgrade() {
            if let Ok(mut requests) = owner.settings.0.lock() {
                requests.remove(&self.1);
            }
        }
    }
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "settings_unavailable",
        "Desktop settings unavailable on this device. Check the saved value before retrying.",
    )
}

impl Requests {
    pub(super) fn invalidate(&self) {
        if let Ok(mut requests) = self.0.lock() {
            requests.clear();
        }
    }
}

impl AssistantApprovalOwner {
    pub(crate) fn respond_settings(&self, params: &Value) -> Result<Value, AppIpcError> {
        let id = params["requestId"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or_else(unavailable)?;
        let mut requests = self.settings.0.lock().map_err(|_| unavailable())?;
        let request = requests.get_mut(&id).ok_or_else(unavailable)?;
        if params["action"] == "claim" {
            return request.arguments.take().ok_or_else(unavailable);
        }
        if params["action"] == "verify" && request.arguments.is_none() {
            return Ok(json!({"active":true}));
        }
        if params["action"] == "busy" && request.arguments.is_some() {
            requests
                .remove(&id)
                .ok_or_else(unavailable)?
                .result
                .send(Err(AppIpcError::new("busy", "Desktop settings are busy")))
                .map_err(|_| unavailable())?;
            return Ok(json!({"recorded":true}));
        }
        if request.arguments.is_some() || params["action"] != "complete" {
            return Err(unavailable());
        }
        let result = match params.get("result") {
            Some(value) if value.is_object() => Ok(value.clone()),
            _ if params["error"] == "invalid_settings" => Err(AppIpcError::new("bad_request","Unknown setting or invalid value. Check the schema returned by get_workbench_settings.")),
            _ => Err(unavailable()),
        };
        requests
            .remove(&id)
            .ok_or_else(unavailable)?
            .result
            .send(result)
            .map_err(|_| unavailable())?;
        Ok(json!({"recorded":true}))
    }

    fn start_settings(
        self: &Arc<Self>,
        arguments: Value,
    ) -> Result<(Ticket, SettingsReply), AppIpcError> {
        let mut requests = self.settings.0.lock().map_err(|_| unavailable())?;
        if requests.len() >= 16 {
            return Err(AppIpcError::new(
                "busy",
                "Too many pending desktop settings requests",
            ));
        }
        let id = Uuid::new_v4();
        let (result, receiver) = oneshot::channel();
        self.writer.try_send(Arc::new(json!({"type":"event","event":"runtime.workbench.settings","payload":{"requestId":id}}))).map_err(|_| unavailable())?;
        requests.insert(
            id,
            Request {
                arguments: Some(arguments),
                result,
            },
        );
        Ok((Ticket(Arc::downgrade(self), id), receiver))
    }
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler::control) async fn request_desktop_settings(
        &self,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        // App downloads and interactive removal confirmations outlive a preference read.
        let timeout = match args["scope"].as_str() {
            Some("app_lifecycle" | "app_market" | "project_management" | "supervisor_control") => {
                60
            }
            _ => 8,
        };
        let (_ticket, result) = self
            .event_tx
            .as_ref()
            .and_then(desktop_owner)
            .ok_or_else(unavailable)?
            .start_settings(args)?;
        tokio::time::timeout(Duration::from_secs(timeout), result)
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn settings_claims_are_private_and_revoked_on_scope_change_or_cancellation() {
        let (runtime, mut public) = broadcast::channel(2);
        let (writer, mut events) = mpsc::channel(4);
        let owner =
            RuntimeWorkRpcHandler::attach_assistant_schedule_owner(&runtime, &writer).unwrap();
        let patch = json!({"patch":{"language":"en"}});
        let (ticket, reply) = owner.start_settings(patch.clone()).unwrap();
        let wake = events.try_recv().unwrap();
        assert_eq!(wake["payload"], json!({"requestId":ticket.1}));
        assert!(matches!(
            public.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        let action = |action| json!({"requestId":ticket.1,"action":action});
        assert!(owner.respond_settings(&action("complete")).is_err());
        assert_eq!(owner.respond_settings(&action("claim")).unwrap(), patch);
        assert!(owner.respond_settings(&action("claim")).is_err());
        owner.respond_settings(&action("verify")).unwrap();
        owner.invalidate();
        assert!(owner.respond_settings(&action("verify")).is_err());
        assert!(reply.await.is_err());
        let (pending, _) = owner.start_settings(patch).unwrap();
        let claim = json!({"requestId":pending.1,"action":"claim"});
        drop(pending);
        assert!(owner.respond_settings(&claim).is_err());
    }
}
