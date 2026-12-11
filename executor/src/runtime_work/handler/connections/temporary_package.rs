//! Freeze a workspace package on the device that owns its conversation.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::{
    local::{app_ipc::AppIpcError, plugin_import::PluginAccountScope},
    services::workbench::{
        archive_hash, publish_plugin_archive, verify_published_package, PackageKind,
    },
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalRequest {
    id: String,
    owner: PluginAccountScope,
    task_id: String,
    scope: String,
    name: String,
    version: String,
    sha256: String,
}

pub(super) fn stage(
    root: &Path,
    source: &Path,
    owner: PluginAccountScope,
    task_id: &str,
    scope: &str,
) -> Result<Value, AppIpcError> {
    let invalid = |message: String| AppIpcError::new("invalid_connection_package", message);
    let bytes = crate::plugin_workspace_cli::package_plugin(source).map_err(invalid)?;
    let hash = archive_hash(&bytes);
    let published = publish_plugin_archive(root, &bytes, Some(&hash)).map_err(invalid)?;
    let manifest = fs::read(published.path.join("package.json"))
        .map_err(|_| invalid("Connection package must contain package.json".to_owned()))?;
    let manifest: Value =
        serde_json::from_slice(&manifest).map_err(|error| invalid(error.to_string()))?;
    let field = |key: &str| {
        manifest[key]
            .as_str()
            .filter(|value| !value.trim().is_empty() && value.len() <= 128)
            .map(str::to_owned)
            .ok_or_else(|| invalid(format!("Connection package needs a valid {key}")))
    };
    if manifest["wework"]["connections"]["apiVersion"] != 1 {
        return Err(invalid(
            "Connection package must declare wework.connections".to_owned(),
        ));
    }
    let request = ApprovalRequest {
        id: uuid::Uuid::new_v4().to_string(),
        owner,
        task_id: task_id.to_owned(),
        scope: scope.to_owned(),
        name: field("name")?,
        version: field("version")?,
        sha256: hash["sha256:".len()..].to_owned(),
    };
    save_request(root, &request)?;
    Ok(request.preview())
}

impl ApprovalRequest {
    fn preview(&self) -> Value {
        json!({"providerIds":[],"status":"approval_required","approvalId":self.id,"name":self.name,
            "version":self.version,"sha256":self.sha256,"scope":self.scope})
    }
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "connection_approval_unavailable",
        "Connection approval is unavailable",
    )
}

fn approved_dir(root: &Path, owner: &PluginAccountScope, scope: &str) -> PathBuf {
    let key = Sha256::digest(serde_json::to_vec(&(owner, scope)).expect("scope serializes"));
    root.join("approved").join(format!("{key:x}"))
}

fn pending_dir(root: &Path, owner: &PluginAccountScope, task_id: &str) -> PathBuf {
    let key = Sha256::digest(serde_json::to_vec(&(owner, task_id)).expect("scope serializes"));
    root.join("pending").join(format!("{key:x}"))
}

pub(super) fn pending(
    root: &Path,
    owner: &PluginAccountScope,
    task_id: &str,
) -> Result<Value, AppIpcError> {
    let entries = match fs::read_dir(pending_dir(root, owner, task_id)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"items":[]}))
        }
        Err(_) => return Err(unavailable()),
    };
    let requests = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let request: ApprovalRequest =
                serde_json::from_slice(&fs::read(entry.path()).ok()?).ok()?;
            (request.owner == *owner && request.task_id == task_id).then(|| request.preview())
        })
        .collect::<Vec<_>>();
    Ok(json!({"items":requests}))
}

pub(super) fn resolve(
    root: &Path,
    owner: &PluginAccountScope,
    task_id: &str,
    payload: &Value,
) -> Result<(String, Value), AppIpcError> {
    let id = payload["approvalId"]
        .as_str()
        .and_then(|value| uuid::Uuid::parse_str(value).ok())
        .ok_or_else(unavailable)?;
    let path = pending_dir(root, owner, task_id).join(format!("{id}.json"));
    let request: ApprovalRequest =
        serde_json::from_slice(&fs::read(&path).map_err(|_| unavailable())?)
            .map_err(|_| unavailable())?;
    if request.owner != *owner || request.task_id != task_id {
        return Err(unavailable());
    }
    if payload["sha256"].as_str() != Some(&request.sha256)
        || payload["version"].as_str() != Some(&request.version)
        || payload["scope"].as_str() != Some(&request.scope)
    {
        return Err(unavailable());
    }
    match payload["approved"].as_bool() {
        Some(false) => {
            fs::remove_file(path).map_err(|_| unavailable())?;
            Ok((request.scope, json!({"status":"rejected"})))
        }
        Some(true) => {
            verified_root(root, &request)?;
            let directory = approved_dir(root, owner, &request.scope);
            fs::create_dir_all(&directory).map_err(|_| unavailable())?;
            fs::rename(path, directory.join(format!("{}.json", request.sha256)))
                .map_err(|_| unavailable())?;
            Ok((
                request.scope,
                json!({"status":"approved","sha256":request.sha256}),
            ))
        }
        None => Err(unavailable()),
    }
}

fn verified_root(root: &Path, request: &ApprovalRequest) -> Result<PathBuf, AppIpcError> {
    let package = verify_published_package(root, PackageKind::Plugin, &request.sha256)
        .map_err(|_| unavailable())?;
    let manifest: Value = serde_json::from_slice(
        &fs::read(package.path.join("package.json")).map_err(|_| unavailable())?,
    )
    .map_err(|_| unavailable())?;
    if manifest["name"] != request.name || manifest["version"] != request.version {
        return Err(unavailable());
    }
    Ok(package.path)
}

pub(super) fn approved(
    root: &Path,
    owner: &PluginAccountScope,
    payload: &Value,
) -> Result<Value, AppIpcError> {
    let scope = payload["scope"].as_str().ok_or_else(unavailable)?;
    let directory = approved_dir(root, owner, scope);
    if payload["action"] == "list" {
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!([])),
            Err(_) => return Err(unavailable()),
        };
        return Ok(json!(entries
            .filter_map(Result::ok)
            .filter_map(|entry| {
                entry
                    .file_name()
                    .to_str()?
                    .strip_suffix(".json")
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>()));
    }
    let digest = payload["sha256"]
        .as_str()
        .filter(|digest| digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(unavailable)?;
    let path = directory.join(format!("{digest}.json"));
    let request: ApprovalRequest =
        serde_json::from_slice(&fs::read(&path).map_err(|_| unavailable())?)
            .map_err(|_| unavailable())?;
    if request.owner != *owner || request.scope != scope || request.sha256 != digest {
        return Err(unavailable());
    }
    match payload["action"].as_str() {
        Some("restore") => Ok(json!({"root":verified_root(root, &request)?, "sha256":digest})),
        Some("revoke") => {
            fs::remove_file(path).map_err(|_| unavailable())?;
            Ok(json!({"revoked":true}))
        }
        _ => Err(unavailable()),
    }
}

fn save_request(root: &Path, request: &ApprovalRequest) -> Result<(), AppIpcError> {
    let error = || {
        AppIpcError::new(
            "connection_package_unavailable",
            "Could not save the pending approval",
        )
    };
    let directory = pending_dir(root, &request.owner, &request.task_id);
    fs::create_dir_all(&directory).map_err(|_| error())?;
    let mut file = tempfile::NamedTempFile::new_in(&directory).map_err(|_| error())?;
    serde_json::to_writer(file.as_file_mut(), request).map_err(|_| error())?;
    file.as_file().sync_all().map_err(|_| error())?;
    file.persist_noclobber(directory.join(format!("{}.json", request.id)))
        .map_err(|_| error())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_confirmation_is_bound_to_the_frozen_package_and_conversation() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let store = temp.path().join("store");
        fs::create_dir(&source).unwrap();
        fs::write(
            source.join("package.json"),
            br#"{"name":"@example/poll","version":"1.2.3","main":"index.js","wework":{"connections":{"apiVersion":1}}}"#,
        ).unwrap();
        fs::write(source.join("index.js"), "export const version = 1").unwrap();
        let owner = PluginAccountScope::new("https://example.test", 11).unwrap();
        let pending = stage(
            &store,
            &source,
            owner.clone(),
            "conversation",
            "assistant:11:@primary",
        )
        .unwrap();
        assert_eq!(pending["status"], "approval_required");
        assert_eq!(pending["providerIds"], json!([]));
        let id = pending["approvalId"].as_str().unwrap();
        let stored: ApprovalRequest = serde_json::from_slice(
            &fs::read(pending_dir(&store, &owner, "conversation").join(format!("{id}.json")))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stored.owner, owner);
        assert_eq!(stored.task_id, "conversation");
        assert_eq!(stored.scope, "assistant:11:@primary");
        assert_eq!(stored.version, "1.2.3");
        assert_eq!(pending["sha256"], stored.sha256);

        fs::write(source.join("index.js"), "export const version = 2").unwrap();
        let bundle = verify_published_package(&store, PackageKind::Plugin, &stored.sha256).unwrap();
        assert_eq!(
            fs::read_to_string(bundle.path.join("index.js")).unwrap(),
            "export const version = 1"
        );
        let list = json!({"action":"list","scope":stored.scope});
        assert_eq!(approved(&store, &owner, &list).unwrap(), json!([]));
        let other = PluginAccountScope::new("https://example.test", 12).unwrap();
        assert_eq!(
            super::pending(&store, &other, "conversation").unwrap(),
            json!({"items":[]})
        );
        assert_eq!(
            super::pending(&store, &owner, "other-task").unwrap(),
            json!({"items":[]})
        );
        assert_eq!(
            super::pending(&store, &owner, "conversation").unwrap(),
            json!({"items":[pending]})
        );

        let mut decision = pending.clone();
        decision["approved"] = json!(true);
        assert!(resolve(&store, &other, "conversation", &decision).is_err());
        assert!(resolve(&store, &owner, "other-task", &decision).is_err());
        for (key, value) in [
            ("scope", "task:other"),
            ("version", "2.0.0"),
            ("sha256", "wrong"),
        ] {
            let mut mismatch = decision.clone();
            mismatch[key] = json!(value);
            assert!(resolve(&store, &owner, "conversation", &mismatch).is_err());
        }
        assert_eq!(approved(&store, &owner, &list).unwrap(), json!([]));
        assert_eq!(
            resolve(&store, &owner, "conversation", &decision)
                .unwrap()
                .1["status"],
            "approved"
        );
        assert!(resolve(&store, &owner, "conversation", &decision).is_err());
        let mut restore = json!({"action":"restore","scope":stored.scope,"sha256":stored.sha256});
        assert_eq!(
            approved(&store, &owner, &restore).unwrap()["root"],
            json!(bundle.path)
        );
        assert!(approved(&store, &other, &restore).is_err());
        restore["scope"] = json!("task:other");
        assert!(approved(&store, &owner, &restore).is_err());
        restore["scope"] = json!(stored.scope);
        fs::write(bundle.path.join("index.js"), "modified frozen payload").unwrap();
        assert!(approved(&store, &owner, &restore).is_err());
        restore["action"] = json!("revoke");
        assert_eq!(
            approved(&store, &owner, &restore).unwrap(),
            json!({"revoked":true})
        );
        assert_eq!(approved(&store, &owner, &list).unwrap(), json!([]));
    }
}
