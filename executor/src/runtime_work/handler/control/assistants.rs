//! Owner-initiated assistant drafts use the same review slot as the default assistant.
//! A control request cannot approve a draft, bind sources, or speak for an assistant.
use super::super::{
    runtime_owner::connection_owner_key, stand_in::settings_error,
    stand_in_conversations::conversation_task_id,
};
use super::*;
use crate::runtime_work::util::private_stand_in_chat;
use wegent_local_task_store::StandInProfileDraft;

#[cfg(test)]
mod tests;

pub(super) fn owner_scope_required() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Use a verified personal conversation on this device. If this conversation is bound to a project, open a new conversation outside the project.",
    )
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_assistants(
        &self,
        context: &ControlContext,
        operation: &str,
        required: ControlOperationAuthority,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        let denied =
            || AppIpcError::new("permission_denied", "A verified personal owner is required");
        let user = self
            .control_account_scope_for(context, required)
            .await?
            .ok_or_else(|| match required {
                ControlOperationAuthority::DirectRead => denied(),
                _ => owner_scope_required(),
            })?
            .user;
        let owner = self
            .verified_grant_connection()
            .await?
            .filter(|connection| connection.authenticated_user_id == Some(user))
            .ok_or_else(denied)?;
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _guard = gate.lock().await;
        if self
            .backend_connection_snapshot()?
            .is_none_or(|current| connection_owner_key(&current) != connection_owner_key(&owner))
        {
            return Err(denied());
        }
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        let settings = store
            .configured_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if settings["userId"] != user {
            return Err(AppIpcError::new(
                "permission_denied",
                "Assistant account mismatch",
            ));
        }
        match operation {
            "list_assistants" => {
                let pending = store
                    .stand_in_proposal(user, None)
                    .map_err(settings_error)?;
                let stopped = store.stopped_assistant_ids(user).map_err(settings_error)?;
                Ok(self.assistant_list(
                    user,
                    &settings,
                    &pending,
                    &stopped,
                    args["role_id"].as_str(),
                ))
            }
            "propose_assistant" => {
                let change = AssistantChange::parse(user, &args)?;
                self.propose_assistant(user, &store, settings, change)
            }
            _ => Err(AppIpcError::new(
                "not_found",
                "Unknown assistant capability",
            )),
        }
    }

    fn assistant_list(
        &self,
        user: i64,
        settings: &Value,
        pending: &Value,
        stopped: &std::collections::BTreeSet<String>,
        requested: Option<&str>,
    ) -> Value {
        let mut items = Vec::new();
        // Profiles contain at most 100 roles. Only a targeted lookup reads a conversation.
        for role in settings["roles"].as_array().into_iter().flatten() {
            let Some(id) = role["id"].as_str() else {
                continue;
            };
            if id == "@primary"
                || requested.is_some_and(|target| target != id)
                || !self.stand_in_role_runs_here(role)
            {
                continue;
            }
            let enabled = role["enabled"] == true && !stopped.contains(id);
            let mut item = json!({"role_id":id,"name":role["name"],"enabled":enabled});
            if requested.is_some() {
                item["prompt"] = role["prompt"].clone();
                if let Some(mode) = role["taskPermissions"]["permissionMode"].as_str() {
                    item["task_permission_mode"] = json!(mode);
                }
                if enabled {
                    if let Some(conversation) = self.assistant_private_conversation(user, id) {
                        item["conversation_id"] = json!(conversation);
                    }
                }
            }
            items.push(item);
        }
        json!({"device_id":self.device_id,"version":settings["version"],
            "pending_proposal_id":pending["id"],"items":items})
    }

    fn assistant_private_conversation(&self, user: i64, id: &str) -> Option<String> {
        let identity = conversation_task_id(user, Some(id));
        let task = self.store.identity_conversation_target(&identity);
        let current = self.store.read_loaded_task(&task, |link| {
            let handle = &link.runtime_handle;
            let origin = &handle["origin"];
            private_stand_in_chat(origin)
                && origin["userId"] == user
                && origin["standInId"] == id
                && origin["deviceId"] == self.device_id
                && handle["executionRequest"]["user_id"] == user
                && handle["standInIdentityHistorical"] != true
                && link.status != "archived"
        })?;
        current.then(|| workbench_control::conversation_id(&self.device_id, &task))
    }

    fn propose_assistant(
        &self,
        user: i64,
        store: &LocalTaskStore,
        settings: Value,
        change: AssistantChange<'_>,
    ) -> Result<Value, AppIpcError> {
        let current = settings["version"].clone();
        let Some(draft) = change.draft(self, settings)? else {
            return Ok(json!({"status":"unchanged","version":current,
                "role_id":change.id,"proposal_id":null}));
        };
        let summary = if change.create {
            "Create an independent personal assistant with read-only task access and no source or project subscriptions. The owner can adjust permissions in assistant settings."
        } else {
            "Update the selected personal assistant's name or instructions. Keep its sources and permissions unchanged."
        };
        let proposal = store
            .propose_default_profile_if_vacant(user, &self.device_id, summary, draft)
            .map_err(|error| match error {
                crate::task_runtime::TaskRuntimeError::StandInProposalPending => {
                    AppIpcError::new("proposal_pending", error.to_string())
                }
                other => settings_error(other),
            })?;
        Ok(json!({"status":"pending_confirmation","version":current,
            "role_id":change.id,"proposal_id":proposal["id"]}))
    }
}

struct AssistantChange<'a> {
    id: String,
    create: bool,
    version: i64,
    args: &'a Value,
}

impl<'a> AssistantChange<'a> {
    fn parse(user: i64, args: &'a Value) -> Result<Self, AppIpcError> {
        let version = args["version"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "Missing profile version"))?;
        let (id, create) = match (args["request_key"].as_str(), args["role_id"].as_str()) {
            (Some(key), None) if args["name"].is_string() && args["prompt"].is_string() => {
                let digest = Sha256::digest(format!("personal-assistant\0{user}\0{key}"));
                (format!("{digest:x}"), true)
            }
            (None, Some(id)) if args["name"].is_string() || args["prompt"].is_string() => {
                (id.to_owned(), false)
            }
            _ => return Err(AppIpcError::new(
                "bad_request",
                "Use request_key, name and prompt to create, or role_id and changed name or prompt to edit",
            )),
        };
        Ok(Self {
            id,
            create,
            version,
            args,
        })
    }

    fn draft(
        &self,
        handler: &RuntimeWorkRpcHandler,
        mut settings: Value,
    ) -> Result<Option<StandInProfileDraft>, AppIpcError> {
        let row = settings["roles"]
            .as_array_mut()
            .and_then(|roles| roles.iter_mut().find(|role| role["id"] == self.id));
        let missing = || AppIpcError::new("not_found", "Assistant not found on this device");
        if let Some(role) = row {
            if self.id == "@primary" || !handler.stand_in_role_runs_here(role) {
                return Err(missing());
            }
            if ["name", "prompt"]
                .iter()
                .all(|key| self.args.get(*key).is_none_or(|value| role[*key] == *value))
            {
                return Ok(None);
            }
            if self.create {
                return Err(AppIpcError::new(
                    "request_key_conflict",
                    "This request_key already identifies a different assistant configuration",
                ));
            }
            for key in ["name", "prompt"] {
                if let Some(value) = self.args.get(key) {
                    role[key] = value.clone();
                }
            }
        } else if !self.create {
            return Err(missing());
        }
        if settings["version"] != self.version {
            return Err(settings_error(
                crate::task_runtime::TaskRuntimeError::VersionConflict,
            ));
        }
        Ok(Some(if self.create {
            StandInProfileDraft::CreateRole {
                version: self.version,
                role: json!({"id":self.id,"name":self.args["name"],"prompt":self.args["prompt"],
                    "executionDeviceId":handler.device_id,"enabled":true,"connections":[],
                    "collaboration":{"enabled":false,"allProjects":false,"projects":[],"excludedProjects":[],"tags":[],
                        "policy":{"automatic":false,"askBeforeAct":true,"immediate":true}}}),
            }
        } else {
            StandInProfileDraft::Edit(settings)
        }))
    }
}
