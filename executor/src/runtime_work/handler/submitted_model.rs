//! Explicit task-owned interfaces received through the authenticated backend RPC.
use super::*;
use serde::Deserialize;

pub(super) const BINDING_KEY: &str = "submittedModelBinding";

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SubmittedInterfaceIdentity {
    kind: SubmittedInterfaceKind,
    actor_user_id: i64,
    device_id: String,
    task_id: String,
    command_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generated_command_id: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    backend_url: Option<String>,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum SubmittedInterfaceKind {
    SubmittedInterface,
}

#[derive(Clone, Copy)]
pub(super) enum SubmittedInterfaceSource<'a> {
    Socket {
        envelope: &'a Value,
        backend: &'a str,
        current: &'a wegent_execution_contracts::ipc::SocketConnectionBinding,
    },
    #[cfg(test)]
    Fixture(&'a Value),
}

impl<'a> SubmittedInterfaceSource<'a> {
    pub(super) fn from_socket(
        envelope: &'a Value,
        socket: Option<&'a (
            String,
            wegent_execution_contracts::ipc::SocketConnectionBinding,
        )>,
    ) -> Result<Self, AppIpcError> {
        let (backend, current) = socket.ok_or_else(super::stand_in_role_delegation::denied)?;
        Ok(Self::Socket {
            envelope,
            backend,
            current,
        })
    }

    pub(super) fn envelope(self) -> &'a Value {
        match self {
            Self::Socket { envelope, .. } => envelope,
            #[cfg(test)]
            Self::Fixture(envelope) => envelope,
        }
    }

    pub(super) fn backend(
        self,
        _handler: &RuntimeWorkRpcHandler,
    ) -> Result<Option<String>, AppIpcError> {
        match self {
            Self::Socket {
                backend, current, ..
            } => current()
                .then(|| {
                    Some(backend.trim_end_matches('/').to_owned()).filter(|url| !url.is_empty())
                })
                .ok_or_else(super::stand_in_role_delegation::denied),
            #[cfg(test)]
            Self::Fixture(_) => _handler.submitted_interface_backend(),
        }
    }
}

pub(super) fn redact_persisted_submitted_interface(turn: &mut SpawnTurnRequest) {
    if turn.request.extra.contains_key(BINDING_KEY) {
        redact_execution_profile_secrets(&mut turn.request.model_config);
        if let Some(payload) = turn.send_payload.as_mut() {
            redact_execution_profile_secrets(payload);
        }
    }
}

// The old gateway used a canonical UUID v4 and stored the submitted binding
// without a generated-ID marker.
pub(super) fn legacy_gateway_command(id: &str) -> bool {
    id.strip_prefix("remote-command-").is_some_and(|id| {
        uuid::Uuid::parse_str(id).is_ok_and(|uuid| {
            uuid.get_version() == Some(uuid::Version::Random)
                && uuid.get_variant() == uuid::Variant::RFC4122
                && uuid.hyphenated().to_string() == id
        })
    })
}

pub(super) type LegacyOwnerReplayKey = (String, i64, String);
pub(super) type LegacyOwnerReplayIndex =
    std::collections::BTreeMap<LegacyOwnerReplayKey, std::collections::BTreeSet<(String, String)>>;

pub(super) fn legacy_owner_replay_key<'a>(
    command: &command_journal::RuntimeCommand,
    get: impl Fn(&str) -> Option<&'a Value>,
    device: &str,
) -> Option<LegacyOwnerReplayKey> {
    if command.turn.platform_command.is_some() || !legacy_gateway_command(&command.id) {
        return None;
    }
    let user = command.turn.request.extra.get("user_id")?.as_i64()?;
    let binding = get(BINDING_KEY)?;
    let origin = get("origin")?;
    if get("user_id")?.as_i64() != Some(user)
        || origin["type"] != "stand_in_identity"
        || origin["userId"].as_i64() != Some(user)
        || binding["kind"] != "submitted_interface"
        || binding["actorUserId"].as_i64() != Some(user)
        || binding["deviceId"] != device
        || binding["taskId"] != command.turn.local_task_id
        || binding["commandId"] != command.id
        || binding["generatedCommandId"].is_boolean()
    {
        return None;
    }
    let client = get("client_user_message_id")?
        .as_str()
        .filter(|id| !id.is_empty())?;
    Some((command.turn.local_task_id.clone(), user, client.to_owned()))
}

type ProjectedClients = (HashSet<String>, HashMap<String, Option<String>>);

#[derive(Default)]
pub(super) struct RestoredLegacyOwnerReplays {
    index: LegacyOwnerReplayIndex,
    projected_clients: HashMap<String, ProjectedClients>,
}

impl RestoredLegacyOwnerReplays {
    pub(super) fn record(
        &mut self,
        store: &RuntimeWorkStore,
        command: &command_journal::RuntimeCommand,
        device: &str,
    ) {
        if command.turn.platform_command.is_some() || !legacy_gateway_command(&command.id) {
            return;
        }
        let task = &command.turn.local_task_id;
        let key = command.legacy_owner_replay_key(device).or_else(|| {
            if command.turn.request.extra.contains_key(BINDING_KEY) {
                return None;
            }
            // Older terminal receipts dropped the execution request.
            store
                .read_loaded_task(task, |link| {
                    let saved = link
                        .runtime_handle
                        .get("executionRequest")
                        .or_else(|| link.runtime_handle.get("execution_request"));
                    if let Some(saved) =
                        saved.filter(|saved| saved[BINDING_KEY]["commandId"] == command.id)
                    {
                        if saved[BINDING_KEY]["deviceId"] != device
                            || saved[BINDING_KEY]["generatedCommandId"].is_boolean()
                        {
                            return None;
                        }
                        if let Some(key) =
                            legacy_owner_replay_key(command, |key| saved.get(key), device)
                        {
                            return Some(key);
                        }
                    }
                    // Multiple guidance messages can target the same native turn.
                    // Only a saved request can bind their client ID to this command.
                    if command.guidance_turn_id.is_some() {
                        return None;
                    }
                    let user = command.turn.request.extra.get("user_id")?.as_i64()?;
                    let origin = &link.runtime_handle["origin"];
                    let (_, thread, turn) = command.native.as_ref()?;
                    if origin["type"] != "stand_in_identity"
                        || origin["userId"].as_i64() != Some(user)
                        || origin["deviceId"] != device
                        || link.runtime_handle["turnIdsBySubtask"][&command.turn.request.subtask_id]
                            .as_str()
                            != Some(turn.as_str())
                    {
                        return None;
                    }
                    let (threads, clients) = self
                        .projected_clients
                        .entry(task.clone())
                        .or_insert_with(|| {
                            let threads: HashSet<_> =
                                crate::runtime_work::conversation_sessions::thread_ids(link)
                                    .unwrap_or_default()
                                    .into_iter()
                                    .collect();
                            (threads, native_client_messages(&link.runtime_handle))
                        });
                    if !threads.contains(thread) {
                        return None;
                    }
                    Some((task.clone(), user, clients.get(turn)?.clone()?))
                })
                .flatten()
        });
        if let Some(key) = key {
            self.index
                .entry(key)
                .or_default()
                .insert((command.fingerprint.clone(), command.id.clone()));
        }
    }

    pub(super) fn into_index(self) -> LegacyOwnerReplayIndex {
        self.index
    }
}

fn native_client_messages(handle: &Value) -> HashMap<String, Option<String>> {
    let mut clients = HashMap::new();
    for display in handle["userMessagePresentations"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if display["guidance"] == true || display["runtimeGuidance"] == true {
            continue;
        }
        let Some(turn) = string_field(display, "turnId") else {
            continue;
        };
        let Some(client) = string_field(display, "clientUserMessageId") else {
            continue;
        };
        clients
            .entry(turn)
            .and_modify(|existing| *existing = None)
            .or_insert(Some(client));
    }
    clients
}

#[derive(Clone)]
pub(super) struct SubmittedInterfaceBinding {
    metadata: SubmittedInterfaceIdentity,
    config: Value,
    registration: Arc<()>,
    pending: usize,
    retained: bool,
}

// Overlapping RPCs can use one matching registration. The journal owns
// credentials after acceptance, even if the RPC was dropped meanwhile.
pub(super) struct PendingSubmittedInterface<'a> {
    handler: &'a RuntimeWorkRpcHandler,
    binding_key: String,
    command_key: String,
    registration: Arc<()>,
}

impl PendingSubmittedInterface<'_> {
    pub(super) fn retain(&self) {
        let mut bindings = self
            .handler
            .submitted_model_bindings
            .lock()
            .expect("submitted model bindings lock");
        if let Some(binding) = bindings
            .get_mut(&self.binding_key)
            .filter(|binding| Arc::ptr_eq(&binding.registration, &self.registration))
        {
            binding.retained = true;
        }
    }
}

impl Drop for PendingSubmittedInterface<'_> {
    fn drop(&mut self) {
        let commands = self
            .handler
            .command_journal
            .lock()
            .expect("command journal poisoned");
        let mut bindings = self
            .handler
            .submitted_model_bindings
            .lock()
            .expect("submitted model bindings lock");
        let Some(binding) = bindings
            .get_mut(&self.binding_key)
            .filter(|binding| Arc::ptr_eq(&binding.registration, &self.registration))
        else {
            return;
        };
        binding.pending -= 1;
        if binding.pending == 0 && !binding.retained && !commands.contains_key(&self.command_key) {
            bindings.remove(&self.binding_key);
        }
    }
}

pub(super) fn retain_accepted_binding(
    binding: Option<PendingSubmittedInterface<'_>>,
    result: &Result<Value, AppIpcError>,
) {
    if let Some(binding) = binding {
        if result.as_ref().is_ok_and(|value| {
            value["accepted"] == true || (value["success"] == true && value["accepted"] != false)
        }) {
            binding.retain();
        }
    }
}

fn binding_error(message: &str) -> AppIpcError {
    AppIpcError::new("RUNNER_MODEL_BINDING_INVALID", message)
}

fn submitted_interface_credentials_required() -> AppIpcError {
    AppIpcError::new(
        "RUNNER_MODEL_UNAVAILABLE",
        "Reselect the task's submitted model interface to restore its credentials",
    )
}

fn binding_key(metadata: &SubmittedInterfaceIdentity) -> String {
    format!("{}\0{}", metadata.task_id, metadata.command_id)
}

impl RuntimeWorkRpcHandler {
    pub(super) fn stage_saved_submitted_followup(
        &self,
        payload: &mut Value,
        user: i64,
    ) -> Result<Option<PendingSubmittedInterface<'_>>, AppIpcError> {
        let request = &payload["executionRequest"];
        let Some(saved) = request.get(BINDING_KEY) else {
            return Ok(None);
        };
        let mut metadata = SubmittedInterfaceIdentity::deserialize(saved)
            .map_err(|_| submitted_interface_credentials_required())?;
        let task = runtime_task_id(payload).ok_or_else(submitted_interface_credentials_required)?;
        let command = payload["commandId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(submitted_interface_credentials_required)?;
        if metadata.actor_user_id != user
            || request["user_id"].as_i64() != Some(user)
            || metadata.device_id != self.device_id
            || metadata.task_id != task
            || request["runtime_command_id"] != metadata.command_id
        {
            return Err(binding_error(
                "The saved submitted interface does not belong to this continuation",
            ));
        }
        let active_backend = self.submitted_interface_backend()?;
        if metadata.backend_url.is_none() && active_backend.is_some() {
            return Err(submitted_interface_credentials_required());
        }
        if metadata.backend_url != active_backend {
            return Err(binding_error(
                "The saved submitted interface belongs to another backend",
            ));
        }
        let original = metadata.clone();
        metadata.command_id = command.to_owned();
        metadata.generated_command_id = None;
        payload["executionRequest"]["runtime_command_id"] = json!(metadata.command_id);
        payload["executionRequest"][BINDING_KEY] = json!(metadata);
        // Existing commands must reach the ordinary fingerprint check even after
        // a process restart has discarded their credentials.
        if self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .contains_key(&command_journal::key(&task, &metadata.command_id))
        {
            return Ok(None);
        }
        let config = self
            .submitted_model_bindings
            .lock()
            .expect("submitted model bindings lock")
            .get(&binding_key(&original))
            .filter(|binding| binding.metadata == original)
            .map(|binding| binding.config.clone())
            .ok_or_else(submitted_interface_credentials_required)?;
        // The original registration supplies its immutable configuration.
        // A new command receives a separate binding and no persisted secrets.
        self.register_submitted_interface(
            SubmittedInterfaceBinding {
                metadata,
                config,
                registration: Arc::new(()),
                pending: 1,
                retained: false,
            },
            &task,
        )
    }

    fn submitted_interface_backend(&self) -> Result<Option<String>, AppIpcError> {
        Ok(self
            .backend_connection_snapshot()?
            .map(|connection| connection.backend_url.trim_end_matches('/').to_owned())
            .filter(|backend| !backend.is_empty()))
    }

    pub(super) fn forget_submitted_interfaces(&self, task_id: &str) {
        self.submitted_model_bindings
            .lock()
            .expect("submitted model bindings lock")
            .retain(|_, binding| binding.metadata.task_id != task_id);
    }

    pub(super) fn bind_submitted_interface(
        &self,
        method: &str,
        payload: &mut Value,
        binding: Option<SubmittedInterfaceSource<'_>>,
    ) -> Result<Option<PendingSubmittedInterface<'_>>, AppIpcError> {
        let Some(binding) = self.prepare_submitted_interface(method, payload, binding)? else {
            return Ok(None);
        };
        let task = self.canonical_local_task_id(&binding.metadata.task_id);
        self.register_submitted_interface(binding, &task)
    }

    pub(super) async fn stage_submitted_send(
        &self,
        payload: &mut Value,
        binding: Option<SubmittedInterfaceSource<'_>>,
        task: &str,
    ) -> Result<Option<PendingSubmittedInterface<'_>>, AppIpcError> {
        let Some(envelope) = binding else {
            return Ok(None);
        };
        let Some(binding) =
            self.prepare_submitted_interface("runtime.tasks.send", payload, Some(envelope))?
        else {
            return Ok(None);
        };
        let envelope = envelope.envelope();
        if envelope["generatedCommandId"] == true
            && envelope["commandId"] != payload["commandId"]
            && request_user_input_response(payload).is_none()
        {
            match self.legacy_owner_replay_id(task, payload, &binding.metadata) {
                Ok(Some(command)) => {
                    payload["commandId"] = json!(command);
                    payload["executionRequest"][BINDING_KEY]["commandId"] = json!(command);
                    // The ordinary receipt path verifies the account and checks
                    // the original fingerprint without staging credentials.
                    return Ok(None);
                }
                Ok(None) => {}
                Err(error) => {
                    if self.backend_connection_snapshot()?.is_some() {
                        self.verify_runtime_user(&json!({"userId":binding.metadata.actor_user_id}))
                            .await?;
                    }
                    return Err(error);
                }
            }
        }
        self.register_submitted_interface(binding, task)
    }

    fn legacy_owner_replay_id(
        &self,
        task: &str,
        payload: &Value,
        metadata: &SubmittedInterfaceIdentity,
    ) -> Result<Option<String>, AppIpcError> {
        let fields = ["clientUserMessageId", "client_user_message_id"];
        let client = if payload.get("userMessagePresentation").is_some() {
            fields
                .iter()
                .filter_map(|field| payload.get(*field)?.as_str())
                .map(str::trim)
                .find(|client| !client.is_empty())
        } else {
            payload
                .get(fields[0])
                .or_else(|| payload.get(fields[1]))
                .and_then(Value::as_str)
        };
        let Some(client) = client.filter(|client| !client.is_empty()) else {
            return Ok(None);
        };
        let identity = (task.to_owned(), metadata.actor_user_id, client.to_owned());
        let command_key = command_journal::key(task, &metadata.command_id);
        let lock_index = || {
            self.legacy_owner_replays
                .lock()
                .expect("legacy owner replay index poisoned")
        };
        let lock_journal = || {
            self.command_journal
                .lock()
                .expect("command journal poisoned")
        };
        {
            let index = lock_index();
            let Some(candidates) = index.get(&identity) else {
                return Ok(None);
            };
            let journal = lock_journal();
            if journal.contains_key(&command_key) {
                return Ok(None);
            }
            if candidates.len() == 1 {
                let (_, id) = candidates.first().expect("single indexed legacy receipt");
                return Ok(journal
                    .contains_key(&command_journal::key(task, id))
                    .then(|| id.clone()));
            }
        }

        let mut normalized;
        let payload = if payload.get("userMessagePresentation").is_some() {
            normalized = payload.clone();
            normalize_user_message_presentation(&mut normalized)?;
            &normalized
        } else {
            payload
        };
        let mut request = execution_request(payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
        apply_runtime_payload_metadata(&mut request, payload);
        let runtime = string_field(payload, "runtime").unwrap_or_else(|| "codex".into());
        let fingerprint = command_journal::command_fingerprint(
            task,
            &runtime,
            &request.extra["runtime_command_input"],
        );
        let index = lock_index();
        let Some(candidates) = index.get(&identity) else {
            return Ok(None);
        };
        let journal = lock_journal();
        if journal.contains_key(&command_key) {
            return Ok(None);
        }
        let mut matching = candidates.range((fingerprint.clone(), String::new())..);
        if let Some((_, id)) = matching.next().filter(|entry| entry.0 == fingerprint) {
            if !matching.next().is_some_and(|entry| entry.0 == fingerprint)
                && journal.contains_key(&command_journal::key(task, id))
            {
                return Ok(Some(id.clone()));
            }
        }
        Err(AppIpcError::new(
            "command_conflict",
            "No unique accepted legacy command matches this message identity and input",
        ))
    }

    fn prepare_submitted_interface(
        &self,
        method: &str,
        payload: &mut Value,
        binding: Option<SubmittedInterfaceSource<'_>>,
    ) -> Result<Option<SubmittedInterfaceBinding>, AppIpcError> {
        let Some(source) = binding else {
            return Ok(None);
        };
        let backend = source.backend(self)?;
        let binding = source.envelope();
        if !matches!(
            method,
            "runtime.tasks.create"
                | "runtime.tasks.send"
                | "runtime.tasks.rollback"
                | "runtime.tasks.interrupt_and_send"
        ) {
            return Err(binding_error("Submitted interfaces require a task command"));
        }
        let mut metadata = binding.clone();
        self.validate_submitted_interface(payload, binding)?;
        let fields = metadata
            .as_object_mut()
            .ok_or_else(|| binding_error("Invalid submitted interface binding"))?;
        fields.remove("modelConfig");
        fields.remove("backendUrl");
        if method == "runtime.tasks.create" {
            if let Some(sequence_id) = payload["initialMessageSequence"]["id"].as_str() {
                let command = json!(sequence_id);
                payload["commandId"] = command.clone();
                metadata["commandId"] = command;
            }
        }
        if metadata.get("generatedCommandId") == Some(&Value::Bool(true))
            && method == "runtime.tasks.send"
        {
            // Older executors use the gateway UUID. Owner input on this
            // executor uses the same command identity as a local send.
            let fallback = binding["commandId"].clone();
            payload
                .as_object_mut()
                .expect("validated payload")
                .remove("commandId");
            self.bind_stand_in_owner_command(payload, false);
            if payload.get("commandId").is_none() {
                payload["commandId"] = fallback;
            }
            metadata["commandId"] = payload["commandId"].clone();
        }
        let config = binding["modelConfig"].clone();
        let mut metadata: SubmittedInterfaceIdentity = serde_json::from_value(metadata)
            .map_err(|_| binding_error("Invalid submitted interface identity"))?;
        metadata.backend_url = backend;
        payload["executionRequest"][BINDING_KEY] = json!(metadata);
        Ok(Some(SubmittedInterfaceBinding {
            metadata,
            config,
            registration: Arc::new(()),
            pending: 1,
            retained: false,
        }))
    }

    fn register_submitted_interface(
        &self,
        binding: SubmittedInterfaceBinding,
        task: &str,
    ) -> Result<Option<PendingSubmittedInterface<'_>>, AppIpcError> {
        let commands = self
            .command_journal
            .lock()
            .expect("command journal poisoned");
        let command_key = command_journal::key(task, &binding.metadata.command_id);
        // Receipt replay checks the saved command's immutable identity and
        // never supplies credentials, including while its old binding is live.
        if commands.contains_key(&command_key) {
            return Ok(None);
        }
        let mut bindings = self
            .submitted_model_bindings
            .lock()
            .expect("submitted model bindings lock");
        let binding_key = binding_key(&binding.metadata);
        let registration = if let Some(existing) = bindings.get_mut(&binding_key) {
            if existing.metadata != binding.metadata || existing.config != binding.config {
                return Err(binding_error(
                    "An accepted command cannot change its model binding",
                ));
            }
            existing.pending += 1;
            existing.registration.clone()
        } else {
            let registration = binding.registration.clone();
            bindings.insert(binding_key.clone(), binding);
            registration
        };
        Ok(Some(PendingSubmittedInterface {
            handler: self,
            binding_key,
            command_key,
            registration,
        }))
    }

    pub(super) fn validate_submitted_interface(
        &self,
        payload: &Value,
        binding: &Value,
    ) -> Result<(), AppIpcError> {
        let request = &payload["executionRequest"];
        let config = &request["model_config"];
        let task_id = runtime_task_id(payload).unwrap_or_default();
        let command_id = payload["commandId"].as_str().unwrap_or_default();
        if binding["kind"] != "submitted_interface"
            || binding["deviceId"] != self.device_id
            || binding["actorUserId"] != request["user_id"]
            || binding["actorUserId"].as_i64().is_none()
            || task_id.is_empty()
            || binding["taskId"] != task_id
            || command_id.is_empty()
            || binding["commandId"] != command_id
            || config["wework_model_kind"] != "model-interface"
            || binding["modelConfig"] != *config
            || config["model_id"].as_str().is_none_or(str::is_empty)
            || config["model_provider"].as_str().is_none_or(str::is_empty)
        {
            return Err(binding_error(
                "Submitted interface actor, device, task, command or configuration does not match",
            ));
        }
        Ok(())
    }

    pub(super) fn resolve_submitted_interface(
        &self,
        request: &mut ExecutionRequest,
        task_id: &str,
    ) -> Result<bool, AppIpcError> {
        let Some(config) = self.with_resolved_submitted_interface(request, task_id, |binding| {
            binding.config.clone()
        })?
        else {
            return Ok(false);
        };
        // The binding supplies this command's exact interface; target registry entries
        // with the same display identity must neither replace nor authorize it.
        request.model_config = config;
        Ok(true)
    }

    fn with_resolved_submitted_interface<T>(
        &self,
        request: &ExecutionRequest,
        task_id: &str,
        read: impl FnOnce(&SubmittedInterfaceBinding) -> T,
    ) -> Result<Option<T>, AppIpcError> {
        let Some(metadata) = request.extra.get(BINDING_KEY) else {
            return Ok(None);
        };
        let metadata = SubmittedInterfaceIdentity::deserialize(metadata)
            .map_err(|_| binding_error("Invalid submitted interface identity"))?;
        if metadata.task_id != task_id
            || metadata.device_id != self.device_id
            || request.extra.get("user_id").and_then(Value::as_i64) != Some(metadata.actor_user_id)
            || request
                .extra
                .get("runtime_command_id")
                .is_some_and(|command| command.as_str() != Some(metadata.command_id.as_str()))
        {
            return Err(binding_error(
                "The submitted interface does not belong to this execution",
            ));
        }
        let active_backend = self.submitted_interface_backend()?;
        if metadata.backend_url.is_none() && active_backend.is_some() {
            return Err(submitted_interface_credentials_required());
        }
        if metadata.backend_url != active_backend {
            return Err(binding_error(
                "The submitted interface belongs to another backend",
            ));
        }
        let bindings = self
            .submitted_model_bindings
            .lock()
            .expect("submitted model bindings lock");
        let binding = bindings
            .get(&binding_key(&metadata))
            .filter(|binding| binding.metadata == metadata)
            .ok_or_else(submitted_interface_credentials_required)?;
        Ok(Some(read(binding)))
    }

    pub(super) fn fork_submitted_interface_identity(
        &self,
        request: &ExecutionRequest,
        source_task_id: &str,
    ) -> Result<Option<SubmittedInterfaceIdentity>, AppIpcError> {
        self.with_resolved_submitted_interface(request, source_task_id, |binding| {
            binding.metadata.clone()
        })
    }

    pub(super) fn bind_forked_submitted_interface(
        &self,
        request: &mut ExecutionRequest,
        mut metadata: SubmittedInterfaceIdentity,
        fork_task_id: &str,
    ) -> Result<(), AppIpcError> {
        metadata.task_id = fork_task_id.to_owned();
        metadata.command_id = uuid::Uuid::new_v4().to_string();
        metadata.generated_command_id = None;
        let registration = self
            .register_submitted_interface(
                SubmittedInterfaceBinding {
                    metadata: metadata.clone(),
                    config: request.model_config.clone(),
                    registration: Arc::new(()),
                    pending: 1,
                    retained: false,
                },
                fork_task_id,
            )?
            .ok_or_else(|| binding_error("The fork command already has an accepted receipt"))?;
        request
            .extra
            .insert("runtime_command_id".into(), json!(metadata.command_id));
        request.extra.insert(BINDING_KEY.into(), json!(metadata));
        registration.retain();
        Ok(())
    }
}

#[cfg(test)]
#[path = "submitted_model_tests.rs"]
mod tests;
