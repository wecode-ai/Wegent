// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::{response::RuntimeTaskLink, store::RuntimeWorkStore};
use crate::test_env::ScalarEnv;
use serde_json::json;

#[test]
fn task_attachment_chunk_reads_only_verified_non_archived_recorded_files() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let _home = ScalarEnv::set("HOME", root.path().to_str().unwrap());
        let _workspace = ScalarEnv::set(
            "WORKSPACE_ROOT",
            root.path().join("storage").to_str().unwrap(),
        );
        let workspace = root.path().join("workspace");
        let workspace_attachments = workspace.join(".wegent/attachments/1");
        let draft_dir = root
            .path()
            .join(".wegent-executor/workspace/attachments/draft/1");
        let secret_dir = root.path().join("private");
        fs::create_dir_all(&workspace_attachments).unwrap();
        fs::create_dir_all(&draft_dir).unwrap();
        fs::create_dir_all(&secret_dir).unwrap();

        let image_path = workspace_attachments.join("image.png");
        let second_path = workspace_attachments.join("second.png");
        let draft_image_path = draft_dir.join("draft.png");
        let secret_path = secret_dir.join("secret.txt");
        fs::write(&image_path, b"PNGDATA").unwrap();
        fs::write(&second_path, b"SECOND").unwrap();
        fs::write(&draft_image_path, b"DRAFTIMG").unwrap();
        fs::write(&secret_path, b"TOP_SECRET").unwrap();

        #[cfg(unix)]
        let symlink_path = workspace_attachments.join("link.png");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret_path, &symlink_path).unwrap();
        #[cfg(unix)]
        let parent_escape_dir = workspace_attachments.join("escape-dir");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret_dir, &parent_escape_dir).unwrap();

        let mut handler = RuntimeWorkRpcHandler::new("device-1", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("task-index.json"));

        let mut task = RuntimeTaskLink::new_pending(
            "task-1".to_owned(),
            workspace.display().to_string(),
            "Task 1".to_owned(),
        );
        let mut attachments = vec![
            json!({"id": -1005, "filename": "draft.png", "local_path": draft_image_path}),
            json!({
                "id": -1001,
                "filename": "image.png",
                "local_path": image_path.to_string_lossy(),
            }),
            json!({
                "id": -1,
                "filename": "image.png",
                "local_path": image_path.to_string_lossy(),
            }),
            json!({
                "id": -1,
                "filename": "second.png",
                "local_path": second_path.to_string_lossy(),
            }),
            // Simulated injected out-of-root path recorded directly in runtime_handle.
            json!({
                "id": -1003,
                "filename": "secret.txt",
                "local_path": secret_path.to_string_lossy(),
            }),
        ];
        #[cfg(unix)]
        attachments.push(json!({
            "id": -1002,
            "filename": "link.png",
            "local_path": symlink_path.to_string_lossy(),
        }));
        #[cfg(unix)]
        attachments.push(json!({
            "id": -1004,
            "filename": "secret.txt",
            "local_path": parent_escape_dir.join("secret.txt").to_string_lossy(),
        }));
        task.runtime_handle = json!({
            "userMessagePresentations": [{
                "clientUserMessageId": "msg-1",
                "attachments": attachments,
            }]
        });
        handler.store.upsert_task(task);

        let mut archived = RuntimeTaskLink::new_pending(
            "task-archived".to_owned(),
            workspace.display().to_string(),
            "Archived".to_owned(),
        );
        archived.status = "archived".to_owned();
        archived.runtime_handle = json!({
            "userMessagePresentations": [{
                "clientUserMessageId": "msg-2",
                "attachments": [{
                    "id": -2001,
                    "filename": "image.png",
                    "local_path": image_path.to_string_lossy(),
                }]
            }]
        });
        handler.store.upsert_task(archived);

        // Allowed: recorded attachment inside the task workspace returns bytes and redacts host path.
        let ok = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1001,
                "args": ["0"],
            }))
            .await
            .unwrap();
        assert_eq!(ok["success"], true);
        assert_eq!(ok["stdout"]["name"], "image.png");
        assert_eq!(ok["stdout"]["path"], "image.png");
        assert_eq!(ok["stdout"]["size"], 7);
        assert_eq!(ok["stdout"]["eof"], true);

        // Allowed: file inside an explicit managed attachment root passes root confinement.
        let managed_ok = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1005,
                "args": ["0"],
            }))
            .await
            .unwrap();
        assert_eq!(managed_ok["stdout"]["path"], "draft.png");
        assert_eq!(managed_ok["stdout"]["size"], 8);

        // Disambiguating duplicate synthetic IDs requires exact path hint.
        let ambiguous = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1,
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(ambiguous.code, "workspace_access_denied");

        let disambiguated = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1,
                "attachmentPath": second_path.to_string_lossy(),
                "args": ["0"],
            }))
            .await
            .unwrap();
        assert_eq!(disambiguated["stdout"]["name"], "second.png");
        assert_eq!(disambiguated["stdout"]["size"], 6);

        // Rejected: arbitrary unrecorded file outside workspace.
        let unrecorded = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentPath": secret_path.to_string_lossy(),
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(unrecorded.code, "workspace_access_denied");

        // Rejected: even if an out-of-root path is recorded in runtime_handle, confinement blocks it.
        let injected = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1003,
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(injected.code, "workspace_access_denied");

        // Rejected: archived task cannot expose local attachments.
        let archived_err = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-archived",
                "attachmentId": -2001,
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(archived_err.code, "workspace_access_denied");

        // Rejected: symlinked attachment target and symlinked parent directory escaping root are blocked.
        #[cfg(unix)]
        {
            let symlink_err = handler
                .read_workspace(json!({
                    "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                    "taskId": "task-1",
                    "attachmentId": -1002,
                    "args": ["0"],
                }))
                .await
                .unwrap_err();
            assert_eq!(symlink_err.code, "workspace_access_denied");

            let parent_escape_err = handler
                .read_workspace(json!({
                    "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                    "taskId": "task-1",
                    "attachmentId": -1004,
                    "args": ["0"],
                }))
                .await
                .unwrap_err();
            assert_eq!(parent_escape_err.code, "workspace_access_denied");
        }

        let continuation = json!({
            "commandKey": TASK_ATTACHMENT_READ_COMMAND, "taskId": "task-1",
            "attachmentId": -1001, "args": ["2"],
        });
        assert_eq!(
            handler.read_workspace(continuation.clone()).await.unwrap()["stdout"]["offset"],
            2
        );
        for path in [&second_path, &image_path, &second_path] {
            handler
                .store
                .update_task_without_snapshot_with_transcript("task-1", |link| {
                    link.runtime_handle = json!({"messages": [{"attachments": [
                        {"id": -1001, "localPreviewUrl": path},
                        {"id": -1001, "local_path": path},
                    ]}]});
                })
                .unwrap();
            let result = handler.read_workspace(continuation.clone()).await.unwrap();
            assert_eq!(
                result["stdout"]["name"],
                path.file_name().unwrap().to_str().unwrap()
            );
        }
        handler
            .store
            .update_task_without_snapshot_with_transcript("task-1", |link| {
                link.runtime_handle = json!({"messages": []});
            })
            .unwrap();
        assert_eq!(
            handler
                .read_workspace(continuation.clone())
                .await
                .unwrap_err()
                .code,
            "workspace_access_denied"
        );

        // The device store has a separate incremental write path. Exercise a cold multi-page
        // lookup, metadata changes, an appended attachment and replacement of the same row.
        let database = root.path().join("data/tasks.sqlite");
        handler.store =
            RuntimeWorkStore::open_device(root.path().join("device/index.json"), &database, true);
        assert!(database.is_file());
        let mut task = RuntimeTaskLink::new_pending(
            "task-1".into(),
            workspace.display().to_string(),
            "Task".into(),
        );
        task.runtime_handle = json!({"userMessagePresentations":(0..400).map(|i|json!({"clientUserMessageId":format!("row-{i}")})).collect::<Vec<_>>()});
        handler.store.try_upsert_task(task).unwrap();
        assert_eq!(
            handler
                .read_workspace(continuation.clone())
                .await
                .unwrap_err()
                .code,
            "workspace_access_denied"
        );
        for path in [&image_path, &second_path, &image_path] {
            handler.store.record_shell_message("task-1","",None,Some(json!({"clientUserMessageId":"image","attachments":[{"id":-1001,"local_path":path}]})),|_|{}).unwrap();
            handler
                .store
                .update_task_metadata("task-1", |task| {
                    task.interaction_status = Some("waiting".into())
                })
                .unwrap();
            let chunk = handler.read_workspace(continuation.clone()).await.unwrap();
            assert_eq!(
                chunk["stdout"]["name"],
                path.file_name().unwrap().to_str().unwrap()
            );
        }
    });
}

#[test]
fn task_attachment_chunk_limits_private_storage_to_the_recorded_task() {
    crate::test_env::run_with_executor_home(async {
        let root = tempfile::tempdir().unwrap();
        let storage = root.path().join("runtime-storage");
        let project = root.path().join("project");
        let _home = ScalarEnv::set("HOME", root.path().to_str().unwrap());
        let _workspace = ScalarEnv::set("WORKSPACE_ROOT", storage.to_str().unwrap());
        fs::create_dir(&project).unwrap();
        let task_id = "task:private";
        let save = |id, data| {
            let dir = crate::attachments::device_runtime_attachment_dir(id, "turn");
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join("test.png");
            fs::write(&path, data).unwrap();
            path
        };
        let image = save(task_id, b"first");
        let sibling = save("other", b"other");
        let mut handler = RuntimeWorkRpcHandler::new("device-1", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("task-index.json"));
        let mut task = RuntimeTaskLink::new_pending(
            task_id.into(),
            project.display().to_string(),
            "Task".into(),
        );
        task.runtime_handle = json!({"messages": [{"attachments": [
            {"id": -1, "local_path": image},
            {"id": -2, "local_path": sibling},
        ]}]});
        handler.store.upsert_task(task);

        let read = |id| {
            handler.handle_runtime_rpc(json!({
                "method": "runtime.workspace.read",
                "payload": {
                    "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                    "taskId": task_id,
                    "attachmentId": id,
                    "args": ["0"],
                }
            }))
        };
        let result = read(-1).await.unwrap();
        assert_eq!(result["stdout"]["path"], "test.png");
        assert_eq!(result["stdout"]["content_base64"], "Zmlyc3Q=");
        assert_eq!(read(-2).await.unwrap_err().code, "workspace_access_denied");

        #[cfg(unix)]
        {
            let own = device_runtime_attachment_task_dir(task_id);
            let other = device_runtime_attachment_task_dir("other");
            fs::rename(&own, own.with_file_name("original")).unwrap();
            std::os::unix::fs::symlink(other, own).unwrap();
            assert_eq!(read(-1).await.unwrap_err().code, "workspace_access_denied");
        }
    });
}
