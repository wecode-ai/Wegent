//! Conversation-generated settings remain drafts until an explicit host confirmation.
use super::personal_stand_in::read_personal;
use super::*;
use std::collections::HashMap;

fn proposal_key(user: i64, role: Option<&str>) -> String {
    format!(
        "stand-in-proposal:{user}:{}",
        role.map(|id| format!("role:{id}"))
            .unwrap_or_else(|| "primary".into())
    )
}

pub(super) fn manual_proposal_on(
    connection: &Connection,
    user: i64,
    role: Option<&str>,
) -> Result<Value, TaskRuntimeError> {
    let mut proposal = get_item_from(connection, &proposal_key(user, role), "stand_in_proposal")?
        .filter(|row| row.metadata["status"] == "pending")
        .map(|row| {
            let mut proposal = row.metadata;
            // The same slot is overwritten for each new proposal.
            proposal["createdAt"] = json!(row.updated_at);
            proposal
        })
        .unwrap_or(Value::Null);
    if proposal.is_object() {
        super::personal_stand_in::migrate_personal_settings(&mut proposal["settings"])?;
        if proposal["baseSettings"].is_object() {
            super::personal_stand_in::migrate_personal_settings(&mut proposal["baseSettings"])?;
        }
    }
    Ok(proposal)
}

#[derive(Debug, Default, Clone)]
pub struct ProposalResolveOptions {
    pub skip_settings_save: bool,
    pub lease_id: Option<String>,
    pub discard_partial_transfer: bool,
}

const PROPOSAL_TRANSFER_LEASE_MS: i64 = 120_000;

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn active_transfer_lease(proposal: &Value, current_ms: i64) -> Option<&str> {
    let lease = proposal.get("transferLease")?.as_object()?;
    let expires_at = lease.get("expiresAt")?.as_i64()?;
    if expires_at <= current_ms {
        return None;
    }
    lease
        .get("leaseId")?
        .as_str()
        .filter(|id| !id.trim().is_empty())
}

fn has_transfer_recovery(proposal: &Value) -> bool {
    proposal
        .get("transferRecovery")
        .is_some_and(Value::is_object)
}

fn has_unreverted_transfer_work(proposal: &Value) -> bool {
    let Some(recovery) = proposal.get("transferRecovery").and_then(Value::as_object) else {
        return false;
    };
    if !recovery.contains_key("expectedDeviceVersions") {
        return true;
    }
    let non_empty_object = |key: &str| {
        recovery
            .get(key)
            .and_then(Value::as_object)
            .is_some_and(|map| !map.is_empty())
    };
    let non_empty_array = |key: &str| {
        recovery
            .get(key)
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty())
    };
    let is_true = |key: &str| recovery.get(key).and_then(Value::as_bool) == Some(true);
    non_empty_object("movedRoles")
        || is_true("appliedPrimary")
        || non_empty_array("appliedLocalRoleIds")
        || non_empty_array("removedLocalRoleIds")
        || is_true("primaryBound")
        || recovery.get("inFlight").is_some_and(Value::is_object)
}

fn clear_transfer_state(proposal: &mut Value) {
    if let Some(fields) = proposal.as_object_mut() {
        fields.remove("transferLease");
        fields.remove("transferRecovery");
    }
}

fn load_stand_in_proposal_on(
    connection: &Connection,
    user: i64,
    id: &str,
) -> Result<(String, Value), TaskRuntimeError> {
    let mut statement = connection.prepare(
        "SELECT id,metadata FROM loop_items WHERE resource_type='stand_in_proposal' AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.id')=?2",
    )?;
    let (key, raw): (String, String) =
        statement.query_row(params![user, id], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let proposal: Value =
        serde_json::from_str(&raw).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
    Ok((key, proposal))
}

fn is_cross_device_role_change(previous: &Value, role: &Value, device: &str) -> bool {
    let Some(target) = role["executionDeviceId"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return false;
    };
    let old = previous["roles"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"] == role["id"]));
    match old {
        Some(prev) => {
            let current = prev["executionDeviceId"]
                .as_str()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or(device);
            current != target
        }
        None => target != device,
    }
}

fn proposal_moves_current_identity(
    previous: &Value,
    next: &Value,
    role: Option<&str>,
    target_primary_device_id: Option<&str>,
    device: &str,
) -> bool {
    match role {
        None => target_primary_device_id.is_some(),
        Some(role_id) => next["roles"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row["id"].as_str() == Some(role_id))
            .is_some_and(|row| is_cross_device_role_change(previous, row, device)),
    }
}

fn strip_moved_role_device_settings(previous: &Value, settings: &mut Value, device: &str) {
    const DEVICE_BOUND_FIELDS: &[&str] = &["model", "modelOptions", "workspace", "taskPermissions"];
    for role in settings["roles"].as_array_mut().into_iter().flatten() {
        if !is_cross_device_role_change(previous, role, device) {
            continue;
        }
        if let Some(fields) = role.as_object_mut() {
            for key in DEVICE_BOUND_FIELDS {
                fields.remove(*key);
            }
        }
    }
}

fn proposal_requires_device_transfer(
    previous: &Value,
    next: &Value,
    proposal: &Value,
    device: &str,
) -> bool {
    proposal["targetPrimaryDeviceId"]
        .as_str()
        .is_some_and(|target| !target.trim().is_empty() && target != device)
        || next["roles"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|role| is_cross_device_role_change(previous, role, device))
}

const OWNER_CHOICES: &[&str] = &[
    "selfLearningEnabled",
    "taskPermissions",
    "reviewModel",
    "selfLearningModel",
    "protectedOpenCodeModel",
];

fn preserve_identity_owner_choices(before: &Value, draft: &mut Value) {
    if let Some(fields) = draft.as_object_mut() {
        for key in OWNER_CHOICES {
            if let Some(value) = before.get(key) {
                fields.insert((*key).into(), value.clone());
            } else {
                fields.remove(*key);
            }
        }
    }
}

fn preserve_owner_choices(before: &Value, draft: &mut Value, accepted: bool) {
    if OWNER_CHOICES
        .iter()
        .any(|key| before["primary"].get(key).is_some())
        && !draft["primary"].is_object()
    {
        draft["primary"] = before["primary"].clone();
    } else if let Some(primary) = draft.get_mut("primary") {
        preserve_identity_owner_choices(&before["primary"], primary);
    }
    let prior_roles: HashMap<_, _> = before["roles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|role| role["id"].as_str().map(|id| (id, role)))
        .collect();
    for role in draft["roles"].as_array_mut().into_iter().flatten() {
        let id = role["id"].as_str();
        let previous = id.and_then(|id| prior_roles.get(id).copied());
        let create = accepted && id.is_some() && previous.is_none();
        preserve_identity_owner_choices(previous.unwrap_or(&Value::Null), role);
        if create && role.get("migrationSource").is_none() {
            role["taskPermissions"] = json!({"permissionMode":"full-access"});
        }
    }
}

pub enum StandInProfileDraft {
    Edit(Value),
    EditAndCreate(Value),
    CreateRole { version: i64, role: Value },
}

impl StandInProfileDraft {
    fn settings(self, before: &Value, device: &str) -> Result<Value, TaskRuntimeError> {
        match self {
            Self::Edit(mut settings) => {
                normalize_edit(before, &mut settings)?;
                if settings["version"] == before["version"]
                    && settings["executionDeviceId"] == device
                {
                    validate_role_additions(before, &settings)?;
                }
                Ok(settings)
            }
            Self::EditAndCreate(mut settings) => {
                normalize_edit(before, &mut settings)?;
                Ok(settings)
            }
            Self::CreateRole { version, mut role } => {
                if before["version"] != version {
                    return Err(TaskRuntimeError::VersionConflict);
                }
                let mut settings = before.clone();
                let roles = settings["roles"].as_array_mut().ok_or_else(|| {
                    TaskRuntimeError::Invalid(
                        "Stored assistant settings require a roles array".into(),
                    )
                })?;
                if roles.iter().any(|existing| existing["id"] == role["id"]) {
                    return Err(TaskRuntimeError::Invalid(
                        "The new assistant ID already exists".into(),
                    ));
                }
                super::personal_stand_in::normalize_stand_in_identity(&mut role, true, false)?;
                preserve_identity_owner_choices(&Value::Null, &mut role);
                roles.push(role);
                Ok(settings)
            }
        }
    }
}

fn normalize_edit(before: &Value, settings: &mut Value) -> Result<(), TaskRuntimeError> {
    super::personal_stand_in::migrate_personal_settings(settings)?;
    preserve_owner_choices(before, settings, false);
    Ok(())
}

fn validate_role_additions(before: &Value, after: &Value) -> Result<(), TaskRuntimeError> {
    let (Some(previous), Some(proposed)) = (before["roles"].as_array(), after["roles"].as_array())
    else {
        return Ok(()); // The settings writer validates the required array.
    };
    let existing: HashMap<_, _> = previous
        .iter()
        .filter_map(|role| Some((role["id"].as_str()?, role)))
        .collect();
    let mut retained = proposed
        .iter()
        .filter_map(|role| Some((role, *existing.get(role["id"].as_str()?)?)));
    let retained_count = retained.clone().count();
    let same_account_fields = |before: &Value, after: &Value| {
        before.as_object().is_some_and(|fields| {
            fields
                .iter()
                .all(|(key, value)| key == "roles" || after.get(key) == Some(value))
        })
    };
    if retained_count < proposed.len()
        && (retained_count != previous.len()
            || !retained.all(|(role, previous)| role == previous)
            || !same_account_fields(before, after)
            || !same_account_fields(after, before))
    {
        return Err(TaskRuntimeError::Invalid(
            "A new assistant draft must preserve existing settings. Use newRole and version for creation, or editAndCreate only if the owner requested both changes.".into(),
        ));
    }
    Ok(())
}

impl LocalTaskStore {
    /// Read a pending proposal with legacy settings normalized for owner review.
    pub fn stand_in_proposal(
        &self,
        user: i64,
        role: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        manual_proposal_on(&connection, user, role)
    }

    pub fn propose_stand_in_settings(
        &self,
        user: i64,
        device: &str,
        role: Option<&str>,
        summary: &str,
        settings: Value,
    ) -> Result<Value, TaskRuntimeError> {
        self.propose_stand_in_profile(
            user,
            device,
            role,
            summary,
            StandInProfileDraft::Edit(settings),
            None,
        )
    }

    /// Validate a scoped proposal and optional owner continuation without enabling its settings.
    pub fn propose_stand_in_profile(
        &self,
        user: i64,
        device: &str,
        role: Option<&str>,
        summary: &str,
        draft: StandInProfileDraft,
        continuation: Option<Value>,
    ) -> Result<Value, TaskRuntimeError> {
        self.propose_stand_in_profile_with_target_device(
            user,
            device,
            role,
            summary,
            draft,
            continuation,
            None,
        )
    }

    /// Validate a scoped proposal with an optional primary device switch target.
    #[allow(clippy::too_many_arguments)]
    pub fn propose_stand_in_profile_with_target_device(
        &self,
        user: i64,
        device: &str,
        role: Option<&str>,
        summary: &str,
        draft: StandInProfileDraft,
        continuation: Option<Value>,
        target_primary_device_id: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        if role.is_some()
            && matches!(
                &draft,
                StandInProfileDraft::CreateRole { .. } | StandInProfileDraft::EditAndCreate(_)
            )
        {
            return Err(TaskRuntimeError::Invalid(
                "Only the default assistant can propose a new assistant".into(),
            ));
        }
        let target_primary_device_id = match target_primary_device_id {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(TaskRuntimeError::Invalid(
                        "primaryExecutionDeviceId must be a non-empty device ID".into(),
                    ));
                }
                if role.is_some() {
                    return Err(TaskRuntimeError::Invalid(
                        "A role cannot change the primary assistant's execution device".into(),
                    ));
                }
                (trimmed != device).then_some(trimmed.to_owned())
            }
            None => None,
        };
        if continuation.as_ref().is_some_and(|owner| {
            owner["userId"] != user
                || owner["deviceId"] != device
                || owner["roleId"].as_str() != role
                || owner["cancelled"] == true
                || !owner["id"].is_string()
                || !owner["revision"].is_u64()
                || !owner["taskId"].is_string()
        }) {
            return Err(TaskRuntimeError::Invalid(
                "Invalid proposal owner request".into(),
            ));
        }
        if summary.trim().is_empty() || summary.len() > 4000 {
            return Err(TaskRuntimeError::Invalid(
                "proposal summary is required".into(),
            ));
        }
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let key = proposal_key(user, role);
        let current_ms = now_millis();
        if let Some(existing) = get_item_from(&connection, &key, "stand_in_proposal")?
            .filter(|row| row.metadata["status"] == "pending")
        {
            if active_transfer_lease(&existing.metadata, current_ms).is_some()
                || has_transfer_recovery(&existing.metadata)
            {
                return Err(TaskRuntimeError::Invalid(
                    "An in-progress proposal cannot be replaced until it finishes or is rejected"
                        .into(),
                ));
            }
        }
        let previous = read_personal(&connection, user, device)?;
        let mut settings = draft.settings(&previous, device)?;
        strip_moved_role_device_settings(&previous, &mut settings, device);
        if let Some(role) = role {
            let other_roles = |settings: &Value| {
                settings["roles"].as_array().map(|rows| {
                    rows.iter()
                        .filter(|row| row["id"] != role)
                        .cloned()
                        .collect::<Vec<_>>()
                })
            };
            if previous["primary"] != settings["primary"]
                || previous["processing"] != settings["processing"]
                || other_roles(&previous) != other_roles(&settings)
            {
                return Err(TaskRuntimeError::Invalid(
                    "A role can only propose changes to itself".into(),
                ));
            }
        }
        // Validate with the same writer, then roll back its savepoint. Nothing is enabled.
        connection.execute_batch("SAVEPOINT validate_stand_in_proposal")?;
        self.save_personal_stand_in_on(
            &connection,
            user,
            device,
            settings.clone(),
            super::personal_stand_in::StandInSaveOptions {
                workspace_owner: false,
                backend: None,
            },
        )?;
        connection.execute_batch(
            "ROLLBACK TO validate_stand_in_proposal; RELEASE validate_stand_in_proposal",
        )?;
        let effective_continuation = if proposal_moves_current_identity(
            &previous,
            &settings,
            role,
            target_primary_device_id.as_deref(),
            device,
        ) {
            None
        } else {
            continuation
        };
        let created_at = now();
        let mut proposal = json!({"createdAt":created_at,"id":Uuid::new_v4().to_string(),"userId":user,"roleId":role,"summary":summary,"baseSettings":previous,"settings":settings,"status":"pending","continuation":effective_continuation});
        if let Some(target_device) = target_primary_device_id {
            proposal["targetPrimaryDeviceId"] = json!(target_device);
        }
        connection.execute("INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?1,'stand_in_proposal',?2,?3,?3) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at", params![proposal_key(user,role),proposal.to_string(),created_at])?;
        connection.commit()?;
        Ok(proposal)
    }

    pub fn resolve_stand_in_proposal(
        &self,
        user: i64,
        device: &str,
        id: &str,
        accept: bool,
        prepared: Option<Value>,
    ) -> Result<Value, TaskRuntimeError> {
        self.resolve_stand_in_proposal_for_backend(user, device, id, accept, prepared, None)
    }

    pub fn resolve_stand_in_proposal_for_backend(
        &self,
        user: i64,
        device: &str,
        id: &str,
        accept: bool,
        prepared: Option<Value>,
        backend: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        self.resolve_stand_in_proposal_with_options(
            user,
            device,
            id,
            accept,
            prepared,
            backend,
            ProposalResolveOptions::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn resolve_stand_in_proposal_with_options(
        &self,
        user: i64,
        device: &str,
        id: &str,
        accept: bool,
        prepared: Option<Value>,
        backend: Option<&str>,
        options: ProposalResolveOptions,
    ) -> Result<Value, TaskRuntimeError> {
        if id.starts_with("ghost:") {
            return self.apply_ghost_decision(user, device, id, accept, None, backend);
        }
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (key, mut proposal) = load_stand_in_proposal_on(&connection, user, id)?;
        if proposal["status"] != "pending" {
            return Err(TaskRuntimeError::Invalid(
                "Proposal is no longer pending".into(),
            ));
        }
        if proposal["continuation"].is_object() && proposal["continuation"]["deviceId"] != device {
            return Err(TaskRuntimeError::Invalid(
                "Proposal belongs to another device".into(),
            ));
        }
        let current_ms = now_millis();
        let active_lease = active_transfer_lease(&proposal, current_ms);
        if !accept {
            if let Some(holder) = active_lease {
                if options.lease_id.as_deref() != Some(holder) {
                    return Err(TaskRuntimeError::Invalid(
                        "Proposal is currently being applied".into(),
                    ));
                }
            }
            if has_unreverted_transfer_work(&proposal) && !options.discard_partial_transfer {
                return Err(TaskRuntimeError::Invalid(
                    "Proposal has partially applied cross-device changes; resume it or explicitly dismiss while keeping applied changes".into(),
                ));
            }
        } else if options.skip_settings_save {
            if let Some(holder) = active_lease {
                if options.lease_id.as_deref() != Some(holder) {
                    return Err(TaskRuntimeError::Invalid(
                        "Proposal is currently being applied by another request".into(),
                    ));
                }
            }
        } else if active_lease.is_some() || has_transfer_recovery(&proposal) {
            return Err(TaskRuntimeError::Invalid(
                "Cross-device proposal changes must be applied through Wework device transfer"
                    .into(),
            ));
        }
        let previous = read_personal(&connection, user, device)?;
        let saved = if accept && !options.skip_settings_save {
            let mut next = prepared.unwrap_or_else(|| proposal["settings"].clone());
            preserve_owner_choices(&previous, &mut next, true);
            if proposal_requires_device_transfer(&previous, &next, &proposal, device) {
                return Err(TaskRuntimeError::Invalid(
                    "Cross-device proposal changes must be applied through Wework device transfer"
                        .into(),
                ));
            }
            self.save_personal_stand_in_on(
                &connection,
                user,
                device,
                next,
                super::personal_stand_in::StandInSaveOptions {
                    workspace_owner: false,
                    backend,
                },
            )?
        } else {
            previous
        };
        proposal["status"] = json!(if accept { "accepted" } else { "rejected" });
        clear_transfer_state(&mut proposal);
        if accept && proposal["continuation"].is_object() {
            let outbox = json!({"proposalId":id,"deviceId":device,"ownerRequest":proposal["continuation"],"status":"pending"});
            connection.execute("INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at) VALUES (?1,'stand_in_proposal_continuation',?2,?3,?3)",params![format!("stand-in-proposal-continuation:{id}"),outbox.to_string(),now()])?;
        }
        connection.execute(
            "UPDATE loop_items SET metadata=?1,updated_at=?2 WHERE id=?3",
            params![proposal.to_string(), now(), key],
        )?;
        connection.commit()?;
        Ok(saved)
    }

    pub fn claim_stand_in_proposal_transfer(
        &self,
        user: i64,
        device: &str,
        id: &str,
        lease_id: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let lease_id = lease_id.trim();
        if lease_id.is_empty() {
            return Err(TaskRuntimeError::Invalid("leaseId is required".into()));
        }
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (key, mut proposal) = load_stand_in_proposal_on(&connection, user, id)?;
        if proposal["status"] != "pending" {
            return Err(TaskRuntimeError::Invalid(
                "Proposal is no longer pending".into(),
            ));
        }
        if proposal["continuation"].is_object() && proposal["continuation"]["deviceId"] != device {
            return Err(TaskRuntimeError::Invalid(
                "Proposal belongs to another device".into(),
            ));
        }
        let current_ms = now_millis();
        if let Some(holder) = active_transfer_lease(&proposal, current_ms) {
            if holder != lease_id {
                return Err(TaskRuntimeError::Invalid(
                    "Proposal is currently being applied".into(),
                ));
            }
        }
        proposal["transferLease"] = json!({
            "leaseId": lease_id,
            "claimedAt": current_ms,
            "expiresAt": current_ms + PROPOSAL_TRANSFER_LEASE_MS,
        });
        connection.execute(
            "UPDATE loop_items SET metadata=?1,updated_at=?2 WHERE id=?3",
            params![proposal.to_string(), now(), key],
        )?;
        connection.commit()?;
        Ok(proposal)
    }

    pub fn checkpoint_stand_in_proposal_transfer(
        &self,
        user: i64,
        id: &str,
        lease_id: &str,
        recovery: Value,
    ) -> Result<Value, TaskRuntimeError> {
        if !recovery.is_object() {
            return Err(TaskRuntimeError::Invalid(
                "recovery must be a JSON object".into(),
            ));
        }
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (key, mut proposal) = load_stand_in_proposal_on(&connection, user, id)?;
        if proposal["status"] != "pending" {
            return Err(TaskRuntimeError::Invalid(
                "Proposal is no longer pending".into(),
            ));
        }
        let current_ms = now_millis();
        let holder = proposal["transferLease"]["leaseId"].as_str();
        if holder != Some(lease_id) {
            return Err(TaskRuntimeError::Invalid(
                "Proposal transfer lease is no longer held by this request".into(),
            ));
        }
        proposal["transferRecovery"] = recovery;
        proposal["transferLease"] = json!({
            "leaseId": lease_id,
            "claimedAt": proposal["transferLease"]["claimedAt"].as_i64().unwrap_or(current_ms),
            "expiresAt": current_ms + PROPOSAL_TRANSFER_LEASE_MS,
        });
        connection.execute(
            "UPDATE loop_items SET metadata=?1,updated_at=?2 WHERE id=?3",
            params![proposal.to_string(), now(), key],
        )?;
        connection.commit()?;
        Ok(proposal)
    }

    pub fn release_stand_in_proposal_transfer(
        &self,
        user: i64,
        id: &str,
        lease_id: &str,
        recovery: Option<Value>,
        clear_recovery: bool,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (key, mut proposal) = load_stand_in_proposal_on(&connection, user, id)?;
        if proposal["status"] == "pending"
            && proposal["transferLease"]["leaseId"].as_str() == Some(lease_id)
        {
            if let Some(fields) = proposal.as_object_mut() {
                fields.remove("transferLease");
                if clear_recovery {
                    fields.remove("transferRecovery");
                } else if let Some(recovery) = recovery.filter(Value::is_object) {
                    fields.insert("transferRecovery".into(), recovery);
                }
            }
            connection.execute(
                "UPDATE loop_items SET metadata=?1,updated_at=?2 WHERE id=?3",
                params![proposal.to_string(), now(), key],
            )?;
        }
        connection.commit()?;
        Ok(proposal)
    }

    pub fn pending_stand_in_proposal_continuations(
        &self,
        device: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement=connection.prepare("SELECT metadata FROM loop_items WHERE resource_type='stand_in_proposal_continuation' AND json_extract(metadata,'$.deviceId')=?1 AND json_extract(metadata,'$.status')='pending' ORDER BY created_at,id")?;
        let rows = statement
            .query_map([device], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(|raw| {
                serde_json::from_str(&raw)
                    .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
            })
            .collect()
    }

    pub fn settle_stand_in_proposal_continuation(
        &self,
        id: &str,
        status: &str,
    ) -> Result<(), TaskRuntimeError> {
        if !matches!(status, "delivered" | "cancelled") {
            return Err(TaskRuntimeError::Invalid(
                "Invalid continuation status".into(),
            ));
        }
        self.connection()?.execute("UPDATE loop_items SET metadata=json_set(metadata,'$.status',?1),updated_at=?2 WHERE resource_type='stand_in_proposal_continuation' AND id=?3 AND json_extract(metadata,'$.status')='pending'",params![status,now(),format!("stand-in-proposal-continuation:{id}")])?;
        Ok(())
    }

    pub fn stand_in_proposal_settings(
        &self,
        user: i64,
        id: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        let raw: String = connection.query_row(
            "SELECT metadata FROM loop_items WHERE resource_type='stand_in_proposal' AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.id')=?2",
            params![user, id], |row| row.get(0),
        )?;
        let proposal: Value = serde_json::from_str(&raw)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
        Ok(proposal["settings"].clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuation_and_configuration_commit_atomically_and_survive_replacement_and_restart() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let previous = store.personal_stand_in(7, "mac").unwrap();
        let owner = json!({"id":"owner-native","revision":1,"taskId":"stand-in-chat-7-primary","userId":7,"deviceId":"mac","roleId":null,"cancelled":false});
        let proposal = store
            .propose_stand_in_profile(
                7,
                "mac",
                None,
                "Resume current work",
                StandInProfileDraft::Edit(previous.clone()),
                Some(owner.clone()),
            )
            .unwrap();
        let id = proposal["id"].as_str().unwrap();
        rusqlite::Connection::open(&path).unwrap().execute_batch("CREATE TRIGGER reject_continuation BEFORE INSERT ON loop_items WHEN NEW.resource_type='stand_in_proposal_continuation' BEGIN SELECT RAISE(ABORT,'injected outbox failure'); END;").unwrap();
        assert!(store
            .resolve_stand_in_proposal(7, "mac", id, true, None)
            .is_err());
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
        assert_eq!(
            store.stand_in_proposal(7, None).unwrap()["status"],
            "pending"
        );
        assert!(store
            .pending_stand_in_proposal_continuations("mac")
            .unwrap()
            .is_empty());
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch("DROP TRIGGER reject_continuation")
            .unwrap();
        assert!(store
            .resolve_stand_in_proposal(7, "foreign-device", id, true, None)
            .is_err());
        let saved = store
            .resolve_stand_in_proposal(7, "mac", id, true, None)
            .unwrap();
        assert_eq!(
            store
                .pending_stand_in_proposal_continuations("mac")
                .unwrap()
                .len(),
            1
        );
        assert!(store
            .pending_stand_in_proposal_continuations("foreign-device")
            .unwrap()
            .is_empty());
        assert!(store
            .resolve_stand_in_proposal(7, "mac", id, true, None)
            .is_err());
        store
            .propose_stand_in_settings(7, "mac", None, "Unrelated configuration edit", saved)
            .unwrap();
        drop(store);
        let restored = LocalTaskStore::open(&path).unwrap();
        let pending = restored
            .pending_stand_in_proposal_continuations("mac")
            .unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["ownerRequest"], owner);
        assert_eq!(pending[0]["proposalId"], id);
    }

    #[test]
    fn new_role_proposal_preserves_existing_settings_until_explicit_confirmation() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut previous = store.personal_stand_in(7, "mac").unwrap();
        previous["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        previous["primary"] = json!({
            "enabled": true, "prompt": "Investigate engineering requests", "preferences": ""
        });
        previous["roles"][0]["name"] = json!("Cloud assistant");
        let previous = store.save_personal_stand_in(7, "mac", previous).unwrap();
        let mut settings = previous.clone();
        let mut role = settings["roles"][0].clone();
        role["id"] = json!("atlas-followup");
        role["name"] = json!("Atlas follow-up");
        role["enabled"] = json!(true);
        role["collaboration"] = json!({"enabled":true,"allProjects":false,
            "projects":[{"id":"atlas","store":"local"}],"excludedProjects":[],"tags":[],
            "policy":{"automatic":true,"askBeforeAct":true,"immediate":true}});
        settings["roles"].as_array_mut().unwrap().push(role.clone());
        let mut missing_device = settings.clone();
        missing_device
            .as_object_mut()
            .unwrap()
            .remove("executionDeviceId");
        let error = store
            .propose_stand_in_settings(7, "mac", None, "Add Atlas role", missing_device)
            .unwrap_err();
        assert!(error.to_string().contains("settings.executionDeviceId"));
        let mut mixed = settings.clone();
        mixed["primary"]["prompt"] = json!("Reply to DingTalk mentions");
        mixed["roles"] = json!([role.clone()]);
        let error = store
            .propose_stand_in_settings(7, "mac", None, "Add Atlas role", mixed.clone())
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("must preserve existing settings"));
        assert!(store.stand_in_proposal(7, None).unwrap().is_null());

        let combined = store
            .propose_stand_in_profile(
                7,
                "mac",
                None,
                "Replace the existing assistant and update the default assistant",
                StandInProfileDraft::EditAndCreate(mixed),
                None,
            )
            .unwrap();
        assert_eq!(combined["settings"]["roles"].as_array().unwrap().len(), 1);
        assert_eq!(
            combined["settings"]["primary"]["prompt"],
            "Reply to DingTalk mentions"
        );

        let version = previous["version"].as_i64().unwrap();
        assert!(matches!(
            store.propose_stand_in_profile(
                7,
                "mac",
                None,
                "Add Atlas role",
                StandInProfileDraft::CreateRole {
                    version: version - 1,
                    role: role.clone()
                },
                None
            ),
            Err(TaskRuntimeError::VersionConflict)
        ));
        let proposal = store
            .propose_stand_in_profile(
                7,
                "mac",
                None,
                "Add Atlas role",
                StandInProfileDraft::CreateRole { version, role },
                None,
            )
            .unwrap();
        assert_eq!(proposal["settings"], settings);
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
        let saved = store
            .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), true, None)
            .unwrap();
        assert_eq!(saved["roles"].as_array().unwrap().len(), 2);
        assert!(saved["roles"][0].get("taskPermissions").is_none());
        assert_eq!(
            saved["roles"][1]["taskPermissions"],
            json!({"permissionMode":"full-access"})
        );
        assert_eq!(saved["primary"], previous["primary"]);
        assert_eq!(saved["roles"][0]["name"], previous["roles"][0]["name"]);
        assert_eq!(
            saved["roles"][0]["collaboration"],
            previous["roles"][0]["collaboration"]
        );
        assert_eq!(
            saved["roles"][1]["collaboration"],
            settings["roles"][1]["collaboration"]
        );
    }

    #[test]
    fn git_removal_preserves_each_generation_for_shared_receivers() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        let source = json!({"providerId":"@wegent/dsh-connection-git/github","profile":"account","id":"42","kind":"repository","name":"org/repo","subscriptionId":"receiver","generation":"old-generation","policy":{"automatic":true,"askBeforeAct":true}});
        settings["roles"][0]["connections"] = json!([source.clone()]);
        let mut current = source;
        current["generation"] = json!("current-generation");
        settings["primary"] =
            json!({"enabled":false,"prompt":"","preferences":"","connections":[current]});
        let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        settings["roles"][0]["connections"] = json!([]);
        settings["primary"]["connections"] = json!([]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let pending = store.pending_git_disconnects(7).unwrap();
        assert_eq!(pending.len(), 2);
        assert!(pending
            .iter()
            .any(|row| row["generation"] == "current-generation"));
        assert!(pending
            .iter()
            .any(|row| row["generation"] == "old-generation"));
        assert!(pending
            .iter()
            .all(|row| row["subscriptionId"] == "receiver"));
    }

    #[test]
    fn git_proposals_revoke_only_the_last_binding_after_acceptance() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        let source = json!({"providerId":"@wegent/dsh-connection-git/github","profile":"account","id":"42","kind":"repository","name":"org/repo","subscriptionId":"receiver","generation":"old-device-generation","policy":{"automatic":true,"askBeforeAct":true}});
        settings["roles"][0]["connections"] = json!([source.clone()]);
        settings["primary"] =
            json!({"enabled":false,"prompt":"","preferences":"","connections":[source]});
        let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        settings["roles"][0]["connections"] = json!([]);
        let proposal = store
            .propose_stand_in_settings(7, "mac", None, "Remove role source", settings)
            .unwrap();
        let mut saved = store
            .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), true, None)
            .unwrap();
        assert!(store.pending_git_disconnects(7).unwrap().is_empty());
        saved["primary"]["connections"] = json!([]);
        store
            .validate_personal_stand_in_settings(7, "mac", saved.clone())
            .unwrap();
        assert!(store.pending_git_disconnects(7).unwrap().is_empty());
        let proposal = store
            .propose_stand_in_settings(7, "mac", None, "Remove final source", saved.clone())
            .unwrap();
        assert!(store.pending_git_disconnects(7).unwrap().is_empty());
        store
            .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), false, None)
            .unwrap();
        assert!(store.pending_git_disconnects(7).unwrap().is_empty());
        let proposal = store
            .propose_stand_in_settings(7, "mac", None, "Remove final source", saved)
            .unwrap();
        let result = store
            .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), true, None)
            .unwrap();
        assert_eq!(result["primary"]["connections"], json!([]));
        let pending = store.pending_git_disconnects(7).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["subscriptionId"], "receiver");
        assert_eq!(pending[0]["generation"], "old-device-generation");
        assert!(store.pending_git_disconnects(8).unwrap().is_empty());
    }

    #[test]
    fn profile_proposals_carry_forward_the_owners_learning_choices() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        settings["primary"] =
            json!({"enabled":true,"selfLearningEnabled":true,"prompt":"","preferences":""});
        let selection =
            json!({"model":{"runtime":"codex","provider":"fixture","model_id":"learning"}});
        settings["primary"]["selfLearningModel"] = selection.clone();
        let mut draft = store.save_personal_stand_in(7, "mac", settings).unwrap();
        draft["primary"]
            .as_object_mut()
            .unwrap()
            .remove("selfLearningEnabled");
        draft["roles"][0]["selfLearningEnabled"] = json!(true);
        draft["primary"]
            .as_object_mut()
            .unwrap()
            .remove("selfLearningModel");
        draft["roles"][0]["selfLearningModel"] = selection.clone();
        let proposal = store
            .propose_stand_in_settings(7, "mac", None, "Edit role", draft)
            .unwrap();
        assert_eq!(
            proposal["settings"]["primary"]["selfLearningModel"],
            selection
        );
        assert!(proposal["settings"]["roles"][0]
            .get("selfLearningModel")
            .is_none());
        assert_eq!(proposal["settings"]["primary"]["selfLearningEnabled"], true);
        assert!(proposal["settings"]["roles"][0]
            .get("selfLearningEnabled")
            .is_none());
    }

    #[test]
    fn role_proposals_cannot_change_primary_preferences() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let settings = store.personal_stand_in(7, "mac").unwrap();
        let previous = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let mut settings = previous.clone();
        settings["primary"] =
            json!({"enabled":true,"prompt":"","preferences":"Changed primary preferences"});
        let error = store
            .propose_stand_in_settings(
                7,
                "mac",
                Some("default"),
                "Change main preferences",
                settings.clone(),
            )
            .unwrap_err();
        assert!(error.to_string().contains("only propose changes to itself"));
        assert!(store
            .stand_in_proposal(7, Some("default"))
            .unwrap()
            .is_null());
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
        assert!(store
            .propose_stand_in_settings(7, "mac", None, "Change main preferences", settings)
            .is_ok());
    }

    #[test]
    fn workspace_proposals_validate_fields_and_preserve_legacy_primary_settings() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut initial = store.personal_stand_in(7, "mac").unwrap();
        initial["primary"] = json!({
            "enabled": true,
            "prompt": "",
            "preferences": "",
            "workspace": {
                "projectKey": "legacy-primary",
                "workspacePath": "/legacy/path",
                "executionMode": "current_workspace"
            },
            "model": null,
            "modelOptions": null,
            "goalMode": null
        });
        let mut role_a = crate::task_runtime::personal_stand_in::empty_role("dev", "mac");
        role_a["name"] = json!("Dev");
        role_a["model"] =
            json!({"runtime":"acp","provider":"acp-opencode","model_id":"native-model"});
        let owner_cloud_model = json!({
            "name":"owner-model","type":"public","namespace":"team","resource_user_id":0
        });
        role_a["protectedOpenCodeModel"] = owner_cloud_model.clone();
        let mut role_b = crate::task_runtime::personal_stand_in::empty_role("review", "mac");
        role_b["name"] = json!("Review");
        initial["roles"] = json!([role_a, role_b]);
        assert!(store
            .save_personal_stand_in(7, "mac", initial.clone())
            .is_err());
        let saved = store
            .save_verified_personal_settings(
                7,
                "mac",
                None,
                initial,
                crate::task_runtime::personal_stand_in::VerifiedPersonalSettings {
                    workspace_owner: true,
                    ..Default::default()
                },
            )
            .unwrap();
        let mut unauthorized = saved.clone();
        unauthorized["roles"][0]["protectedOpenCodeModel"] = Value::Null;
        assert!(store
            .save_personal_stand_in(7, "mac", unauthorized)
            .is_err());
        assert_eq!(
            saved["primary"]["workspace"],
            json!({"projectKey": "legacy-primary", "executionMode": "current_workspace"})
        );

        let mut draft = saved.clone();
        draft["primary"]["workspace"] = Value::Null;
        draft["roles"][0]["workspace"] = json!({
            "projectKey": "local-worktree-repo",
            "executionMode": "git_worktree",
            "branch": "develop"
        });
        draft["roles"][0]["modelOptions"] = json!({"reasoningEffort": "high"});
        draft["roles"][0]["taskPermissions"] = json!({"permissionMode": "full-access"});
        draft["roles"][0]["protectedOpenCodeModel"]["name"] = json!("proposal-model");
        draft["roles"][1]["protectedOpenCodeModel"] = owner_cloud_model.clone();
        draft["roles"][1]["workspace"] = json!({
            "projectKey": "local-worktree-repo",
            "executionMode": "git_worktree",
            "branch": null
        });
        draft["roles"][1]["modelOptions"] = json!({"reasoning": null});
        let rejected = store
            .propose_stand_in_settings(7, "mac", None, "Switch worktree", draft.clone())
            .unwrap();
        store
            .resolve_stand_in_proposal(7, "mac", rejected["id"].as_str().unwrap(), false, None)
            .unwrap();
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), saved);

        let accepted = store
            .propose_stand_in_settings(7, "mac", None, "Switch worktree", draft)
            .unwrap();
        let applied = store
            .resolve_stand_in_proposal(7, "mac", accepted["id"].as_str().unwrap(), true, None)
            .unwrap();
        assert_eq!(applied["primary"]["workspace"], Value::Null);
        assert_eq!(
            applied["roles"][0]["workspace"],
            json!({"projectKey": "local-worktree-repo", "executionMode": "git_worktree", "branch": "develop"})
        );
        assert_eq!(
            applied["roles"][0]["modelOptions"],
            json!({"reasoning": "high"})
        );
        assert!(applied["roles"][0].get("taskPermissions").is_none());
        assert_eq!(
            applied["roles"][0]["protectedOpenCodeModel"],
            owner_cloud_model
        );
        assert!(applied["roles"][1].get("protectedOpenCodeModel").is_none());

        let mut invalid_cloud_model = applied.clone();
        invalid_cloud_model["roles"][0]["protectedOpenCodeModel"]["api_key"] =
            json!("unexpected-field");
        assert!(store
            .save_personal_stand_in(7, "mac", invalid_cloud_model)
            .unwrap_err()
            .to_string()
            .contains("Invalid cloud model for protected OpenCode tasks"));

        let mut invalid_native_provider = applied.clone();
        invalid_native_provider["roles"][0]["model"]["provider"] = json!("../opencode");
        assert!(store
            .save_personal_stand_in(7, "mac", invalid_native_provider)
            .unwrap_err()
            .to_string()
            .contains("invalid Stand-in execution settings"));

        let mut invalid_import = applied.clone();
        let mut copied_role = applied["roles"][0].clone();
        copied_role["id"] = json!("portable-copy");
        copied_role["migrationSource"] = json!("[\"source-device\",7,\"dev\"]");
        invalid_import["roles"]
            .as_array_mut()
            .unwrap()
            .push(copied_role);
        assert!(store
            .save_verified_personal_settings(
                7,
                "mac",
                None,
                invalid_import,
                crate::task_runtime::personal_stand_in::VerifiedPersonalSettings {
                    workspace_owner: true,
                    ..Default::default()
                },
            )
            .unwrap_err()
            .to_string()
            .contains("A portable Stand-in import cannot carry a protected OpenCode model"));

        assert_eq!(
            applied["roles"][1]["workspace"],
            json!({"projectKey": "local-worktree-repo", "executionMode": "git_worktree", "branch": null})
        );
        assert_eq!(applied["roles"][1]["modelOptions"], json!({}));

        let invalid_cases = [
            (json!("/raw/path"), "expected an object"),
            (
                json!({"executionMode": "current_workspace"}),
                "workspace.projectKey",
            ),
            (
                json!({"projectKey": " ", "executionMode": "current_workspace"}),
                "workspace.projectKey",
            ),
            (
                json!({"projectKey": "repo", "executionMode": "local_path"}),
                "workspace.executionMode",
            ),
            (
                json!({"projectKey": "repo", "executionMode": "git_worktree", "branch": 123}),
                "workspace.branch",
            ),
        ];
        for (bad_workspace, expected_fragment) in invalid_cases {
            let mut bad_role = applied.clone();
            bad_role["roles"][0]["workspace"] = bad_workspace.clone();
            let err = store
                .propose_stand_in_settings(7, "mac", None, "Invalid role workspace", bad_role)
                .unwrap_err()
                .to_string();
            assert!(
                err.contains("invalid Stand-in workspace") && err.contains(expected_fragment),
                "unexpected role error: {err}"
            );

            let mut bad_primary = applied.clone();
            bad_primary["primary"]["workspace"] = bad_workspace;
            let err = store
                .propose_stand_in_settings(7, "mac", None, "Invalid primary workspace", bad_primary)
                .unwrap_err()
                .to_string();
            assert!(
                err.contains("invalid Stand-in workspace") && err.contains(expected_fragment),
                "unexpected primary error: {err}"
            );
        }
    }

    #[test]
    fn cross_device_proposals_strip_device_bound_fields_and_require_coordinated_transfer() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut initial = store.personal_stand_in(7, "mac").unwrap();
        let mut role = crate::task_runtime::personal_stand_in::empty_role("knowledge", "mac");
        role["name"] = json!("个人知识助理");
        role["enabled"] = json!(true);
        role["selfLearningEnabled"] = json!(true);
        role["model"] = json!({"runtime":"codex","provider":"openai","model_id":"gpt-5"});
        role["modelOptions"] = json!({"reasoning_effort":"medium"});
        role["workspace"] = json!({"projectKey":"local-proj","executionMode":"current_workspace"});
        role["taskPermissions"] =
            json!({"permissionMode":"workspace-write","commandApproval":"manual"});
        initial["roles"] = json!([role]);
        let previous = store.save_personal_stand_in(7, "mac", initial).unwrap();

        let mut moved = previous.clone();
        moved["roles"][0]["executionDeviceId"] = json!("cloud-1");
        let owner = json!({"id":"owner-move","revision":1,"taskId":"stand-in-chat-7-role-knowledge","userId":7,"deviceId":"mac","roleId":"knowledge","cancelled":false});
        let proposal = store
            .propose_stand_in_profile(
                7,
                "mac",
                Some("knowledge"),
                "Move to cloud",
                StandInProfileDraft::Edit(moved),
                Some(owner),
            )
            .unwrap();
        let proposed_role = &proposal["settings"]["roles"][0];
        assert_eq!(proposed_role["executionDeviceId"], "cloud-1");
        assert_eq!(proposed_role["selfLearningEnabled"], true);
        assert!(proposal["continuation"].is_null());
        for field in ["model", "modelOptions", "workspace", "taskPermissions"] {
            assert!(
                proposed_role.get(field).is_none(),
                "device-specific field {field} must be stripped when moving devices"
            );
        }

        let id = proposal["id"].as_str().unwrap();
        let direct_err = store
            .resolve_stand_in_proposal(7, "mac", id, true, None)
            .unwrap_err();
        assert!(direct_err.to_string().contains("Wework device transfer"));
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
        assert_eq!(
            store.stand_in_proposal(7, Some("knowledge")).unwrap()["status"],
            "pending"
        );

        let settled = store
            .resolve_stand_in_proposal_with_options(
                7,
                "mac",
                id,
                true,
                None,
                None,
                ProposalResolveOptions {
                    skip_settings_save: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(settled, previous);
        assert!(store
            .stand_in_proposal(7, Some("knowledge"))
            .unwrap()
            .is_null());
        assert!(store
            .pending_stand_in_proposal_continuations("mac")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn primary_device_switch_proposal_is_restricted_to_primary_and_requires_transfer() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let previous = store.personal_stand_in(7, "mac").unwrap();

        let role_err = store
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                Some("knowledge"),
                "Move primary",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-1"),
            )
            .unwrap_err();
        assert!(role_err
            .to_string()
            .contains("primary assistant's execution device"));

        let owner = json!({"id":"owner-primary-move","revision":1,"taskId":"stand-in-chat-7-primary","userId":7,"deviceId":"mac","roleId":null,"cancelled":false});
        let proposal = store
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Move primary to cloud",
                StandInProfileDraft::Edit(previous.clone()),
                Some(owner),
                Some("cloud-1"),
            )
            .unwrap();
        assert_eq!(proposal["targetPrimaryDeviceId"], "cloud-1");
        assert!(proposal["continuation"].is_null());
        let id = proposal["id"].as_str().unwrap();
        assert!(store
            .resolve_stand_in_proposal(7, "mac", id, true, None)
            .is_err());
        let settled = store
            .resolve_stand_in_proposal_with_options(
                7,
                "mac",
                id,
                true,
                None,
                None,
                ProposalResolveOptions {
                    skip_settings_save: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(settled, previous);
        assert!(store.stand_in_proposal(7, None).unwrap().is_null());
        assert!(store
            .pending_stand_in_proposal_continuations("mac")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn proposal_transfer_claim_and_recovery_persist_and_block_concurrent_replace_or_reject() {
        let root = tempfile::tempdir().unwrap();
        let db_path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&db_path).unwrap();
        let previous = store.personal_stand_in(7, "mac").unwrap();

        let proposal = store
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Move primary to cloud",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-1"),
            )
            .unwrap();
        let id = proposal["id"].as_str().unwrap().to_string();

        // Claim occupies the exact proposal and blocks concurrent replace, reject, and second claim.
        let claimed = store
            .claim_stand_in_proposal_transfer(7, "mac", &id, "lease-1")
            .unwrap();
        assert_eq!(claimed["transferLease"]["leaseId"], "lease-1");
        assert!(store
            .claim_stand_in_proposal_transfer(7, "mac", &id, "lease-2")
            .is_err());
        assert!(store
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Replacement proposal Q",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-2"),
            )
            .is_err());
        assert!(store
            .resolve_stand_in_proposal(7, "mac", &id, false, None)
            .is_err());
        assert!(store
            .resolve_stand_in_proposal_with_options(
                7,
                "mac",
                &id,
                true,
                None,
                None,
                ProposalResolveOptions {
                    skip_settings_save: true,
                    lease_id: Some("lease-other".into()),
                    ..Default::default()
                },
            )
            .is_err());

        // Checkpoint persists recovery state durably across store reopen, then release keeps recovery.
        let recovery = json!({
            "originalBefore": previous,
            "expectedDeviceVersions": { "mac": 5 },
            "movedRoles": {},
            "appliedPrimary": false,
            "appliedLocalRoleIds": [],
            "removedLocalRoleIds": [],
            "primaryBound": true
        });
        store
            .checkpoint_stand_in_proposal_transfer(7, &id, "lease-1", recovery.clone())
            .unwrap();
        store
            .release_stand_in_proposal_transfer(7, &id, "lease-1", None, false)
            .unwrap();
        drop(store);

        let reopened = LocalTaskStore::open(&db_path).unwrap();
        let reloaded = reopened.stand_in_proposal(7, None).unwrap();
        assert_eq!(reloaded["id"], id);
        assert_eq!(reloaded["baseSettings"], previous);
        assert_eq!(reloaded["transferRecovery"], recovery);
        assert!(reloaded.get("transferLease").is_none());
        // Plain rejection is blocked while partially applied changes exist, preserving recovery.
        assert!(reopened
            .resolve_stand_in_proposal(7, "mac", &id, false, None)
            .is_err());
        assert_eq!(
            reopened.stand_in_proposal(7, None).unwrap()["transferRecovery"],
            recovery
        );
        // Unrecovered partial transfer cannot be silently overwritten by a replacement proposal.
        assert!(reopened
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Silent overwrite",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-2"),
            )
            .is_err());

        // Re-claiming with a new lease returns the persisted recovery state and settles cleanly.
        let reclaimed = reopened
            .claim_stand_in_proposal_transfer(7, "mac", &id, "lease-2")
            .unwrap();
        assert_eq!(reclaimed["transferRecovery"], recovery);
        reopened
            .resolve_stand_in_proposal_with_options(
                7,
                "mac",
                &id,
                true,
                None,
                None,
                ProposalResolveOptions {
                    skip_settings_save: true,
                    lease_id: Some("lease-2".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(reopened.stand_in_proposal(7, None).unwrap().is_null());

        // Explicit discardPartialTransfer dismisses a partially applied proposal while preserving
        // already applied changes, whereas a compensated-only recovery allows plain rejection.
        let partial = reopened
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Partial move",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-1"),
            )
            .unwrap();
        let partial_id = partial["id"].as_str().unwrap().to_string();
        reopened
            .claim_stand_in_proposal_transfer(7, "mac", &partial_id, "lease-partial")
            .unwrap();
        reopened
            .checkpoint_stand_in_proposal_transfer(
                7,
                &partial_id,
                "lease-partial",
                json!({
                    "originalBefore": previous,
                    "expectedDeviceVersions": { "mac": 4 },
                    "movedRoles": { "knowledge": { "id": "knowledge", "executionDeviceId": "cloud-1" } },
                    "appliedPrimary": false,
                    "appliedLocalRoleIds": [],
                    "removedLocalRoleIds": [],
                    "primaryBound": false
                }),
            )
            .unwrap();
        reopened
            .release_stand_in_proposal_transfer(7, &partial_id, "lease-partial", None, false)
            .unwrap();
        assert!(reopened
            .resolve_stand_in_proposal(7, "mac", &partial_id, false, None)
            .is_err());
        reopened
            .resolve_stand_in_proposal_with_options(
                7,
                "mac",
                &partial_id,
                false,
                None,
                None,
                ProposalResolveOptions {
                    discard_partial_transfer: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(reopened.stand_in_proposal(7, None).unwrap().is_null());

        let compensated = reopened
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Compensated move",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-1"),
            )
            .unwrap();
        let compensated_id = compensated["id"].as_str().unwrap().to_string();
        reopened
            .claim_stand_in_proposal_transfer(7, "mac", &compensated_id, "lease-comp")
            .unwrap();
        reopened
            .checkpoint_stand_in_proposal_transfer(
                7,
                &compensated_id,
                "lease-comp",
                json!({
                    "originalBefore": previous,
                    "expectedDeviceVersions": { "mac": 5 },
                    "movedRoles": {},
                    "appliedPrimary": false,
                    "appliedLocalRoleIds": [],
                    "removedLocalRoleIds": [],
                    "primaryBound": false
                }),
            )
            .unwrap();
        reopened
            .release_stand_in_proposal_transfer(7, &compensated_id, "lease-comp", None, false)
            .unwrap();
        // Plain rejection succeeds when no partial changes remain uncompensated.
        reopened
            .resolve_stand_in_proposal(7, "mac", &compensated_id, false, None)
            .unwrap();
        assert!(reopened.stand_in_proposal(7, None).unwrap().is_null());

        // Release with clear_recovery removes an in-flight checkpoint that never mutated any device.
        let clean = reopened
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Clean pre-commit abort",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-1"),
            )
            .unwrap();
        let clean_id = clean["id"].as_str().unwrap().to_string();
        reopened
            .claim_stand_in_proposal_transfer(7, "mac", &clean_id, "lease-clean")
            .unwrap();
        reopened
            .checkpoint_stand_in_proposal_transfer(
                7,
                &clean_id,
                "lease-clean",
                json!({
                    "originalBefore": previous,
                    "expectedDeviceVersions": { "mac": 1 },
                    "movedRoles": {},
                    "appliedPrimary": false,
                    "appliedLocalRoleIds": [],
                    "removedLocalRoleIds": [],
                    "primaryBound": false,
                    "inFlight": { "kind": "bind_primary", "sourceDeviceId": "mac", "targetDeviceId": "cloud-1" }
                }),
            )
            .unwrap();
        reopened
            .release_stand_in_proposal_transfer(7, &clean_id, "lease-clean", None, true)
            .unwrap();
        assert!(reopened
            .stand_in_proposal(7, None)
            .unwrap()
            .get("transferRecovery")
            .is_none());
        reopened
            .resolve_stand_in_proposal(7, "mac", &clean_id, false, None)
            .unwrap();

        // A proposal replaced before claim fails claim immediately.
        let p = reopened
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Proposal P",
                StandInProfileDraft::Edit(previous.clone()),
                None,
                Some("cloud-1"),
            )
            .unwrap();
        let _q = reopened
            .propose_stand_in_profile_with_target_device(
                7,
                "mac",
                None,
                "Proposal Q",
                StandInProfileDraft::Edit(previous),
                None,
                Some("cloud-2"),
            )
            .unwrap();
        assert!(reopened
            .claim_stand_in_proposal_transfer(7, "mac", p["id"].as_str().unwrap(), "lease-p")
            .is_err());
    }
}
