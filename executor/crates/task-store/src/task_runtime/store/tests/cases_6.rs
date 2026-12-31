use super::*;

#[test]
fn cross_project_relations_preserve_scope_and_reject_cycles_through_archived_issues() {
    let (_directory, store) = store();
    let first = local_project(&store);
    let second = store
        .create_project(serde_json::from_value(json!({"name":"Other project"})).unwrap())
        .unwrap();
    let create = |project: &str, parent: Option<&str>| {
        store
            .create_task(
                project,
                serde_json::from_value(json!({"title":"Issue","parent_id":parent})).unwrap(),
            )
            .unwrap()
    };
    let root = create(&first.id, None);
    let middle = create(&second.id, Some(&root.id));
    let owner = || {
        sqlite_budget::check(&store, "resolve task owner", 1, 0, || {
            store.task_project_id(&middle.id)
        })
    };
    assert_eq!(owner().unwrap(), second.id);
    let leaf = create(&first.id, None);
    let link = |task: &LoopItem, parent: Option<&str>| {
        store.update_task(
            task.cloud_project_id.as_deref().unwrap(),
            &task.id,
            serde_json::from_value(json!({"version":task.version,"parent_id":parent})).unwrap(),
        )
    };
    let leaf = link(&leaf, Some(&middle.id)).unwrap();
    let related = |task: &LoopItem| {
        sqlite_budget::check(&store, "related issues", 1, 0, || {
            store
                .related_issues(task.cloud_project_id.as_deref().unwrap(), &task.id)
                .unwrap()
        })
    };
    assert_eq!(
        related(&root)[0]["project_name"],
        second.name.as_deref().unwrap()
    );
    assert_eq!(related(&middle).as_array().unwrap().len(), 2);
    let parent = &related(&leaf)[0];
    assert_eq!(parent["id"], middle.id);
    assert_eq!(parent["parent_id"], Value::Null);
    assert!(parent.get("description").is_none());
    assert!(store.get_task(&first.id, &middle.id).is_err());
    assert!(store.require_scoped_parent(&first.id, &middle.id).is_err());
    store.require_scoped_parent(&second.id, &middle.id).unwrap();
    assert!(link(&root, Some(&leaf.id)).is_err());

    store.archive_task(&second.id, &middle.id).unwrap();
    assert_eq!(owner().unwrap(), second.id);
    assert_eq!(related(&root), json!([]));
    assert_eq!(related(&leaf), json!([]));
    assert!(link(&root, Some(&leaf.id)).is_err());
    store.restore_task(&second.id, &middle.id).unwrap();
    assert_eq!(related(&leaf)[0]["id"], middle.id);
    assert!(link(&leaf, None).unwrap().parent_id.is_none());
    assert_eq!(related(&middle).as_array().unwrap().len(), 1);
    store.archive_project(&second.id, second.version).unwrap();
    assert!(owner().is_err());
    assert_eq!(related(&root), json!([]));
    assert!(link(&root, Some(&middle.id)).is_err());
}

#[test]
fn tracks_additional_context_for_default_runtime_issues() {
    let (_directory, store) = store();
    let binding = store
        .ensure_default_work_item_binding(
            "local-device",
            "runtime-default-context",
            "Runtime title",
            "Runtime description",
        )
        .unwrap();
    let item_id = binding.loop_item_id.unwrap();
    let initial = store
        .get_task(DEFAULT_WORK_ITEM_PROJECT_ID, &item_id)
        .unwrap();

    let status_only = store
        .update_task(
            DEFAULT_WORK_ITEM_PROJECT_ID,
            &item_id,
            TaskUpdate {
                assignee_group_id: None,
                assignee_user_id: None,
                version: initial.version,
                status: Some("in_progress".to_owned()),
                ..TaskUpdate::default()
            },
        )
        .unwrap();
    assert_eq!(status_only.metadata["has_additional_context"], json!(false));

    let enriched = store
        .update_task(
            DEFAULT_WORK_ITEM_PROJECT_ID,
            &item_id,
            TaskUpdate {
                assignee_group_id: None,
                assignee_user_id: None,
                version: status_only.version,
                description: Some("Runtime description\n\nExtra Issue context".to_owned()),
                ..TaskUpdate::default()
            },
        )
        .unwrap();
    assert_eq!(enriched.metadata["has_additional_context"], json!(true));

    let reverted = store
        .update_task(
            DEFAULT_WORK_ITEM_PROJECT_ID,
            &item_id,
            TaskUpdate {
                assignee_group_id: None,
                assignee_user_id: None,
                version: enriched.version,
                description: Some("Runtime description".to_owned()),
                ..TaskUpdate::default()
            },
        )
        .unwrap();
    assert_eq!(reverted.metadata["has_additional_context"], json!(false));

    let attachment = store
        .add_task_attachment(
            DEFAULT_WORK_ITEM_PROJECT_ID,
            &item_id,
            true,
            crate::task_runtime::BinaryInput {
                display_name: "context.txt".to_owned(),
                content_type: Some("text/plain".to_owned()),
                base64: "Y29udGV4dA==".to_owned(),
            },
        )
        .unwrap();
    assert_eq!(
        store
            .get_task(DEFAULT_WORK_ITEM_PROJECT_ID, &item_id)
            .unwrap()
            .metadata["has_additional_context"],
        json!(true)
    );

    store.delete_task_attachment(&attachment.id).unwrap();
    assert_eq!(
        store
            .get_task(DEFAULT_WORK_ITEM_PROJECT_ID, &item_id)
            .unwrap()
            .metadata["has_additional_context"],
        json!(false)
    );

    store
        .create_comment(&LocalCommentCreate {
            project_id: DEFAULT_WORK_ITEM_PROJECT_ID.to_owned(),
            task_id: item_id.clone(),
            client_message_id: None,
            sender_type: "user".to_owned(),
            sender_id: "user-1".to_owned(),
            sender_name: "User".to_owned(),
            content: "Use the attached acceptance criteria".to_owned(),
            metadata: json!({}),
            reply_to_message_id: None,
        })
        .unwrap();
    assert_eq!(
        store
            .get_task(DEFAULT_WORK_ITEM_PROJECT_ID, &item_id)
            .unwrap()
            .metadata["has_additional_context"],
        json!(true)
    );

    let parent_binding = store
        .ensure_default_work_item_binding(
            "local-device",
            "runtime-default-parent",
            "Parent runtime title",
            "Parent runtime description",
        )
        .unwrap();
    let parent_id = parent_binding.loop_item_id.unwrap();
    let child = store
        .create_task(
            DEFAULT_WORK_ITEM_PROJECT_ID,
            TaskCreate {
                title: "Temporary child context".to_owned(),
                status: "completed".to_owned(),
                parent_id: Some(parent_id.clone()),
                ..task_input()
            },
        )
        .unwrap();
    assert_eq!(
        store
            .get_task(DEFAULT_WORK_ITEM_PROJECT_ID, &parent_id)
            .unwrap()
            .metadata["has_additional_context"],
        json!(true)
    );

    store
        .archive_task(DEFAULT_WORK_ITEM_PROJECT_ID, &child.id)
        .unwrap();
    assert_eq!(
        store
            .get_task(DEFAULT_WORK_ITEM_PROJECT_ID, &parent_id)
            .unwrap()
            .metadata["has_additional_context"],
        json!(false)
    );

    let restored = store
        .restore_task(DEFAULT_WORK_ITEM_PROJECT_ID, &child.id)
        .unwrap();
    assert_eq!(
        restored
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        vec![child.id.as_str()]
    );
    assert_eq!(
        store
            .get_task(DEFAULT_WORK_ITEM_PROJECT_ID, &parent_id)
            .unwrap()
            .metadata["has_additional_context"],
        json!(true)
    );
}

#[test]
fn lists_task_bindings_for_multiple_items_in_one_query() {
    let (_directory, store) = store();
    let project = local_project(&store);
    let first = store
        .create_task(
            &project.id,
            TaskCreate {
                title: "First bound task".to_owned(),
                ..task_input()
            },
        )
        .unwrap();
    let second = store
        .create_task(
            &project.id,
            TaskCreate {
                title: "Second bound task".to_owned(),
                ..task_input()
            },
        )
        .unwrap();
    for (item, runtime_task_id) in [(&first, "runtime-1"), (&second, "runtime-2")] {
        store
            .bind_task(
                &project.id,
                Some(&item.id),
                None,
                RuntimeTaskAddress {
                    device_id: "local-device".to_owned(),
                    task_id: runtime_task_id.to_owned(),
                    task_title: item.title.clone(),
                    backend_task_id: None,
                    model_selection: None,
                    execution_context: None,
                    workflow_node_id: None,
                },
                None,
            )
            .unwrap();
    }

    let bindings = store
        .list_task_bindings_batch(&[
            first.id.clone(),
            second.id.clone(),
            first.id.clone(),
            String::new(),
        ])
        .unwrap();
    let task_ids = bindings
        .iter()
        .map(|binding| binding.task_id.as_str())
        .collect::<HashSet<_>>();

    assert_eq!(bindings.len(), 2);
    assert_eq!(task_ids, HashSet::from(["runtime-1", "runtime-2"]));
    assert!(store.list_task_bindings_batch(&[]).unwrap().is_empty());
}

#[test]
fn unlink_keeps_other_issues_without_reselecting_or_reverting_status() {
    let (_directory, store) = store();
    let project = local_project(&store);
    let create = |title: &str, status: &str| {
        store
            .create_task(
                &project.id,
                TaskCreate {
                    title: title.into(),
                    status: status.into(),
                    ..task_input()
                },
            )
            .unwrap()
            .id
    };
    let first = create("First", "in_review");
    let second = create("Second", "pending");
    let manual = create("Manual", "in_progress");
    let address: RuntimeTaskAddress =
        serde_json::from_value(json!({"deviceId":"local-device","taskId":"task"})).unwrap();
    let bind = |item: &str| {
        store
            .bind_task(&project.id, Some(item), None, address.clone(), None)
            .unwrap()
            .id
    };
    let status = |item: &str| store.get_task(&project.id, item).unwrap().status.unwrap();
    let observe = |at| {
        store
            .project_bound_task_status("local-device", "task", "running", at)
            .unwrap()
    };
    let drain = || {
        let due = store
            .due_binding_reconciliation("local-device", 0, false)
            .unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].0, "task");
        store
            .finish_binding_reconciliation("local-device", "task", &due[0].1, None)
            .unwrap();
    };
    let a = bind(&first);
    assert_eq!(observe(10), 1);
    assert_eq!(status(&first), "in_progress");
    let b = bind(&second);
    assert_eq!(status(&first), "in_progress");
    for i in 1..=2 {
        assert_eq!(observe(10 + i * 2), if i == 1 { 1 } else { 0 });
        assert_eq!(status(&first), "in_progress");
        drain();
        let updated = RuntimeTaskAddress {
            task_title: Some(format!("Title {i}")),
            backend_task_id: Some(i),
            model_selection: Some(json!({"model":"example"})),
            execution_context: Some(json!({"path":"workspace"})),
            ..address.clone()
        };
        let row = store
            .bind_task(&project.id, Some(&first), None, updated.clone(), None)
            .unwrap();
        assert_eq!(row.id, a);
        assert_eq!(row.task_title, updated.task_title);
        assert_eq!(row.backend_task_id, updated.backend_task_id);
        assert_eq!(row.model_selection, updated.model_selection);
        assert_eq!(row.execution_context, updated.execution_context);
        drain();
        assert_eq!(status(&second), "in_progress");
        assert_eq!(observe(11 + i * 2), 0);
        assert_eq!(bind(&second), b);
        assert_eq!(status(&first), "in_progress");
        assert_eq!(store.list_task_bindings(&first).unwrap().len(), 1);
        assert_eq!(store.list_task_bindings(&second).unwrap().len(), 1);
    }
    bind(&manual);
    assert_eq!(observe(20), 0);
    drain();
    assert!(store
        .unlink_issue("local-device", "task", &project.id, &manual)
        .unwrap());
    assert_eq!(status(&manual), "in_progress");
    assert!(matches!(
        store.find_user_task_binding("local-device", "task"),
        Err(TaskRuntimeError::TaskNotFound)
    ));
    assert_eq!(observe(30), 0);
    assert_eq!(bind(&second), b);
    drain();
    // Simulate the previous database layout with an existing journal trigger.
    store.connection().unwrap().execute_batch(
        "CREATE TABLE local_issue_progress(item_id TEXT PRIMARY KEY, previous_status TEXT NOT NULL, completed_at TEXT);
         INSERT INTO local_issue_progress SELECT id,'pending',NULL FROM loop_items WHERE status='in_progress';
         CREATE INDEX ix_current_task_link ON loop_items(task_id,device_id)
            WHERE resource_type='execution' AND unlinked_at IS NULL AND is_default IS NOT 0;
         CREATE TABLE runtime_work_changes(generation INTEGER PRIMARY KEY, task_ids BLOB NOT NULL, metadata_changed INTEGER NOT NULL);
         CREATE TRIGGER enqueue_current_binding_reconciliation AFTER INSERT ON runtime_work_changes
            BEGIN SELECT RAISE(ABORT,'stale binding trigger'); END;"
    ).unwrap();
    let reopened = LocalTaskStore::open(store.path()).unwrap();
    assert!(store_is_current(&reopened.connection().unwrap()).unwrap());
    reopened
        .connection()
        .unwrap()
        .execute(
            "INSERT INTO runtime_work_changes VALUES(1,?1,0)",
            [br#"["task"]"#.as_slice()],
        )
        .unwrap();
    drain();
    assert_eq!(
        reopened
            .unbind_task("local-device", "task", Some(&second))
            .unwrap(),
        None
    );
    assert_eq!(status(&second), "in_progress");
    assert_eq!(store.list_task_bindings(&first).unwrap()[0].id, a);
    assert!(store.list_task_bindings(&second).unwrap().is_empty());
    assert!(matches!(
        reopened.find_user_task_binding("local-device", "task"),
        Err(TaskRuntimeError::TaskNotFound)
    ));
    assert_eq!(bind(&first), a);
    drain();
    assert_eq!(observe(40), 0);
    let mut other = address.clone();
    other.task_id = "other".into();
    store
        .bind_task(&project.id, Some(&first), None, other, None)
        .unwrap();
    store
        .unbind_task("local-device", "task", Some(&first))
        .unwrap();
    assert_eq!(status(&first), "in_progress");
    store
        .unbind_task("local-device", "other", Some(&first))
        .unwrap();
    assert_eq!(status(&first), "in_progress");
}

#[test]
fn suspended_and_archived_issue_links_can_be_removed() {
    let (_directory, store) = store();
    let project = local_project(&store);
    let item = store
        .create_task(
            &project.id,
            TaskCreate {
                title: "First".into(),
                ..task_input()
            },
        )
        .unwrap();
    let bind = || {
        store
            .bind_task(
                &project.id,
                Some(&item.id),
                None,
                serde_json::from_value(json!({"deviceId":"device","taskId":"task"})).unwrap(),
                None,
            )
            .unwrap()
    };
    let link = bind();
    let other = store
        .create_task(
            &project.id,
            TaskCreate {
                title: "Other".into(),
                ..task_input()
            },
        )
        .unwrap();
    let second = store
        .bind_task(
            &project.id,
            Some(&other.id),
            None,
            serde_json::from_value(json!({"deviceId":"device","taskId":"task"})).unwrap(),
            None,
        )
        .unwrap();
    store
        .suspend_local_issue("device", "task", Some(&second.id))
        .unwrap();
    store.archive_task(&project.id, &other.id).unwrap();
    assert!(matches!(
        store.find_user_task_binding("device", "task"),
        Err(TaskRuntimeError::TaskNotFound)
    ));
    store.restore_task(&project.id, &other.id).unwrap();
    assert!(matches!(
        store.find_user_task_binding("device", "task"),
        Err(TaskRuntimeError::TaskNotFound)
    ));
    assert_eq!(bind().id, link.id);
    store
        .unbind_task("device", "task", Some(&other.id))
        .unwrap();
    assert!(matches!(
        store.suspend_local_issue("device", "task", None),
        Err(TaskRuntimeError::VersionConflict)
    ));
    store
        .suspend_local_issue("device", "task", Some(&link.id))
        .unwrap();
    store.suspend_local_issue("device", "task", None).unwrap();
    assert!(matches!(
        store.find_user_task_binding("device", "task"),
        Err(TaskRuntimeError::TaskNotFound)
    ));
    store.unbind_task("device", "task", Some(&item.id)).unwrap();
    assert!(store.list_task_bindings(&item.id).unwrap().is_empty());
    bind();
    assert_eq!(
        store
            .project_bound_task_status("device", "task", "running", 10)
            .unwrap(),
        1
    );
    store.archive_project(&project.id, project.version).unwrap();
    store.unbind_task("device", "task", None).unwrap();
    assert!(matches!(
        store.find_user_task_binding("device", "task"),
        Err(TaskRuntimeError::TaskNotFound)
    ));
}

#[test]
fn issue_link_index_upgrade_isolates_invalid_legacy_metadata() {
    let (directory, store) = store();
    let project = local_project(&store);
    let address: RuntimeTaskAddress =
        serde_json::from_value(json!({"deviceId":"local-device","taskId":"legacy"})).unwrap();
    let row = store
        .bind_task(&project.id, None, None, address, None)
        .unwrap();
    let db = store.connection().unwrap();
    db.execute_batch("DROP INDEX ix_loop_items_runner_history")
        .unwrap();
    db.execute("UPDATE loop_items SET metadata='{' WHERE id=?1", [&row.id])
        .unwrap();
    drop(db);
    drop(store);
    let reopened = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
    assert!(reopened.get_project(&project.id).is_ok());
    assert!(reopened
        .list_task_bindings("another-item")
        .unwrap()
        .is_empty());
}

#[test]
fn keeps_one_system_binding_alongside_the_current_user_binding() {
    let (_directory, store) = store();
    let user_project = local_project(&store);
    let system_task = store
        .create_task(
            DEFAULT_WORK_ITEM_PROJECT_ID,
            TaskCreate {
                title: "System task".to_owned(),
                ..task_input()
            },
        )
        .unwrap();
    let user_task = store
        .create_task(
            &user_project.id,
            TaskCreate {
                title: "User issue".to_owned(),
                status: "pending".to_owned(),
                ..task_input()
            },
        )
        .unwrap();
    let address = RuntimeTaskAddress {
        device_id: "local-device".to_owned(),
        task_id: "runtime-1".to_owned(),
        task_title: Some("Runtime".to_owned()),
        backend_task_id: None,
        model_selection: None,
        execution_context: None,
        workflow_node_id: None,
    };

    let system_binding = store
        .bind_task(
            DEFAULT_WORK_ITEM_PROJECT_ID,
            Some(&system_task.id),
            None,
            address.clone(),
            None,
        )
        .unwrap();
    let user_binding = store
        .bind_task(
            &user_project.id,
            Some(&user_task.id),
            None,
            address.clone(),
            None,
        )
        .unwrap();
    assert!(matches!(
        store.bind_task_if_current(&user_project.id, None, None, address, None, Some("")),
        Err(TaskRuntimeError::VersionConflict)
    ));

    assert_eq!(system_binding.binding_type, "system");
    assert_eq!(user_binding.binding_type, "user");
    assert_eq!(
        store
            .find_task_binding("local-device", "runtime-1")
            .unwrap()
            .id,
        user_binding.id
    );
    assert_eq!(
        store
            .find_system_task_binding("local-device", "runtime-1")
            .unwrap()
            .id,
        system_binding.id
    );
    assert_eq!(
        store
            .find_user_task_binding("local-device", "runtime-1")
            .unwrap()
            .id,
        user_binding.id
    );

    store
        .unbind_task("local-device", "runtime-1", Some(&user_task.id))
        .unwrap();
    assert_eq!(
        store
            .find_task_binding("local-device", "runtime-1")
            .unwrap()
            .id,
        system_binding.id
    );
    store
        .unbind_task("local-device", "runtime-1", Some(&system_task.id))
        .unwrap();
    assert_eq!(
        store
            .find_system_task_binding("local-device", "runtime-1")
            .unwrap()
            .id,
        system_binding.id
    );
}

#[test]
fn stores_project_content_without_persisting_external_issues() {
    let (_directory, store) = store();
    let local_project = local_project(&store);
    let task = store
        .create_task(
            &local_project.id,
            TaskCreate {
                title: "Persisted".to_owned(),
                ..task_input()
            },
        )
        .unwrap();

    let file = store
        .upload_project_file(
            &local_project.id,
            Some("docs/readme.txt"),
            BinaryInput {
                display_name: "readme.txt".to_owned(),
                content_type: Some("text/plain".to_owned()),
                base64: "aGVsbG8=".to_owned(),
            },
        )
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(store.project_file_path(&file.id).unwrap()).unwrap(),
        "hello"
    );
    let object_key: String = store
        .connection()
        .unwrap()
        .query_row(
            "SELECT object_key FROM loop_items WHERE id = ?1",
            [&file.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(object_key, format!("files/{}/readme.txt", file.id));
    assert!(!std::path::Path::new(&object_key).is_absolute());
    let moved = store
        .move_project_file(&file.id, "docs/guides/readme.txt", file.version)
        .unwrap();
    assert_eq!(moved.path, "docs/guides/readme.txt");

    let attachment = store
        .add_task_attachment(
            &local_project.id,
            &task.id,
            true,
            BinaryInput {
                display_name: "notes.txt".to_owned(),
                content_type: None,
                base64: "bm90ZXM=".to_owned(),
            },
        )
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(store.task_attachment_path(&attachment.id).unwrap()).unwrap(),
        "notes"
    );

    let delivery = store
        .create_delivery(
            &local_project.id,
            &task.id,
            true,
            DeliveryCreate {
                title: String::new(),
                markdown: "# Done".to_owned(),
                chat: None,
                source_task: None,
            },
        )
        .unwrap();
    let asset = store
        .add_delivery_asset(
            &delivery.id,
            "assets/result.txt",
            BinaryInput {
                display_name: "result.txt".to_owned(),
                content_type: None,
                base64: "ZG9uZQ==".to_owned(),
            },
        )
        .unwrap();
    let finalized = store
        .finalize_delivery(
            &task.id,
            &delivery.id,
            crate::task_runtime::DeliveryFinalize::default(),
        )
        .unwrap();
    assert_eq!(finalized.status, "delivered");
    assert_eq!(
        std::fs::read_to_string(store.delivery_asset_path(&asset.id).unwrap()).unwrap(),
        "done"
    );
    assert_eq!(store.list_deliveries(&task.id).unwrap().len(), 1);

    let external_project = store
        .create_project(ProjectCreate {
            name: "GitHub board".to_owned(),
            project_key: Some("GH".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Github,
            provider_config: json!({"repository": "owner/repo"}),
        })
        .unwrap();
    // Exercise the metadata-only key as well as the foreign key used by local Issues.
    let link = |item: &str| {
        let address =
            serde_json::from_value(json!({"deviceId":"device","taskId":"external"})).unwrap();
        store
            .bind_task(&external_project.id, None, Some(item), address, None)
            .unwrap()
            .id
    };
    // A matching external number must not add a foreign binding to My work.
    let external = link(&task.id);
    let local = store
        .bind_task(
            &local_project.id,
            Some(&task.id),
            None,
            serde_json::from_value(json!({"deviceId":"device","taskId":"local"})).unwrap(),
            None,
        )
        .unwrap();
    let page = store
        .my_work_page(1, None, "created", true, &[0], "recent")
        .unwrap();
    let bindings = page["items"][0]["task_bindings"].as_array().unwrap();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0]["id"], local.id);
    assert!(store
        .list_task_bindings(&task.id)
        .unwrap()
        .iter()
        .any(|b| b.id == external));
    assert!(store
        .unlink_issue("device", "external", &external_project.id, &task.id)
        .unwrap());
    let first = link("42");
    let second = link("43");
    assert_eq!(store.list_task_bindings("42").unwrap()[0].id, first);
    assert_eq!(link("42"), first);
    assert_eq!(store.list_task_bindings("43").unwrap()[0].id, second);
    assert_eq!(
        store
            .unbind_task("device", "external", Some("43"))
            .unwrap()
            .as_ref(),
        Some(&external_project.id)
    );
    assert!(store.list_task_bindings("43").unwrap().is_empty());
    assert!(store
        .unlink_issue("device", "external", &external_project.id, "42")
        .unwrap());
    assert!(store.list_task_bindings("42").unwrap().is_empty());
    store
        .add_task_attachment(
            &external_project.id,
            "github-42",
            false,
            BinaryInput {
                display_name: "issue.txt".to_owned(),
                content_type: None,
                base64: "aXNzdWU=".to_owned(),
            },
        )
        .unwrap();
    let external_delivery = store
        .create_delivery(
            &external_project.id,
            "42",
            false,
            DeliveryCreate {
                title: String::new(),
                markdown: "External result".to_owned(),
                chat: None,
                source_task: None,
            },
        )
        .unwrap();
    let external_asset = store
        .add_delivery_asset(
            &external_delivery.id,
            "result.txt",
            BinaryInput {
                display_name: "result.txt".to_owned(),
                content_type: None,
                base64: "ZG9uZQ==".to_owned(),
            },
        )
        .unwrap();
    let connection = store.connection().unwrap();
    let task_count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type = 'task'
               AND cloud_project_id = ?1",
            [&external_project.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(task_count, 0);
    let (loop_item_id, external_item_id): (Option<String>, Option<String>) = connection
        .query_row(
            "SELECT loop_item_id, json_extract(metadata, '$.external_item_id')
             FROM loop_items WHERE id = ?1",
            [&external_asset.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(loop_item_id, None);
    assert_eq!(external_item_id.as_deref(), Some("42"));
}

#[test]
fn finalized_delivery_is_bound_to_the_source_workflow_node() {
    let (_directory, store) = store();
    let project = local_project(&store);
    let task = store
        .create_task(
            &project.id,
            TaskCreate {
                title: "Workflow delivery".to_owned(),
                status: "pending".to_owned(),
                workflow: Some(json!({
                    "version": 1,
                    "nodes": [{
                        "id": "develop",
                        "name": "Develop",
                        "kind": "my_task",
                        "status": "ready",
                        "depends_on": [],
                        "required": true,
                        "required_deliverables": ["result.txt"],
                        "delivery_ids": []
                    }]
                })),
                ..task_input()
            },
        )
        .unwrap();
    let address = RuntimeTaskAddress {
        device_id: "device-1".to_owned(),
        task_id: "runtime-1".to_owned(),
        task_title: Some("Implement".to_owned()),
        backend_task_id: None,
        model_selection: None,
        execution_context: None,
        workflow_node_id: Some("develop".to_owned()),
    };
    store
        .bind_task(&project.id, Some(&task.id), None, address.clone(), None)
        .unwrap();
    let delivery = store
        .create_delivery(
            &project.id,
            &task.id,
            true,
            DeliveryCreate {
                title: String::new(),
                markdown: "# Done".to_owned(),
                chat: Some(json!({"messages": [{"role": "assistant", "content": "done"}]})),
                source_task: Some(address),
            },
        )
        .unwrap();

    store
        .finalize_delivery(
            &task.id,
            &delivery.id,
            crate::task_runtime::DeliveryFinalize::default(),
        )
        .unwrap();

    let updated = store.get_task(&project.id, &task.id).unwrap();
    assert_eq!(
        updated.metadata["workflow"]["nodes"][0]["delivery_ids"],
        json!([delivery.id])
    );
    assert_eq!(
        store.delivery_detail(&delivery.id).unwrap().chat,
        Some(json!({"messages": [{"role": "assistant", "content": "done"}]}))
    );
}

#[test]
fn external_provider_projects_do_not_create_local_task_rows() {
    let (_directory, store) = store();
    let project = store
        .create_project(ProjectCreate {
            name: "GitHub board".to_owned(),
            project_key: Some("GH".to_owned()),
            description: String::new(),
            task_provider: TaskProviderKind::Github,
            provider_config: json!({"repository": "owner/repo"}),
        })
        .unwrap();

    let error = store.list_tasks(&project.id).unwrap_err();
    assert!(matches!(error, TaskRuntimeError::UnsupportedProvider(_)));
    assert_eq!(store.task_project_id("GH-42").unwrap(), project.id);
    assert!(store.task_project_id("aitable:GH:record").is_err());
    for (provider, key, reference) in [
        (TaskProviderKind::Gitlab, "TEAM-GL", "TEAM-GL-42"),
        (
            TaskProviderKind::DingtalkAitable,
            "TABLE",
            "aitable:TABLE:record-3",
        ),
    ] {
        let other = store
            .create_project(ProjectCreate {
                name: "External".into(),
                project_key: Some(key.into()),
                description: String::new(),
                task_provider: provider,
                provider_config: json!({}),
            })
            .unwrap();
        assert_eq!(store.task_project_id(reference).unwrap(), other.id);
    }
    let connection = store.connection().unwrap();
    let task_count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type = 'task'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(task_count, 0);
}
