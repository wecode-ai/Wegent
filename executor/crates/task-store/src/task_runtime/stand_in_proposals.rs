//! Conversation-generated settings remain drafts until an explicit host confirmation.
use super::personal_stand_in::read_personal;
use super::*;
use std::collections::HashMap;

const OWNER_CONTROL_SOURCE: &str = "owner_control";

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

fn preserve_owner_choices(before: &Value, draft: &mut Value, accepted: Option<&Value>) {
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
    // Only the stored proposal identifies the trusted entry point. Prepared settings
    // may contain caller-supplied fields and cannot select the new role's permissions.
    let initial_mode = accepted.map(|proposal| {
        if proposal["source"] == OWNER_CONTROL_SOURCE {
            "read-only"
        } else {
            "full-access"
        }
    });
    for role in draft["roles"].as_array_mut().into_iter().flatten() {
        let id = role["id"].as_str();
        let previous = id.and_then(|id| prior_roles.get(id).copied());
        let create = id.is_some() && previous.is_none() && role.get("migrationSource").is_none();
        preserve_identity_owner_choices(previous.unwrap_or(&Value::Null), role);
        if let Some(mode) = initial_mode.filter(|_| create) {
            role["taskPermissions"] = json!({"permissionMode":mode});
        }
    }
}

pub enum StandInProfileDraft {
    Edit(Value),
    EditAndCreate(Value),
    CreateRole { version: i64, role: Value },
}

enum ProposalSource<'a> {
    OwnerControl,
    Assistant {
        role: Option<&'a str>,
        continuation: Option<Value>,
        target_primary_device_id: Option<&'a str>,
    },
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
    preserve_owner_choices(before, settings, None);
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
        self.submit_profile(
            user,
            device,
            summary,
            draft,
            ProposalSource::Assistant {
                role,
                continuation,
                target_primary_device_id,
            },
        )
    }

    /// Reserve the default review slot without overwriting another pending proposal.
    /// A replay of the exact same draft returns its original proposal ID.
    pub fn propose_default_profile_if_vacant(
        &self,
        user: i64,
        device: &str,
        summary: &str,
        draft: StandInProfileDraft,
    ) -> Result<Value, TaskRuntimeError> {
        self.submit_profile(user, device, summary, draft, ProposalSource::OwnerControl)
    }

    fn submit_profile(
        &self,
        user: i64,
        device: &str,
        summary: &str,
        draft: StandInProfileDraft,
        source: ProposalSource<'_>,
    ) -> Result<Value, TaskRuntimeError> {
        let (role, continuation, target_primary_device_id, owner_control) = match source {
            ProposalSource::OwnerControl => (None, None, None, true),
            ProposalSource::Assistant {
                role,
                continuation,
                target_primary_device_id,
            } => (role, continuation, target_primary_device_id, false),
        };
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
        let pending = get_item_from(&connection, &key, "stand_in_proposal")?
            .filter(|row| row.metadata["status"] == "pending")
            .map(|row| row.metadata);
        if let Some(existing) = &pending {
            if active_transfer_lease(existing, current_ms).is_some()
                || has_transfer_recovery(existing)
            {
                if owner_control {
                    return Err(TaskRuntimeError::StandInProposalPending);
                }
                return Err(TaskRuntimeError::Invalid(
                    "An in-progress proposal cannot be replaced until it finishes or is rejected"
                        .into(),
                ));
            }
        }
        let pending = pending.filter(|_| owner_control);
        let previous = read_personal(&connection, user, device)?;
        let mut settings = draft.settings(&previous, device)?;
        strip_moved_role_device_settings(&previous, &mut settings, device);
        // BEGIN IMMEDIATE also excludes other processes between this check and the upsert.
        if let Some(existing) = pending {
            if existing["userId"] == user
                && existing["roleId"].is_null()
                && existing["source"] == OWNER_CONTROL_SOURCE
                && existing["summary"] == summary
                && existing["continuation"].is_null()
                && existing["targetPrimaryDeviceId"].is_null()
                && existing["baseSettings"] == previous
                && existing["settings"] == settings
            {
                return Ok(existing);
            }
            return Err(TaskRuntimeError::StandInProposalPending);
        }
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
        if owner_control {
            proposal["source"] = json!(OWNER_CONTROL_SOURCE);
        }
        if let Some(target_device) = target_primary_device_id {
            proposal["targetPrimaryDeviceId"] = json!(target_device);
        }
        connection.execute("INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?1,'stand_in_proposal',?2,?3,?3) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at", params![key,proposal.to_string(),created_at])?;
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
            preserve_owner_choices(&previous, &mut next, Some(&proposal));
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
#[path = "stand_in_proposals_tests.rs"]
mod tests;
