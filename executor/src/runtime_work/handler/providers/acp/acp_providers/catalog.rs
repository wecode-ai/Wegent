// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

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
    let saved = if path.try_exists().map_err(store_error)? {
        let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(store_error)?;
        stored_provider(&db, ANTIGRAVITY_ID)?
    } else {
        None
    };
    let provider = saved.unwrap_or_else(AcpProvider::antigravity);
    installations[ANTIGRAVITY_ID] = json!(ANTIGRAVITY.find(&provider.executable).is_some());
    Ok(())
}

pub(in crate::runtime_work::handler) fn read_catalog(
    include_config: bool,
    include_models: bool,
) -> Result<(Vec<Value>, Vec<Value>), AppIpcError> {
    let mut presets = vec![AcpProvider::antigravity()];
    if include_config {
        presets.push(AcpProvider::opencode());
        if cfg!(target_os = "macos") {
            presets.push(AcpProvider::antigravity_app());
        }
    }
    // Keep the preset order, but do not probe a default that a saved path replaces.
    let mut descriptors = vec![Value::Null; presets.len()];
    let mut installations = Installations::default();
    let fill_missing = |descriptors: &mut Vec<Value>, installations: &mut Installations| {
        for (descriptor, preset) in descriptors.iter_mut().zip(&presets) {
            if descriptor.is_null() {
                *descriptor =
                    unconfigured_provider(preset, "not_configured", include_config, installations);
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
        let (kind, label, error) = match id.as_str() {
            ANTIGRAVITY_ID => (ANTIGRAVITY_ID, "Antigravity", "invalid_provider_snapshot"),
            OPENCODE_ID => (OPENCODE_KIND, "OpenCode", "invalid_provider_snapshot"),
            app_key::ID => (app_key::ID, app_key::LABEL, "invalid_billing"),
            _ => ("acp", id.as_str(), "invalid_provider_snapshot"),
        };
        add_descriptor(
            &id,
            json!({"id":id,"kind":kind,"label":label,"runtime":"acp",
            "available":false,"error":error,"capabilities":null}),
        );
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
