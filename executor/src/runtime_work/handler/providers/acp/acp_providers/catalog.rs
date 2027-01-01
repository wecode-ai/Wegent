// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn resolve_acp_provider_with_generation(
        &self,
        id: &str,
        model: Option<&str>,
    ) -> Result<(AcpProvider, String), AppIpcError> {
        if !valid_id(id) {
            return Err(invalid_provider("Invalid ACP provider id"));
        }
        let mut db = provider_db()?;
        let tx = db.transaction().map_err(store_error)?;
        let binding = provider_with_generation(&tx, id)?;
        // Account-wide selectors do not advertise their choices on every session.
        // Validate the model against the same snapshot as the launch command.
        if let Some(model) =
            model.filter(|_| AcpPreset::by_id(id).is_some_and(|p| p.model_list_method.is_some()))
        {
            if inventory::pinned_unavailable(&tx, id)?
                || model_index::pinned_model_from(&tx, id, model)?.is_none()
            {
                return Err(AppIpcError::new(
                    "model_unavailable",
                    "The selected model is no longer available for this ACP provider",
                ));
            }
        }
        Ok(binding)
    }

    pub(in crate::runtime_work::handler) async fn list_acp_providers(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let providers = if let Some(kind) = payload["connectKind"].as_str() {
            let preset = AcpPreset::by_kind(kind);
            tokio::task::spawn_blocking(move || connection_candidates(preset))
                .await
                .map_err(store_error)??
        } else {
            let (mut providers, acp) = self
                .read_runner_inventory(true, || read_catalog(true, false))
                .await?;
            providers.extend(acp?.0);
            providers
        };
        Ok(json!({"device_id": self.device_id, "provider_instances": providers}))
    }
}

// The picker only needs the target device and a previously connected preset.
// A custom connection has no stable ID until it is saved.
fn connection_candidates(preset: Option<&'static AcpPreset>) -> Result<Vec<Value>, AppIpcError> {
    let Some(preset) = preset else {
        return Ok(Vec::new());
    };
    if !provider_db_path().try_exists().map_err(store_error)? {
        return Ok(Vec::new());
    }
    let mut db = provider_db()?;
    let tx = db.transaction().map_err(store_error)?;
    let Some(config) = stored_config(&tx, preset.id)? else {
        return Ok(Vec::new());
    };
    let Some(provider) = AcpProvider::for_catalog(preset.id, config.as_bytes()) else {
        return Ok(vec![invalid_descriptor(preset.id)]);
    };
    let Some(summary) = inventory::lookup(&tx, preset.id)? else {
        return Ok(Vec::new());
    };
    Ok(vec![provider.descriptor(
        &summary.status,
        false,
        &mut Installations::default(),
    )])
}

// The row ID is the only trusted identity for a damaged connection. Both
// pickers can offer to reconnect it without exposing the saved command.
fn invalid_descriptor(id: &str) -> Value {
    let (kind, label, error) = match id {
        ANTIGRAVITY_ID => (ANTIGRAVITY_ID, "Antigravity", "invalid_provider_snapshot"),
        app_key::ID => (app_key::ID, app_key::LABEL, "invalid_billing"),
        _ => {
            let (kind, label) = AcpPreset::by_id(id)
                .map(|preset| (preset.kind, preset.label))
                .unwrap_or(("acp", id));
            (kind, label, "invalid_provider_snapshot")
        }
    };
    json!({"id":id,"kind":kind,"label":label,"runtime":"acp",
        "available":false,"error":error,"capabilities":null})
}

// A single catalog read can include multiple accounts for one command.
#[derive(Default)]
pub(super) struct Installations(std::collections::HashMap<(&'static str, String), Option<PathBuf>>);

impl Installations {
    pub(super) fn find(
        &mut self,
        tool: wegent_runtime_config::executables::Harness,
        executable: &str,
    ) -> Option<&PathBuf> {
        self.0
            .entry((tool.id, executable.to_owned()))
            .or_insert_with(|| tool.find(executable))
            .as_ref()
    }
}

pub(in crate::runtime_work::handler) fn add_managed_installation(
    installations: &mut Value,
) -> Result<(), AppIpcError> {
    let path = provider_db_path();
    let db = path
        .try_exists()
        .map_err(store_error)?
        .then(|| Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY))
        .transpose()
        .map_err(store_error)?;
    let mut paths = Installations::default();
    let mut result = Ok(());
    for id in [ANTIGRAVITY_ID, app_key::ID] {
        if id == app_key::ID && !cfg!(target_os = "macos") {
            continue;
        }
        let saved = db.as_ref().map_or(Ok(None), |db| stored_provider(db, id));
        let provider = match saved {
            Ok(Some(provider)) => provider,
            Ok(None) if id == ANTIGRAVITY_ID => AcpProvider::antigravity(),
            Ok(None) => continue,
            Err(error) => {
                result = Err(error);
                continue;
            }
        };
        installations[id] = json!(paths.find(ANTIGRAVITY, &provider.executable).is_some());
    }
    result
}

pub(in crate::runtime_work::handler) fn read_catalog(
    include_config: bool,
    include_models: bool,
) -> Result<(Vec<Value>, Vec<Value>), AppIpcError> {
    collect_catalog(include_config, include_models, include_config)
}

pub(in crate::runtime_work::handler) fn picker_inventory() -> Result<Vec<Value>, AppIpcError> {
    collect_catalog(false, false, true).map(|(instances, _)| instances)
}

fn collect_catalog(
    include_config: bool,
    include_models: bool,
    include_presets: bool,
) -> Result<(Vec<Value>, Vec<Value>), AppIpcError> {
    let mut installations = Installations::default();
    let mut presets = vec![AcpProvider::antigravity()];
    if include_presets {
        // Resolve fixed executables outside the SQLite snapshot. Saved presets
        // always share their command with the catalog entry.
        for preset in ACP_PRESETS.iter() {
            installations.find(preset.harness(), preset.command);
            presets.push(AcpProvider::from_preset(preset));
        }
        if include_config && cfg!(target_os = "macos") {
            presets.push(AcpProvider::antigravity_app());
        }
    }
    // Keep the preset order, but do not probe a default that a saved path replaces.
    let mut descriptors = vec![Value::Null; presets.len()];
    let fill_missing = |descriptors: &mut Vec<Value>, installations: &mut Installations| {
        for (descriptor, preset) in descriptors.iter_mut().zip(&presets) {
            if descriptor.is_null() {
                *descriptor =
                    unconfigured_provider(preset, "not_configured", include_config, installations);
            }
            if !include_config {
                if let Some(fixed) = AcpPreset::by_id(&preset.id) {
                    descriptor["installed"] =
                        json!(installations.find(fixed.harness(), fixed.command).is_some());
                }
            }
        }
    };
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        fill_missing(&mut descriptors, &mut installations);
        return Ok((descriptors, Vec::new()));
    }
    let mut db = provider_db()?;
    let stale_antigravity = if include_models {
        stale_models::ensure_antigravity_clean(&mut db, &path)?
    } else {
        None
    };
    let tx = db.transaction().map_err(store_error)?;
    let mut models = Vec::new();
    let mut disconnected = false;
    let mut add_descriptor = |id: &str, descriptor: Value| {
        if let Some(index) = presets.iter().position(|preset| preset.id == id) {
            descriptors[index] = descriptor;
        } else {
            descriptors.push(descriptor);
        }
    };
    let invalid = inventory::visit(&tx, include_models, |provider, discovery, generation| {
        let mut descriptor = provider.descriptor(&discovery, include_config, &mut installations);
        if provider.id == app_key::ID {
            if include_presets && !include_config {
                descriptor["installed"] = json!(installations
                    .find(ANTIGRAVITY, &provider.executable)
                    .is_some());
            }
            disconnected = discovery.error.is_some();
            match app_key::billing(&tx) {
                Ok((enabled, _)) => descriptor["use_for_new_chats"] = json!(enabled),
                Err(error) if error.code == "invalid_billing" => {
                    // Keep the configured entry editable. Send-time selection still fails closed.
                    descriptor["available"] = json!(false);
                    descriptor["error"] = json!(error.code);
                }
                Err(error) => return Err(error),
            }
        }
        if include_models && descriptor["available"] == true {
            if provider.id == app_key::ID {
                if discovery.indexed_models
                    && !inventory::append_app_models(&tx, generation, &mut models)?
                {
                    descriptor["available"] = json!(false);
                    descriptor["error"] = json!("invalid_provider_snapshot");
                }
            } else {
                let overlay = stale_antigravity.as_deref().filter(|overlay| {
                    provider.id == ANTIGRAVITY_ID && overlay.generation() == generation
                });
                models.extend(provider.public_models_with_overlay(&discovery, overlay));
            }
        }
        add_descriptor(&provider.id, descriptor);
        Ok(())
    })?;
    for id in invalid {
        add_descriptor(&id, invalid_descriptor(&id));
    }
    fill_missing(&mut descriptors, &mut installations);
    if include_config && cfg!(target_os = "macos") {
        if let Some(generation) = app_key_connection_generation(&tx)? {
            descriptors[presets.len() - 1]["connection_generation"] = json!(generation);
        }
    }
    drop(tx);
    if disconnected {
        app_key::resume_cleanup(db)?;
    }
    Ok((descriptors, models))
}

pub(super) fn unconfigured_provider(
    provider: &AcpProvider,
    error: &str,
    include_config: bool,
    installations: &mut Installations,
) -> Value {
    provider.descriptor(
        &Discovery {
            error: Some(error.into()),
            ..Discovery::default()
        },
        include_config,
        installations,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn damaged_preset_can_be_reconnected_but_not_launched() {
        crate::test_env::run_with_executor_home(async {
            let provider = AcpProvider::opencode();
            let discovery = Discovery::available_for_test();
            let handler = RuntimeWorkRpcHandler::new("device", "unused");
            handler
                .persist_acp_provider(&provider, &discovery, None)
                .unwrap();
            let mut damaged = provider.clone();
            damaged.id = "acp-other".into();
            damaged.executable = "other-command".into();
            for config in [serde_json::to_string(&damaged).unwrap(), "{".into()] {
                provider_db()
                    .unwrap()
                    .execute(
                        "UPDATE providers SET config=?1 WHERE id=?2",
                        params![config, provider.id],
                    )
                    .unwrap();
                assert!(handler
                    .resolve_acp_provider_with_generation(&provider.id, None)
                    .is_err());
                let result = handler
                    .list_acp_providers(json!({"connectKind":provider.kind}))
                    .await
                    .unwrap();
                let candidate = &result["provider_instances"][0];
                assert_eq!(candidate["id"], provider.id);
                assert_eq!(candidate["kind"], provider.kind);
                assert_eq!(candidate["available"], false);
                assert!(candidate.get("executable").is_none());

                let generation = provider_generation(&provider.id).unwrap().unwrap();
                let reconnect =
                    || handler.persist_acp_provider(&provider, &discovery, Some(&generation));
                reconnect().unwrap();
                let restored = handler.resolve_acp_provider(&provider.id).unwrap();
                assert_eq!(restored.revision(), provider.revision());
                assert_eq!(
                    reconnect().unwrap_err().code,
                    "acp_provider_update_conflict"
                );
            }
        });
    }

    #[test]
    fn installed_presets_have_reserved_identities_and_fixed_commands() {
        let mut kinds = std::collections::HashSet::new();
        let mut ids = std::collections::HashSet::new();
        for preset in ACP_PRESETS.iter() {
            assert!(valid_id(preset.id) && ids.insert(preset.id));
            assert!(kinds.insert(preset.kind));
            let mut requested: SaveProvider = serde_json::from_value(json!({
                "id": preset.id, "kind": preset.kind, "label": "Override",
                "executable": "/opt/custom", "args": ["custom-command"],
            }))
            .unwrap();
            let mut provider = provider_to_save(&requested).unwrap();
            assert!(provider.matches_identity(preset.id));
            assert_eq!(provider.label, preset.label);
            assert_eq!(provider.executable, preset.command);
            assert_eq!(provider.args, preset.args);
            provider.args.push("--extra".into());
            assert!(!provider.matches_identity(preset.id));
            requested.kind = "acp".into();
            assert!(provider_to_save(&requested).is_err());
        }

        let open_code = AcpProvider::opencode();
        assert_eq!(open_code.id, OPENCODE_ID);
        assert_eq!(open_code.label, "OpenCode");
        assert_eq!(open_code.executable, "opencode");
        assert_eq!(open_code.args, ["acp"]);
    }
}
