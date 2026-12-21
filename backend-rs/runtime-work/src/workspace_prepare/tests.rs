// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
#[test]
fn endpoints_registered_once() {
    for (path, mask) in [
        ("/api/devices/:device_id/runtime-settings", 1 << 1),
        ("/api/runtime-work/device-workspaces/prepare", 1 << 5),
    ] {
        assert_eq!(
            crate::registered_routes()
                .iter()
                .filter(|(p, m)| *p == path && *m & mask != 0)
                .count(),
            1
        );
    }
}

#[test]
fn request_accepts_both_aliases_and_rejects_invalid_fields() {
    let mut raw =
        json!({"project_id":"3","deviceId":"d","workspace_path":"/demo","action":"select"});
    let request = Request::parse(&raw).unwrap();
    assert_eq!(request.project, 3);
    assert!(!request.create);
    for (key, v) in [
        ("deviceId", json!("")),
        ("action", json!("delete")),
        ("workspace_path", Value::Null),
        ("project_id", json!(0)),
    ] {
        let old = raw[key].take();
        raw[key] = v;
        assert_eq!(
            Request::parse(&raw).err().unwrap().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        raw[key] = old;
    }
}

#[test]
fn plain_directory_decisions() {
    let missing = json!({"exists":false});
    assert_eq!(plan(&missing, true, None).unwrap(), Action::Mkdir);
    assert_eq!(
        plan(&missing, false, None).unwrap_err().status(),
        StatusCode::NOT_FOUND
    );
    let mut directory = json!({"exists":true,"isDirectory":true});
    assert_eq!(plan(&directory, false, None).unwrap(), Action::Select);
    assert_eq!(
        plan(&directory, true, None).unwrap_err().status(),
        StatusCode::CONFLICT
    );
    directory["isEmpty"] = json!(true);
    assert_eq!(plan(&directory, true, None).unwrap(), Action::ExistingEmpty);
    assert_eq!(
        plan(&json!({"exists":true}), false, None)
            .unwrap_err()
            .status(),
        StatusCode::BAD_REQUEST
    );
}

#[test]
fn git_requires_matching_remote_for_existing_content() {
    let repo = Some("https://example.org/group/repo.git");
    let mut status = folder_status(&json!(r#"{"exists":true,"isDirectory":true}"#)).unwrap();
    assert_eq!(
        plan(&status, false, repo).unwrap_err().status(),
        StatusCode::CONFLICT
    );
    status["isGitRepo"] = json!(true);
    status["remoteUrl"] = json!("git@example.org:Group/REPO");
    assert_eq!(plan(&status, true, repo).unwrap(), Action::Reuse);
    status["remoteUrl"] = json!("git@example.org:other/repo");
    assert_eq!(
        plan(&status, false, repo).unwrap_err().status(),
        StatusCode::CONFLICT
    );
    status["isEmpty"] = json!(true);
    assert_eq!(plan(&status, false, repo).unwrap(), Action::Clone);
    assert!(folder_status(&json!("invalid")).is_err());
}

#[test]
fn project_configuration_controls_git_and_branch_defaults() {
    let mut config = json!({"git":{"url":"https://example.org/x"}});
    assert_eq!(workspace_repository(&config).unwrap(), None);
    config["mode"] = json!("workspace");
    assert_eq!(
        workspace_repository(&config).unwrap(),
        Some("https://example.org/x")
    );
    assert_eq!(git_branch(&config["git"]), Some("main"));
    config["git"]["branch"] = Value::Null;
    assert_eq!(git_branch(&config["git"]), None);
    config["workspace"] = json!({"source":"local_path","localPath":"/x"});
    config["device_id"] = json!("d");
    assert!(workspace_repository(&config).is_err());
    config["git"] = Value::Null;
    assert_eq!(workspace_repository(&config).unwrap(), None);
}
