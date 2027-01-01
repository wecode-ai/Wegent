// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn project_directory_browsing_stays_confined_to_home_and_returns_only_directories() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let outside = root.path().join("outside");
    let projects = home.join("github");
    let nested = projects.join("alpha");
    let hidden = home.join(".secret");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&hidden).unwrap();
    fs::write(home.join("notes.txt"), "hello").unwrap();

    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, home.join("escape-link")).unwrap();

    let home_listing = browse_directories(Some(&home), None, false, DirectoryScope::Home).unwrap();
    assert_eq!(home_listing["parentPath"], Value::Null);
    let names: Vec<&str> = home_listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["name"].as_str())
        .collect();
    assert_eq!(names, vec!["github"]);
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let invalid = std::ffi::OsStr::from_bytes(&[0xff]);
        assert!(project_directory_path(&home.join(invalid)).is_none());
        assert!(project_directory_path(&home.join("�")).is_some());
        for ambiguous in ["github ", "github\\"] {
            fs::create_dir(home.join(ambiguous)).unwrap();
        }
        let listing = browse_directories(Some(&home), None, false, DirectoryScope::Home).unwrap();
        assert_eq!(listing["entries"], home_listing["entries"]);
        assert_eq!(listing["truncated"], true);
    }

    let sub_listing = browse_directories(
        Some(&home),
        Some(projects.to_str().unwrap()),
        false,
        DirectoryScope::Home,
    )
    .unwrap();
    let expected_home =
        crate::path_compat::strip_windows_verbatim_prefix(&fs::canonicalize(&home).unwrap())
            .to_string_lossy()
            .into_owned();
    assert_eq!(sub_listing["parentPath"].as_str().unwrap(), expected_home);
    assert!(!sub_listing["homePath"]
        .as_str()
        .unwrap()
        .starts_with(r"\\?\"));
    assert!(!sub_listing["path"].as_str().unwrap().starts_with(r"\\?\"));
    let sub_names: Vec<&str> = sub_listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["name"].as_str())
        .collect();
    assert_eq!(sub_names, vec!["alpha"]);

    assert!(browse_directories(
        Some(&home),
        Some(outside.to_str().unwrap()),
        false,
        DirectoryScope::Home
    )
    .is_err());
    #[cfg(unix)]
    assert!(browse_directories(
        Some(&home),
        Some(home.join("escape-link").to_str().unwrap()),
        false,
        DirectoryScope::Home
    )
    .is_err());
    assert!(browse_directories(
        Some(&home),
        Some("relative/path"),
        false,
        DirectoryScope::Home
    )
    .is_err());
}

#[test]
fn project_directory_rpc_browses_device_roots_without_granting_file_access() {
    crate::test_env::run_with_executor_home(async {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let home = base.join("home");
        let volume = base.join("Volumes").join("External Drive");
        fs::create_dir(&home).unwrap();
        fs::create_dir_all(volume.join("project")).unwrap();
        fs::create_dir(volume.join(".hidden")).unwrap();
        fs::write(volume.join("notes.txt"), "private").unwrap();
        let _home = crate::test_env::ScalarEnv::set("HOME", home.as_os_str());
        let handler = RuntimeWorkRpcHandler::new("device-1", "unused");
        let browse = |params: Value| {
            handler.handle_runtime_rpc(json!({
                "method":"runtime.projects.browse_directories",
                "payload":params,
            }))
        };
        let path = project_directory_path(&volume).unwrap();
        let parent = project_directory_path(&base).unwrap();
        let initial = browse(json!({"scope":"filesystem"})).await.unwrap();
        assert_eq!(initial["path"], project_directory_path(&home).unwrap());
        assert_eq!(initial["parentPath"], parent);
        let root_path = project_directory_path(base.ancestors().last().unwrap()).unwrap();
        assert!(initial["rootPaths"]
            .as_array()
            .unwrap()
            .contains(&json!(root_path)));
        let root = browse(json!({"scope":"filesystem","path":root_path}))
            .await
            .unwrap();
        assert_eq!(root["path"], root_path);
        assert_eq!(root["parentPath"], Value::Null);
        let listing = browse(json!({"scope":"filesystem","path":path}))
            .await
            .unwrap();
        assert_eq!(
            listing["entries"],
            json!([{
                "name": "project", "path": project_directory_path(&volume.join("project")).unwrap()
            }])
        );
        assert_eq!(
            listing["parentPath"],
            project_directory_path(volume.parent().unwrap()).unwrap()
        );
        let hidden = browse(json!({"scope":"filesystem","path":path,"showHidden":true}))
            .await
            .unwrap();
        assert_eq!(hidden["entries"][0]["name"], ".hidden");
        assert_eq!(hidden["entries"].as_array().unwrap().len(), 2);
        assert_eq!(
            browse(json!({"path":path})).await.unwrap_err().code,
            "workspace_access_denied"
        );
        for invalid in [json!("unknown"), json!(true), Value::Null] {
            assert_eq!(
                browse(json!({"scope":invalid,"path":path}))
                    .await
                    .unwrap_err()
                    .code,
                "bad_request"
            );
        }
        for invalid in [json!("relative"), json!(" "), json!(false)] {
            assert_eq!(
                browse(json!({"scope":"filesystem","path":invalid}))
                    .await
                    .unwrap_err()
                    .code,
                "bad_request"
            );
        }
        for unavailable in ["notes.txt", "missing"] {
            let file = project_directory_path(&volume.join(unavailable)).unwrap();
            assert_eq!(
                browse(json!({"scope":"filesystem","path":file}))
                    .await
                    .unwrap_err()
                    .code,
                "invalid_workspace_path"
            );
        }
        let denied = handler.handle_runtime_rpc(json!({
            "method":"runtime.workspace.read",
            "payload":{"root":path, "path":path, "commandKey":"workspace_read_text_file","args":["notes.txt"]},
        })).await.unwrap_err();
        assert_eq!(denied.code, "workspace_access_denied");

        fs::rename(&home, base.join("disconnected")).unwrap();
        assert_eq!(
            browse(json!({})).await.unwrap_err().code,
            "invalid_workspace_path"
        );
        let locations = browse(json!({"scope":"filesystem"})).await.unwrap();
        assert_eq!(locations["homeError"]["code"], "invalid_workspace_path");
        assert_eq!(locations["path"], Value::Null);
        assert_eq!(locations["rootPaths"], initial["rootPaths"]);
        let external = browse(json!({"scope":"filesystem","path":path}))
            .await
            .unwrap();
        assert_eq!(external["homePath"], Value::Null);
        assert_eq!(external["entries"], listing["entries"]);
        assert_eq!(
            browse(json!({"path":path})).await.unwrap_err().code,
            "invalid_workspace_path"
        );
    });
}
