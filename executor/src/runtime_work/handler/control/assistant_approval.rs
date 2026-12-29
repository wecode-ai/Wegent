//! Private desktop Owner channel. Neither calendar decisions nor configuration
//! requests may pass through the public event hub or replay log.
mod settings;
use super::super::runtime_owner::connection_owner_key;
use super::*;
use uuid::Uuid;

const APPROVAL_TIMEOUT: Duration = Duration::from_secs(45);
// A managed executor has one desktop Owner. Keep test/runtime instances isolated
// by their actual event channel, not a device id supplied in a task.
static DESKTOP_OWNERS: Mutex<Vec<Weak<AssistantApprovalOwner>>> = Mutex::new(Vec::new());

pub(crate) struct AssistantApprovalOwner {
    runtime: broadcast::Sender<Value>,
    writer: mpsc::Sender<Arc<Value>>,
    pending: Mutex<Option<Pending>>,
    settings: settings::Requests,
}

struct Pending {
    id: Uuid,
    preview: Option<Value>,
    deadline: tokio::time::Instant,
    result: oneshot::Sender<bool>,
    account: ApprovalAccount,
}

struct ApprovalAccount {
    connection: Weak<Mutex<Option<ConnectionConfig>>>,
    key: [u8; 32],
}

impl ApprovalAccount {
    fn current(&self) -> bool {
        self.connection.upgrade().is_some_and(|slot| {
            slot.lock().is_ok_and(|connection| {
                connection
                    .as_ref()
                    .is_some_and(|value| connection_owner_key(value) == self.key)
            })
        })
    }
}

struct Decision {
    owner: Weak<AssistantApprovalOwner>,
    id: Uuid,
    deadline: tokio::time::Instant,
    result: oneshot::Receiver<bool>,
}

fn desktop_owner(runtime: &broadcast::Sender<Value>) -> Option<Arc<AssistantApprovalOwner>> {
    DESKTOP_OWNERS
        .lock()
        .ok()?
        .iter()
        .filter_map(Weak::upgrade)
        .find(|owner| owner.runtime.same_channel(runtime))
}

impl AssistantApprovalOwner {
    fn request(
        self: &Arc<Self>,
        preview: Value,
        account: ApprovalAccount,
    ) -> Result<Decision, AppIpcError> {
        let mut pending = self.pending.lock().map_err(|_| unavailable())?;
        if pending.is_some() {
            return Err(AppIpcError::new(
                "confirmation_pending",
                "Finish the current assistant calendar confirmation first",
            ));
        }
        let id = Uuid::new_v4();
        let deadline = tokio::time::Instant::now() + APPROVAL_TIMEOUT;
        let (sender, result) = oneshot::channel();
        // The private writer bypasses event broadcasting, persistence and replay.
        self.writer.try_send(Arc::new(json!({
            "type":"event", "event":"runtime.assistant_schedule.confirmation", "payload":{"requestId":id.to_string()}
        }))).map_err(|_| unavailable())?;
        *pending = Some(Pending {
            id,
            preview: Some(preview),
            deadline,
            result: sender,
            account,
        });
        Ok(Decision {
            owner: Arc::downgrade(self),
            id,
            deadline,
            result,
        })
    }

    pub(crate) fn respond(&self, params: &Value) -> Result<Value, AppIpcError> {
        let id = params["requestId"]
            .as_str()
            .and_then(|value| Uuid::parse_str(value).ok())
            .ok_or_else(denied)?;
        let mut slot = self.pending.lock().map_err(|_| unavailable())?;
        let pending = slot
            .as_mut()
            .filter(|request| request.id == id && !request.result.is_closed())
            .ok_or_else(denied)?;
        let now = tokio::time::Instant::now();
        if pending.deadline <= now || !pending.account.current() {
            slot.take();
            return Err(denied());
        }
        let approved = match params["action"].as_str() {
            Some("preview") => {
                let mut preview = pending.preview.take().ok_or_else(denied)?;
                preview["remainingMs"] = json!((pending.deadline - now).as_millis() as u64);
                return Ok(preview);
            }
            Some("approve") if pending.preview.is_none() => true,
            Some("cancel") => false,
            _ => return Err(denied()),
        };
        slot.take()
            .ok_or_else(denied)?
            .result
            .send(approved)
            .map_err(|_| denied())?;
        Ok(json!({"recorded":true}))
    }

    pub(crate) fn invalidate(&self) {
        self.settings.invalidate();
        if let Ok(mut slot) = self.pending.lock() {
            slot.take();
        }
    }
}

impl Decision {
    async fn wait(mut self) -> Result<(), AppIpcError> {
        match tokio::time::timeout_at(self.deadline, &mut self.result).await {
            Err(_) => Err(AppIpcError::new(
                "confirmation_timeout",
                "Assistant calendar confirmation expired without saving",
            )),
            Ok(Err(_)) => Err(unavailable()),
            Ok(Ok(false)) => Err(denied()),
            Ok(Ok(true)) => Ok(()),
        }
    }
}

impl Drop for Decision {
    fn drop(&mut self) {
        if let Some(owner) = self.owner.upgrade() {
            if let Ok(mut slot) = owner.pending.lock() {
                if let Some(pending) = slot.take_if(|pending| pending.id == self.id) {
                    if pending.preview.is_none() {
                        let _ = owner.writer.try_send(Arc::new(json!({
                            "type":"event", "event":"runtime.assistant_schedule.dismiss", "payload":{"requestId":self.id.to_string()}
                        })));
                    }
                }
            }
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(crate) fn attach_assistant_schedule_owner(
        runtime: &broadcast::Sender<Value>,
        writer: &mpsc::Sender<Arc<Value>>,
    ) -> Option<Arc<AssistantApprovalOwner>> {
        let mut owners = DESKTOP_OWNERS.lock().ok()?;
        owners.retain(|binding| binding.strong_count() != 0);
        if owners.len() >= 8
            || owners
                .iter()
                .filter_map(Weak::upgrade)
                .any(|owner| owner.runtime.same_channel(runtime))
        {
            return None;
        }
        let owner = Arc::new(AssistantApprovalOwner {
            runtime: runtime.clone(),
            writer: writer.clone(),
            pending: Mutex::new(None),
            settings: Default::default(),
        });
        owners.push(Arc::downgrade(&owner));
        Some(owner)
    }

    /// The caller builds a redacted preview from validated calendar state,
    /// releases the write gate and revalidates that exact snapshot on return.
    pub(super) async fn request_assistant_approval(
        &self,
        context: &ControlContext,
        user: i64,
        detail: Value,
    ) -> Result<(), AppIpcError> {
        if detail["deviceId"] != self.device_id {
            return Err(denied());
        }
        self.validate_control_origin(context, true)?;
        let key = self
            .backend_connection_snapshot()?
            .as_ref()
            .filter(|connection| connection.authenticated_user_id == Some(user))
            .map(connection_owner_key)
            .ok_or_else(denied)?;
        let account = ApprovalAccount {
            connection: Arc::downgrade(&self.backend_connection),
            key,
        };
        let owner = self
            .event_tx
            .as_ref()
            .and_then(desktop_owner)
            .ok_or_else(unavailable)?;
        let decision = owner.request(detail, account)?;
        // The socket is the sole long-lived owner. Dropping it revokes the
        // pending request even if the user hasn't dismissed the native dialog.
        drop(owner);
        decision.wait().await
    }
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Assistant calendar change was not authorized by the current desktop owner",
    )
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "confirmation_unavailable",
        "Open Wework on this device to confirm the assistant calendar change",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn calendar_approval_is_bound_to_one_preview_account_and_live_socket() {
        let (runtime, mut public) = broadcast::channel(2);
        let (writer, mut events) = mpsc::channel(4);
        let owner =
            RuntimeWorkRpcHandler::attach_assistant_schedule_owner(&runtime, &writer).unwrap();
        assert!(
            RuntimeWorkRpcHandler::attach_assistant_schedule_owner(&runtime, &writer).is_none()
        );
        let config = ConnectionConfig {
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        let key = connection_owner_key(&config);
        let current = Arc::new(Mutex::new(Some(config)));
        let account = || ApprovalAccount {
            connection: Arc::downgrade(&current),
            key,
        };
        let preview = json!({"message":"Private instructions","historyWindowHours":12});
        let decision = owner.request(preview.clone(), account()).unwrap();
        assert!(owner.request(preview.clone(), account()).is_err());
        let event = events.try_recv().unwrap();
        let id = decision.id.to_string();
        assert_eq!(event["payload"], json!({"requestId":id}));
        assert!(matches!(
            public.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        let action = |action| json!({"requestId":id, "action":action});
        assert!(owner.respond(&action("approve")).is_err());
        assert_eq!(
            owner.respond(&action("preview")).unwrap()["message"],
            preview["message"]
        );
        assert!(owner.respond(&action("preview")).is_err());
        owner.respond(&action("approve")).unwrap();
        assert!(owner.respond(&action("approve")).is_err());
        decision.wait().await.unwrap();

        let pending = owner.request(preview.clone(), account()).unwrap();
        drop(pending);
        let switched = owner.request(preview.clone(), account()).unwrap();
        let saved = current.lock().unwrap().take();
        assert!(owner
            .respond(&json!({"requestId":switched.id.to_string(),"action":"preview"}))
            .is_err());
        assert!(switched.wait().await.is_err());
        *current.lock().unwrap() = saved;
        let pending = owner.request(preview, account()).unwrap();
        drop(owner);
        assert!(desktop_owner(&runtime).is_none());
        assert_eq!(
            pending.wait().await.unwrap_err().code,
            "confirmation_unavailable"
        );
    }
}
