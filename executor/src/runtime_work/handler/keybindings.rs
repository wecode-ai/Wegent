use super::*;

static KEYBINDING_WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl RuntimeWorkRpcHandler {
    pub(super) async fn get_keybindings(&self) -> Result<Value, AppIpcError> {
        tokio::task::spawn_blocking(Self::read_keybindings)
            .await
            .map_err(|_| AppIpcError::new("invalid_keybindings", "Shortcut store unavailable"))?
    }

    fn read_keybindings() -> Result<Value, AppIpcError> {
        let path = runtime_work_dir().join("keybindings.json");
        let content = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(json!({"keybindings":[]}))
            }
            Err(_) => {
                return Err(AppIpcError::new(
                    "invalid_keybindings",
                    "Cannot read keybindings",
                ))
            }
        };
        let keybindings = serde_json::from_str::<Value>(&content).map_err(|error| {
            AppIpcError::new(
                "invalid_keybindings",
                format!("Failed to parse {}: {error}", path.display()),
            )
        })?;
        if !keybindings.is_array() {
            return Err(AppIpcError::new(
                "invalid_keybindings",
                "keybindings.json must contain an array",
            ));
        }
        Ok(json!({ "keybindings": keybindings }))
    }

    pub(super) async fn update_keybindings(&self, payload: Value) -> Result<Value, AppIpcError> {
        tokio::task::spawn_blocking(move || Self::save_keybindings(payload))
            .await
            .map_err(|_| {
                AppIpcError::new("keybindings_write_failed", "Shortcut store unavailable")
            })?
    }

    fn save_keybindings(mut payload: Value) -> Result<Value, AppIpcError> {
        let _guard = KEYBINDING_WRITES.lock().map_err(|_| {
            AppIpcError::new("keybindings_write_failed", "Shortcut store unavailable")
        })?;
        let invalid = || AppIpcError::new("invalid_request", "Invalid shortcut update");
        let partial = payload.get("overrides").is_some();
        let keybindings = if partial {
            let mut current = Self::read_keybindings()?["keybindings"].take();
            let changed = merge_overrides(&mut current, payload["overrides"].take())?;
            if !changed {
                return Ok(json!({"keybindings":current,"changed":false}));
            }
            current
        } else {
            if !payload["keybindings"].is_array() {
                return Err(invalid());
            }
            payload["keybindings"].take()
        };
        let path = runtime_work_dir().join("keybindings.json");
        let payload = serde_json::to_vec_pretty(&keybindings).map_err(|error| {
            AppIpcError::new(
                "keybindings_write_failed",
                format!("Failed to serialize keybindings: {error}"),
            )
        })?;
        crate::runtime_work::store::atomic_write_file(&path, &payload).map_err(|error| {
            AppIpcError::new(
                "keybindings_write_failed",
                format!("Failed to write {}: {error}", path.display()),
            )
        })?;
        let mut result = json!({"keybindings":keybindings});
        if partial {
            result["changed"] = json!(true);
        }
        Ok(result)
    }
}

// A null entry resets to the platform default. An explicit null key disables it.
fn merge_overrides(current: &mut Value, patch: Value) -> Result<bool, AppIpcError> {
    let invalid = || AppIpcError::new("invalid_request", "Invalid shortcut override");
    let Value::Object(mut pending) = patch else {
        return Err(invalid());
    };
    let items = current.as_array_mut().ok_or_else(invalid)?;
    let mut changed = false;
    items.retain(|item| {
        let Some(command) = item["command"].as_str() else {
            return true;
        };
        let Some(change) = pending.get(command) else {
            return true;
        };
        if change.get("key").is_some() && change.get("key") == item.get("key") {
            pending.remove(command);
            return true;
        }
        changed = true;
        false
    });
    for (command, change) in pending {
        if change.is_null() {
            continue;
        }
        let key = change
            .get("key")
            .filter(|key| key.is_string() || key.is_null())
            .ok_or_else(invalid)?;
        items.push(json!({"command":command,"key":key}));
        changed = true;
    }
    Ok(changed)
}
