//! Bind A2A receipts and external disclosures to the originating private conversation.
use super::*;
use crate::runtime_work::handler::{
    command_journal::{self, CommandState},
    stand_in_proposal_continuations::{owner_revision_is_after_last_stop, OWNER},
};

fn digest(value: Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string().as_bytes()))
}

pub(super) fn message_id(scope: &str, request: &Value) -> String {
    digest(json!(["a2a-message", scope, request]))
}

fn binding(field: &str, id: &Value) -> String {
    format!("a2a-{}", digest(json!([field, id])))
}

pub(super) fn require_binding(
    store: &LocalTaskStore,
    scope: &str,
    field: &str,
    id: &Value,
) -> Result<Value, AppIpcError> {
    store
        .claimed_board_operation(&binding(field, id), scope)
        .map_err(settings_error)?
        .filter(|stored| stored == true || (field == "id" && stored["requireAllPeers"] == true))
        .ok_or_else(|| denied("This A2A reference does not belong to this conversation"))
}

// A model should not have to transcribe a long opaque server id to resume
// a pending request. Keep this receipt scoped exactly like its message id.
pub(super) fn remember_pending(
    store: &LocalTaskStore,
    scope: &str,
    request: &Value,
    id: &Value,
) -> Result<(), AppIpcError> {
    let receipt = binding("pending", &json!(message_id(scope, request)));
    if !store
        .claim_board_operation(&receipt, scope, id)
        .map_err(settings_error)?
        && pending_id(store, scope, request)? != *id
    {
        return Err(denied("A2A request id is already bound to another task"));
    }
    Ok(())
}

pub(super) fn pending_id(
    store: &LocalTaskStore,
    scope: &str,
    request: &Value,
) -> Result<Value, AppIpcError> {
    store
        .claimed_board_operation(
            &binding("pending", &json!(message_id(scope, request))),
            scope,
        )
        .map_err(settings_error)?
        .ok_or_else(|| denied("Unknown pending A2A request in this conversation"))
}

// Store just the identities needed by valid_result. In particular the
// external approval is not reusable and must not be copied to a receipt.
fn receipt_identity(target: &Value) -> Value {
    match target["kind"].as_str() {
        Some("assistant") => json!({"kind":"assistant","groupId":target["groupId"],
            "userId":target["userId"],"address":target["address"]}),
        Some("external") => json!({"kind":"external","projectId":target["projectId"],
            "agentId":target["agentId"]}),
        _ => json!({"kind":"agent","teamId":target["teamId"],"instanceId":target["instanceId"]}),
    }
}

pub(super) fn remember(
    store: &LocalTaskStore,
    scope: &str,
    task: &Value,
    args: &Value,
) -> Result<(), AppIpcError> {
    let mut receipt = Value::Bool(true);
    if args["requireAllPeers"] == true {
        let identities = |field: &str| {
            args[field]
                .as_array()
                .into_iter()
                .flatten()
                .map(receipt_identity)
                .collect::<Vec<_>>()
        };
        receipt = json!({"targets":identities("targets"), "peers":identities("peers"),
            "requireAllPeers":true, "contextId":task["contextId"]});
    }
    for (field, value) in [("id", receipt), ("contextId", Value::Bool(true))] {
        let id = &task[field];
        if !store
            .claim_board_operation(&binding(field, id), scope, &value)
            .map_err(settings_error)?
            && require_binding(store, scope, field, id)? != value
        {
            return Err(denied("A2A receipt binding changed"));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExternalApproval {
    kind: String,
    project_id: String,
    agent_id: String,
    approved_text: String,
}

fn approved(message: &str, targets: &[&Value]) -> bool {
    let mut missing = targets.to_vec();
    for line in message
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('{'))
    {
        let Ok(grant) = serde_json::from_str::<ExternalApproval>(line) else {
            continue;
        };
        missing.retain(|target| {
            !(grant.kind == "external"
                && target["projectId"] == grant.project_id
                && target["agentId"] == grant.agent_id
                && target["approvedText"] == grant.approved_text)
        });
    }
    missing.is_empty()
}

fn current_owner(
    link: &RuntimeTaskLink,
    identity: &StandInMcpIdentity,
    command: &str,
) -> Option<Value> {
    let request = &link.runtime_handle["executionRequest"];
    let owner = &request[OWNER];
    (owner["commandId"] == command
        && request["runtime_command_id"] == command
        && owner["userId"] == identity.user
        && owner["taskId"] == identity.task_id
        && owner["roleId"].as_str() == identity.role.as_deref()
        && owner["deviceId"] == identity.device
        && owner["cancelled"] == false
        && owner_revision_is_after_last_stop(link, owner["revision"].as_u64()?)
        && link
            .runtime_handle
            .get(OWNER)
            .is_none_or(|latest| latest == owner))
    .then(|| owner.clone())
}

impl RuntimeWorkRpcHandler {
    pub(super) fn agent_scope(
        &self,
        identity: &StandInMcpIdentity,
        connection: &ConnectionConfig,
    ) -> Result<String, AppIpcError> {
        self.store
            .read_task(&identity.task_id, |link| {
                digest(json!([
                    "a2a-chat",
                    connection.backend_url,
                    identity.user,
                    identity.device,
                    identity.role,
                    identity.task_id,
                    link.created_at,
                    link.thread_id
                ]))
            })
            .ok_or_else(|| denied("The A2A conversation is unavailable"))
    }

    pub(super) fn require_external_approval(
        &self,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
        args: &Value,
    ) -> Result<(), AppIpcError> {
        let external: Vec<_> = ["targets", "peers"]
            .iter()
            .filter_map(|field| args[*field].as_array())
            .flatten()
            .filter(|target| target["kind"] == "external")
            .collect();
        if external.is_empty() {
            return Ok(());
        }
        let reject = || {
            denied("External delivery requires the exact approved target and text in the current direct owner message")
        };
        let command = command.ok_or_else(reject)?;
        // The saved execution profile deliberately strips user input. Only inspect
        // the admitted command, never a reconstructed prompt or chat history.
        let owner = {
            let commands = self.command_journal.lock().map_err(|_| reject())?;
            let entry = commands
                .get(&command_journal::key(&identity.task_id, command))
                .ok_or_else(reject)?;
            if !matches!(
                entry.state,
                CommandState::Started | CommandState::Dispatching
            ) {
                return Err(reject());
            }
            let extra = &entry.turn.request.extra;
            let message = extra
                .get("runtime_command_input")
                .and_then(|input| input["message"].as_str())
                .ok_or_else(reject)?;
            if !approved(message, &external) {
                return Err(reject());
            }
            extra.get(OWNER).cloned().ok_or_else(reject)?
        };
        if self
            .store
            .read_task(&identity.task_id, |link| {
                current_owner(link, identity, command)
            })
            .flatten()
            != Some(owner)
        {
            return Err(reject());
        }
        Ok(())
    }
}
