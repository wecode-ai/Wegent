use super::*;

pub(crate) async fn verify_concurrent_initialization(
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let user: i64 = 912045;
    mysql.execute(
        "INSERT INTO users (id,user_name,password_hash,role,auth_source,preferences,is_active) VALUES (?,'personal-assistant-test','fixture','user','local','{}',true)",
        (user,),
    ).await?;
    let full_access = StandInTaskPermissions {
        permission_mode: wegent_protocol::StandInPermissionMode::FullAccess,
        command_approval: Some(wegent_protocol::StandInCommandApproval::Ai),
    };
    let settings = json!({
        "enabled": false,
        "preferences": "Keep reports short",
        "goalMode": true,
        "selfLearningEnabled": true,
        "collaborationPolicy": {"automatic":true,"askBeforeAct":true,"sessionStrategy":"reuse"},
        "calendarPolicy": {"automatic":true,"askBeforeAct":false},
        "channelTaskPolicy": {"issue":{"crossDevice":false}},
        "model": {
            "runtime":"claude_code","provider":"cloud","model_id":"sonnet","source":"cloud",
            "cloud_model":{"name":"sonnet","type":"user","namespace":"default","resource_user_id":user}
        },
        "modelOptions":{"reasoning":"high","speed":"fast"},
        "reviewModel":{"model":{"runtime":"codex","provider":"openai","model_id":"gpt-5"}}
    });
    let request = |prompt: &str| Initialize {
        definitions: vec![
            Definition {
                execution_device_id: None,
                model: None,
                role_id: "@primary".into(),
                name: "Assistant".into(),
                prompt: prompt.into(),
                task_permissions: Some(full_access),
                settings: Some(serde_json::from_value(settings.clone()).unwrap()),
                stopped: None,
                stop_pending: None,
                start_pending: None,
                stopped_device_ids: None,
                activation_pending_device_ids: None,
            },
            Definition {
                execution_device_id: None,
                model: None,
                role_id: "support".into(),
                name: "Support".into(),
                prompt: "Help".into(),
                task_permissions: Some(full_access),
                settings: None,
                stopped: None,
                stop_pending: None,
                start_pending: None,
                stopped_device_ids: None,
                activation_pending_device_ids: None,
            },
        ],
    };
    let (first, second) = tokio::try_join!(
        initialize_for(mysql, user, request("first")),
        initialize_for(mysql, user, request("second")),
    )?;
    assert_eq!(first, second);
    assert_eq!(
        first["assistant"]["definitions"].as_array().unwrap().len(),
        2
    );
    for definition in first["assistant"]["definitions"].as_array().unwrap() {
        assert_eq!(definition["taskPermissions"], json!(full_access));
        for resource in ["bot", "ghost", "team"] {
            assert!(
                definition[resource]["spec"]
                    .get("taskPermissions")
                    .is_none()
            );
        }
    }
    assert_eq!(first["assistant"]["definitions"][0]["settings"], settings);
    let rows: Vec<Row> = mysql.fetch_all(SELECT, (user, NAMESPACE)).await?;
    assert_eq!(rows.len(), 7);
    let assistant = &first["assistant"];
    for definition in assistant["definitions"].as_array().unwrap() {
        assert_eq!(definition["team"]["spec"]["collaborationModel"], "solo");
        let members = definition["team"]["spec"]["members"].as_array().unwrap();
        assert_eq!(members.len(), 1);
        assert_eq!(
            members[0]["botRef"]["name"],
            definition["bot"]["metadata"]["name"]
        );
    }
    assert_eq!(
        assistant["defaultTeamRef"]["name"],
        assistant["definitions"][0]["team"]["metadata"]["name"]
    );
    assert_eq!(view(&rows)?, first);
    assert_eq!(
        role_device(mysql, user, None).await?,
        Some(RoleDevice {
            execution_device_id: None
        })
    );
    assert_eq!(
        role_device(mysql, user, Some("support")).await?,
        Some(RoleDevice {
            execution_device_id: None
        })
    );
    assert_eq!(role_device(mysql, user, Some("missing")).await?, None);
    assert_eq!(role_device(mysql, user + 1, None).await?, None);
    let mut routed_bot = first["assistant"]["definitions"][0]["bot"].clone();
    routed_bot["spec"]["execution_policy"] = json!({"mode":"fixed","environment_id":"device-a"});
    mysql
        .with_transaction(async |tx| update_document(tx, user, &routed_bot).await)
        .await?;
    assert_eq!(
        role_device(mysql, user, None).await?,
        Some(RoleDevice {
            execution_device_id: Some("device-a".into())
        })
    );
    mysql
        .with_transaction(async |tx| {
            update_document(tx, user, &first["assistant"]["definitions"][0]["bot"]).await
        })
        .await?;

    // Recreate the pre-Team account shape and race two upgrades on its owner row.
    mysql
        .execute(
            "DELETE FROM kinds WHERE user_id=? AND kind='Team' AND namespace=?",
            (user, NAMESPACE),
        )
        .await?;
    mysql.execute("UPDATE kinds SET json=JSON_REMOVE(JSON_SET(json,'$.spec.identities[0].botRef',JSON_EXTRACT(json,'$.spec.identities[0].teamRef'),'$.spec.identities[1].botRef',JSON_EXTRACT(json,'$.spec.identities[1].teamRef')),'$.spec.identities[0].teamRef','$.spec.identities[1].teamRef','$.spec.defaultTeamRef') WHERE user_id=? AND namespace=? AND kind='PersonalAssistantSettings'", (user,NAMESPACE)).await?;
    assert_eq!(
        read_role_task_permissions(mysql, user, "@primary").await?,
        Some(full_access)
    );
    assert_eq!(
        read_role_task_permissions(mysql, user, "support").await?,
        Some(full_access)
    );
    assert_eq!(
        read_role_task_permissions(mysql, user, "Support").await?,
        None
    );
    assert!(needs_migration(
        &mysql.fetch_all(SELECT, (user, NAMESPACE)).await?
    ));
    let (migrated, concurrent) = tokio::try_join!(
        initialize_for(mysql, user, request("unused")),
        initialize_for(mysql, user, request("unused"))
    )?;
    assert_eq!(migrated, first);
    assert_eq!(concurrent, first);
    let mut advanced = migrated["assistant"]["definitions"][0]["team"].clone();
    advanced["spec"]["collaborationModel"] = json!("pipeline");
    let mut reviewer =
        migrated["assistant"]["definitions"][1]["team"]["spec"]["members"][0].clone();
    reviewer["requireConfirmation"] = json!(true);
    advanced["spec"]["members"]
        .as_array_mut()
        .unwrap()
        .push(reviewer);
    mysql
        .with_transaction(async |tx| update_document(tx, user, &advanced).await)
        .await?;
    let snapshot = view(&mysql.fetch_all(SELECT, (user, NAMESPACE)).await?)?;
    let original_revision = snapshot["assistant"]["revision"].as_str().unwrap();
    assert_eq!(
        original_revision,
        crate::hex_sha256(
            json!([
                snapshot["assistant"]["definitions"],
                snapshot["assistant"]["retiredRoleIds"]
            ])
            .to_string()
            .as_bytes()
        )
    );
    let foreign = user + 1;
    mysql.execute(
        "INSERT INTO users (id,user_name,password_hash,role,auth_source,preferences,is_active) VALUES (?,'personal-assistant-foreign','fixture','user','local','{}',true)",
        (foreign,),
    ).await?;
    mysql.execute(
        "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'Device','device-2','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','cloud','deviceId','cloud-runtime')),true,NOW(),NOW()),(?,'Device','device-3','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','local','deviceId','device-3')),true,NOW(),NOW()),(?,'Device','foreign-device','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','local','deviceId','foreign-device')),true,NOW(),NOW())",
        (user,user,foreign),
    ).await?;
    mysql.execute(
        "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'Device','unused-owned','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','local','deviceId','unused-owned')),true,NOW(),NOW())",
        (user,),
    ).await?;
    use execution_placement::{Outcome, record};
    assert_eq!(
        record(mysql, user, "@primary", "foreign-device").await?,
        Outcome::MissingDevice
    );
    assert_eq!(
        record(mysql, user, "@primary", "device-3").await?,
        Outcome::Recorded
    );
    let placed = read_account(mysql, user).await?;
    let revision = placed["assistant"]["revision"].as_str().unwrap();
    assert_eq!(revision, original_revision);
    assert_eq!(
        record(mysql, user, "@primary", "device-3").await?,
        Outcome::Recorded
    );
    assert_eq!(read_account(mysql, user).await?, placed);
    let mark = |device: &str, request: &str, expected: Option<&str>| {
        set_stop_intent(
            mysql,
            user,
            stop_change(device, StopIntentOperation::Mark, request, expected),
        )
    };
    let clear = |device: &str, request: &str| {
        set_stop_intent(
            mysql,
            user,
            stop_change(device, StopIntentOperation::Clear, request, None),
        )
    };
    let (first_mark, concurrent) = tokio::try_join!(
        mark("device-2", "first", None),
        mark("cloud-runtime", "second", None)
    )?;
    let pending = match (first_mark, concurrent) {
        (StopIntentOutcome::Updated(view), StopIntentOutcome::Conflict)
        | (StopIntentOutcome::Conflict, StopIntentOutcome::Updated(view)) => view,
        other => {
            panic!("Concurrent first-generation marks must have exactly one winner: {other:?}")
        }
    };
    let request_id = pending["assistant"]["stopIntents"][0]["requestId"]
        .as_str()
        .unwrap();
    assert_eq!(
        pending["assistant"]["stopIntents"],
        json!([{"deviceId":"device-2","requestId":request_id}])
    );
    assert_eq!(
        pending["assistant"]["stopIntentGenerations"],
        json!({"device-2":request_id})
    );
    assert_eq!(pending["assistant"]["revision"], revision);
    assert_eq!(read_account(mysql, user).await?, pending);
    assert_eq!(
        mark("device-2", "join", Some(request_id)).await?,
        StopIntentOutcome::Updated(pending.clone())
    );
    assert_eq!(
        mark("foreign-device", "other", None).await?,
        StopIntentOutcome::DeviceNotFound
    );
    assert_eq!(
        set_stop_intent(
            mysql,
            foreign,
            stop_change("device-2", StopIntentOperation::Clear, request_id, None)
        )
        .await?,
        StopIntentOutcome::DeviceNotFound
    );
    let multiple = stop_intent_view(mark("device-3", "third", None).await?);
    assert_eq!(
        multiple["assistant"]["stopIntents"],
        json!([{"deviceId":"device-2","requestId":request_id},{"deviceId":"device-3","requestId":"third"}])
    );
    mysql.execute(
        "INSERT INTO loop_items (id,resource_type,user_id,status,metadata,description,created_at,updated_at) VALUES
         ('retired-support','project_assistant_roster',?,'active',JSON_OBJECT('role_id','support','endpoint_kind','cloud_device'),'',NOW(),NOW()),
         ('retired-legacy','project_assistant_roster',?,'active',JSON_OBJECT('role_id','legacy','endpoint_kind','local_wework'),'',NOW(),NOW()),
         ('retained-project-agent','project_assistant_roster',?,'active',JSON_OBJECT('role_id','support','endpoint_kind','wegent_agent'),'',NOW(),NOW()),
         ('retained-foreign-support','project_assistant_roster',?,'active',JSON_OBJECT('role_id','support','endpoint_kind','cloud_device'),'',NOW(),NOW())",
        (user, user, user, foreign),
    ).await?;
    // The supporting role's Bot also belongs to the primary pipeline.
    let mut shared_route = request("must not change the shared route");
    shared_route.definitions[1].execution_device_id = Some("device-2".into());
    assert!(matches!(
        replace_definitions(
            mysql,
            user,
            DefinitionChange {
                revision: revision.to_owned(),
                desired: shared_route,
                retire_role_id: None,
            },
        ).await,
        Err(MysqlError::InvalidQuery { reason }) if reason == "assistant_model_shared_bot"
    ));
    assert_eq!(read_account(mysql, user).await?, multiple);
    let changes = || {
        let mut desired = request("updated on the second device");
        desired.definitions[0].execution_device_id = Some("device-2".into());
        desired.definitions[0].task_permissions = None;
        desired.definitions[0].settings = None;
        desired.definitions[1].role_id = "operations".into();
        desired.definitions[1].task_permissions = None;
        DefinitionChange {
            revision: revision.to_owned(),
            desired,
            retire_role_id: Some("legacy".into()),
        }
    };
    let updated = replace_definitions(mysql, user, changes()).await?.unwrap();
    assert_eq!(
        updated["assistant"]["definitions"][0]["executionDeviceHistory"],
        json!(["device-3"]),
        "First binding must preserve the actual placement without including unused devices"
    );
    assert_eq!(
        updated["assistant"]["definitions"][0]["bot"]["spec"]["execution_policy"],
        json!({"mode":"fixed","environment_id":"device-2"})
    );
    assert_eq!(
        updated["assistant"]["retiredRoleIds"],
        json!(["legacy", "support"])
    );
    assert_eq!(
        updated["assistant"]["definitions"][0]["taskPermissions"],
        json!(full_access)
    );
    assert!(
        updated["assistant"]["definitions"][1]
            .get("taskPermissions")
            .is_none()
    );
    assert_eq!(updated["assistant"]["definitions"][0]["settings"], settings);
    assert_eq!(
        read_role_task_permissions(mysql, user, "support").await?,
        None
    );
    assert_eq!(
        read_role_task_permissions(mysql, user, "operations").await?,
        None
    );
    assert_eq!(
        read_role_task_permissions(mysql, foreign, "@primary").await?,
        None
    );
    assert!(
        updated["assistant"]["definitions"][1]
            .get("settings")
            .is_none()
    );
    let roster: Vec<(String, String, i64)> = mysql.fetch_all(
        "SELECT id,status,version FROM loop_items WHERE id IN ('retired-support','retired-legacy','retained-project-agent','retained-foreign-support') ORDER BY id",
        (),
    ).await?;
    assert_eq!(
        roster,
        vec![
            ("retained-foreign-support".into(), "active".into(), 1),
            ("retained-project-agent".into(), "active".into(), 1),
            ("retired-legacy".into(), "disabled".into(), 2),
            ("retired-support".into(), "disabled".into(), 2),
        ]
    );
    assert!(
        mysql
            .with_transaction(async |tx| role_is_retired(tx, user, "legacy").await)
            .await?
    );
    assert!(
        !mysql
            .with_transaction(async |tx| role_is_retired(tx, foreign, "support").await)
            .await?
    );
    assert_eq!(
        updated["assistant"]["definitions"][0]["team"]["spec"],
        advanced["spec"]
    );
    assert_eq!(
        updated["assistant"]["definitions"][0]["members"][1]["ghost"]["spec"]["systemPrompt"],
        "Help"
    );
    assert_eq!(
        updated["assistant"]["definitions"][1]["roleId"],
        "operations"
    );
    assert_eq!(
        updated["assistant"]["definitions"][0]["ghost"]["spec"]["systemPrompt"],
        "updated on the second device"
    );
    assert_eq!(
        updated["assistant"]["stopIntents"],
        multiple["assistant"]["stopIntents"]
    );
    assert_eq!(
        updated["assistant"]["stopIntentGenerations"],
        multiple["assistant"]["stopIntentGenerations"]
    );
    assert!(replace_definitions(mysql, user, changes()).await?.is_none());
    let rows: Vec<Row> = mysql.fetch_all(SELECT, (user, NAMESPACE)).await?;
    assert_eq!(view(&rows)?, updated);
    let cleared = stop_intent_view(clear("cloud-runtime", request_id).await?);
    assert_eq!(
        cleared["assistant"]["stopIntents"],
        json!([{"deviceId":"device-3","requestId":"third"}])
    );
    assert_eq!(
        cleared["assistant"]["stopIntentGenerations"],
        json!({"device-2":request_id,"device-3":"third"})
    );
    assert_eq!(
        cleared["assistant"]["revision"],
        updated["assistant"]["revision"]
    );
    assert_eq!(
        mark("device-2", request_id, None).await?,
        StopIntentOutcome::Updated(cleared.clone())
    );
    assert_eq!(
        mark("device-2", "delayed", None).await?,
        StopIntentOutcome::Conflict
    );
    assert_eq!(
        clear("device-2", request_id).await?,
        StopIntentOutcome::Updated(cleared)
    );
    let next = stop_intent_view(mark("device-2", "next", Some(request_id)).await?);
    assert_eq!(
        clear("device-2", request_id).await?,
        StopIntentOutcome::Conflict
    );
    let rows: Vec<Row> = mysql.fetch_all(SELECT, (user, NAMESPACE)).await?;
    assert_eq!(view(&rows)?, next);
    assert_eq!(
        next["assistant"]["stopIntents"],
        json!([{"deviceId":"device-2","requestId":"next"},{"deviceId":"device-3","requestId":"third"}])
    );
    stop_intent_view(clear("device-2", "next").await?);
    stop_intent_view(clear("device-3", "third").await?);
    let final_account = read_account(mysql, user).await?;
    assert!(final_account["assistant"].get("stopIntents").is_none());
    assert_eq!(
        final_account["assistant"]["stopIntentGenerations"],
        json!({"device-2":"next","device-3":"third"})
    );
    // A delayed first-generation replay and a delayed second-generation mark
    // cannot resurrect an intent after multiple generations have completed.
    assert_eq!(
        mark("device-2", request_id, None).await?,
        StopIntentOutcome::Conflict
    );
    assert_eq!(
        mark("device-2", "delayed-next", Some(request_id)).await?,
        StopIntentOutcome::Conflict
    );
    assert_eq!(
        mark("device-2", "next", Some(request_id)).await?,
        StopIntentOutcome::Updated(final_account.clone())
    );
    assert_eq!(read_account(mysql, user).await?, final_account);
    assert_eq!(
        final_account["assistant"]["revision"],
        updated["assistant"]["revision"]
    );
    let change_permissions = |account: &Value, permissions| {
        let mut desired = request("updated on the second device");
        desired.definitions[0].execution_device_id = Some("device-2".into());
        desired.definitions[0].task_permissions = Some(permissions);
        desired.definitions[1].role_id = "operations".into();
        desired.definitions[1].task_permissions = None;
        DefinitionChange {
            revision: account["assistant"]["revision"].as_str().unwrap().into(),
            desired,
            retire_role_id: None,
        }
    };
    let read_only = StandInTaskPermissions::default();
    let revoked = replace_definitions(mysql, user, change_permissions(&final_account, read_only))
        .await?
        .unwrap();
    assert_ne!(
        revoked["assistant"]["revision"],
        final_account["assistant"]["revision"]
    );
    assert_eq!(
        revoked["assistant"]["definitions"][0]["taskPermissions"],
        json!({"permissionMode":"read-only"})
    );
    let granted = replace_definitions(mysql, user, change_permissions(&revoked, full_access))
        .await?
        .unwrap();
    let revoked_again = replace_definitions(mysql, user, change_permissions(&granted, read_only))
        .await?
        .unwrap();
    assert_eq!(
        revoked_again["assistant"]["definitions"],
        revoked["assistant"]["definitions"]
    );
    assert_ne!(
        revoked_again["assistant"]["revision"],
        revoked["assistant"]["revision"]
    );
    assert!(
        replace_definitions(mysql, user, change_permissions(&revoked, full_access))
            .await?
            .is_none(),
        "Replaying a grant after permissions return to the original value must conflict"
    );
    assert_eq!(read_account(mysql, user).await?, revoked_again);
    assert_eq!(
        read_role_task_permissions(mysql, user, "@primary").await?,
        Some(read_only)
    );
    let mut clear_portable_settings = change_permissions(&revoked_again, read_only);
    clear_portable_settings.desired.definitions[0].settings = Some(DefinitionSettings::default());
    let cleared = replace_definitions(mysql, user, clear_portable_settings)
        .await?
        .unwrap();
    assert_eq!(
        cleared["assistant"]["definitions"][0]["settings"],
        json!({})
    );
    assert_eq!(
        cleared["assistant"]["definitions"][0]["taskPermissions"],
        json!({"permissionMode":"read-only"})
    );
    let lifecycle_change = |account| {
        let mut change = change_permissions(account, read_only);
        change.desired.definitions[0].settings = None;
        change
    };
    let mut stop_role = lifecycle_change(&cleared);
    stop_role.desired.definitions[1].stopped = Some(true);
    stop_role.desired.definitions[1].stop_pending = Some(true);
    stop_role.desired.definitions[1].stopped_device_ids = Some(vec!["device-2".into()]);
    let stopped_role = replace_definitions(mysql, user, stop_role).await?.unwrap();
    assert_eq!(
        stopped_role["assistant"]["definitions"][0],
        cleared["assistant"]["definitions"][0]
    );
    assert_eq!(stopped_role["assistant"]["definitions"][1]["stopped"], true);
    assert_eq!(
        record(mysql, user, "operations", "unused-owned").await?,
        Outcome::Stopped,
        "Stopping first must prevent later execution admission"
    );
    let mut switch_device = lifecycle_change(&stopped_role);
    switch_device.desired.definitions[1].execution_device_id = Some("device-3".into());
    let switched = replace_definitions(mysql, user, switch_device)
        .await?
        .unwrap();
    assert_eq!(switched["assistant"]["definitions"][1]["stopped"], true);
    assert_eq!(switched["assistant"]["definitions"][1]["stopPending"], true);
    assert_eq!(
        switched["assistant"]["definitions"][1]["stoppedDeviceIds"],
        json!(["device-2"])
    );
    assert_eq!(
        switched["assistant"]["definitions"][1]["executionDeviceHistory"],
        json!(["device-2"])
    );
    let mut start_role = lifecycle_change(&switched);
    start_role.desired.definitions[1].stopped = Some(false);
    start_role.desired.definitions[1].start_pending = Some(true);
    start_role.desired.definitions[1].activation_pending_device_ids = Some(vec!["device-3".into()]);
    let starting_role = replace_definitions(mysql, user, start_role).await?.unwrap();
    assert_eq!(
        starting_role["assistant"]["definitions"][1]["startPending"],
        true
    );
    let mut finish_start = lifecycle_change(&starting_role);
    finish_start.desired.definitions[1].start_pending = Some(false);
    let started_role = replace_definitions(mysql, user, finish_start)
        .await?
        .unwrap();
    assert_eq!(
        started_role["assistant"]["definitions"][1]["stoppedDeviceIds"],
        json!(["device-2"])
    );
    assert!(
        started_role["assistant"]["definitions"][1]
            .get("stopped")
            .is_none()
    );
    let mut return_to_old_device = lifecycle_change(&started_role);
    return_to_old_device.desired.definitions[1].execution_device_id = Some("device-2".into());
    let returned = replace_definitions(mysql, user, return_to_old_device)
        .await?
        .unwrap();
    assert_eq!(
        returned["assistant"]["definitions"][1]["startPending"],
        true
    );
    let mut return_to_uncertain_device = lifecycle_change(&returned);
    return_to_uncertain_device.desired.definitions[1].execution_device_id = Some("device-3".into());
    return_to_uncertain_device.desired.definitions[1].start_pending = Some(false);
    let uncertain = replace_definitions(mysql, user, return_to_uncertain_device)
        .await?
        .unwrap();
    assert_eq!(
        uncertain["assistant"]["definitions"][1]["startPending"],
        true
    );
    verify_legacy_stop_intent_migrates_account(mysql, user + 2).await?;
    verify_native_model_device_binding(mysql, user + 3, user + 1).await?;
    Ok(())
}

async fn verify_native_model_device_binding(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    foreign_user: i64,
) -> anyhow::Result<()> {
    mysql.execute(
        "INSERT INTO users (id,user_name,password_hash,role,auth_source,preferences,is_active) VALUES (?,'personal-assistant-native','fixture','user','local','{}',true)",
        (user,),
    ).await?;
    for (owner, name) in [
        (user, "native-primary"),
        (user, "native-next"),
        (foreign_user, "native-foreign"),
    ] {
        mysql.execute(
            "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'Device',?,'default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','app')),true,NOW(),NOW())",
            (owner, name),
        ).await?;
    }
    let route = async |owner, name| -> anyhow::Result<String> {
        let id: i64 = mysql.fetch_one(
            "SELECT id FROM kinds WHERE user_id=? AND kind='Device' AND namespace='default' AND name=?",
            (owner, name),
        ).await?;
        Ok(format!("app-record-{id}"))
    };
    let first = route(user, "native-primary").await?;
    let next = route(user, "native-next").await?;
    let foreign = route(foreign_user, "native-foreign").await?;
    let native =
        json!({"runtime":"acp","provider":"antigravity","model_id":"fixture","source":"native"});
    let learning = json!({"model":{
        "runtime":"claude_code","provider":"cloud","model_id":"learning","source":"cloud",
        "cloud_model":{"name":"learning","type":"public","namespace":"default","resource_user_id":0}
    }});
    let settings = json!({"model":native,"selfLearningModel":learning});
    let initial = |device: &str| {
        serde_json::from_value::<Initialize>(json!({
            "definitions":[{"roleId":"@primary","name":"Assistant","prompt":"","executionDeviceId":device,"model":native,"settings":settings}]
        }))
    };
    assert!(matches!(
        initialize_for(mysql, user, initial(&foreign)?).await,
        Err(MysqlError::InvalidQuery { reason }) if reason == "assistant_model_device"
    ));
    assert!(read_account(mysql, user).await?["assistant"].is_null());
    let original = initialize_for(mysql, user, initial("native-primary")?).await?;
    let spec = &original["assistant"]["definitions"][0]["bot"]["spec"];
    assert_eq!(spec["model_policy"]["model"], native);
    assert_eq!(spec["shellRef"]["name"], "ACP");
    assert_eq!(spec["execution_policy"]["environment_id"], first);
    assert_eq!(
        original["assistant"]["definitions"][0]["settings"],
        settings
    );

    let change = |device: &str| {
        serde_json::from_value::<DefinitionChange>(json!({
            "revision":original["assistant"]["revision"],
            "desired":{"definitions":[{"roleId":"@primary","name":"Assistant","prompt":"","executionDeviceId":device}]}
        }))
    };
    assert!(matches!(
        replace_definitions(mysql, user, change(&foreign)?).await,
        Err(MysqlError::InvalidQuery { reason }) if reason == "assistant_model_device"
    ));
    assert_eq!(read_account(mysql, user).await?, original);
    let moved = replace_definitions(mysql, user, change(&next)?)
        .await?
        .unwrap();
    let spec = &moved["assistant"]["definitions"][0]["bot"]["spec"];
    assert_eq!(spec["execution_policy"]["environment_id"], next);
    assert_eq!(spec["model_policy"]["model"], native);
    assert_eq!(moved["assistant"]["definitions"][0]["settings"], settings);
    assert_eq!(read_account(mysql, user).await?, moved);
    // Kind names match case-insensitively, while role IDs must match exactly.
    mysql.execute(
        "UPDATE kinds SET name=UPPER(name) WHERE user_id=? AND namespace=? AND kind IN ('Team','Bot')",
        (user, NAMESPACE),
    ).await?;
    verify_role_references(mysql, user, &moved, &next).await?;
    // Existing installations can use MySQL 8's default instead of the migration collation.
    mysql
        .execute(
            "ALTER TABLE kinds
             MODIFY name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
             MODIFY namespace VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL",
            (),
        )
        .await?;
    verify_role_references(mysql, user, &moved, &next).await
}

async fn verify_role_references(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    account: &Value,
    device: &str,
) -> anyhow::Result<()> {
    let name = account["assistant"]["defaultTeamRef"]["name"]
        .as_str()
        .unwrap();
    let team_id: i64 = mysql.fetch_one(
        "SELECT id FROM kinds WHERE user_id=? AND namespace=? AND kind='Team' AND name=? AND is_active=TRUE",
        (user, NAMESPACE, name),
    ).await?;
    let owner = i32::try_from(user)?;
    let route = role_device(mysql, user, None).await?.unwrap();
    assert_eq!(route.execution_device_id.as_deref(), Some(device));
    mysql
        .with_transaction(async |tx| {
            assert!(owns_role_team(tx, owner, "@primary", team_id).await?);
            assert!(!owns_role_team(tx, owner, "@Primary", team_id).await?);
            assert!(!owns_role_team(tx, owner + 1, "@primary", team_id).await?);
            assert!(!owns_role_team(tx, owner, "@primary", team_id + 1).await?);
            Ok(())
        })
        .await?;
    Ok(())
}

async fn verify_legacy_stop_intent_migrates_account(
    mysql: &brz_mysql::MysqlService,
    user: i64,
) -> anyhow::Result<()> {
    mysql.execute(
        "INSERT INTO users (id,user_name,password_hash,role,auth_source,preferences,is_active) VALUES (?,'personal-assistant-legacy','fixture','user','local','{}',true)",
        (user,),
    ).await?;
    mysql.execute(
        "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'Device','legacy-device','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','cloud','deviceId','legacy-runtime')),true,NOW(),NOW())",
        (user,),
    ).await?;
    let request = || Initialize {
        definitions: vec![Definition {
            execution_device_id: Some("legacy-device".into()),
            model: None,
            role_id: "@primary".into(),
            name: "Legacy assistant".into(),
            prompt: "Keep my original prompt".into(),
            task_permissions: None,
            settings: None,
            stopped: None,
            stop_pending: None,
            start_pending: None,
            stopped_device_ids: None,
            activation_pending_device_ids: None,
        }],
    };
    let (_, [ghost, bot, _]) = definition_documents(request().definitions.remove(0));
    let bot_ref = json!({"name":DEFAULT_NAME,"namespace":NAMESPACE});
    let account = resource(
        ACCOUNT_KIND,
        DEFAULT_NAME,
        "",
        json!({
            "defaultBotRef":bot_ref,
            "identities":[{"roleId":"@primary","botRef":bot_ref}]
        }),
    );
    let original = vec![ghost, bot, account];
    mysql
        .with_transaction(async |tx| insert_documents(tx, user, original.clone()).await)
        .await?;

    let pending = stop_intent_view(
        set_stop_intent(
            mysql,
            user,
            stop_change("legacy-runtime", StopIntentOperation::Mark, "pending", None),
        )
        .await?,
    );
    assert_eq!(
        pending["assistant"]["stopIntents"],
        json!([{"deviceId":"legacy-device","requestId":"pending"}])
    );
    assert_eq!(read_account(mysql, user).await?, pending);
    assert_eq!(initialize_for(mysql, user, request()).await?, pending);
    assert_eq!(pending["assistant"]["defaultTeamRef"], bot_ref);
    let definition = &pending["assistant"]["definitions"][0];
    assert_eq!(definition["bot"], original[1]);
    assert_eq!(definition["ghost"], original[0]);
    assert_eq!(definition["team"]["spec"]["members"][0]["botRef"], bot_ref);
    assert!(
        replace_definitions(
            mysql,
            user,
            DefinitionChange {
                revision: "legacy".into(),
                desired: request(),
                retire_role_id: None,
            }
        )
        .await?
        .is_none()
    );
    Ok(())
}

fn stop_change(
    device: &str,
    operation: StopIntentOperation,
    request_id: &str,
    expected_request_id: Option<&str>,
) -> StopIntentChange {
    StopIntentChange {
        device_id: device.to_owned(),
        operation,
        request_id: request_id.to_owned(),
        expected_request_id: expected_request_id.map(str::to_owned),
        expected_version: None,
    }
}

fn stop_intent_view(outcome: StopIntentOutcome) -> Value {
    match outcome {
        StopIntentOutcome::Updated(view) => view,
        other => panic!("Stop intent update failed: {other:?}"),
    }
}

#[test]
fn account_native_model_uses_provider_shell_and_preserves_omission() {
    let mut input = json!({"roleId":"@primary","name":"Assistant","prompt":"Review",
        "executionDeviceId":"app-record-7"});
    let parse = |input: &Value| serde_json::from_value::<Definition>(input.clone()).unwrap();
    assert!(parse(&input).model.is_none());
    input["model"] = Value::Null;
    assert!(matches!(parse(&input).model, Some(None)));
    for (runtime, provider, shell) in [
        ("codex", "codex", "Codex"),
        ("claude_code", "claude", "ClaudeCode"),
        ("acp", "acp-opencode", "ACP"),
        ("acp", "antigravity", "ACP"),
    ] {
        input["model"] = json!({
            "runtime":runtime,"provider":provider,"model_id":"review","source":"native"
        });
        let (_, [_, bot, _]) = definition_documents(parse(&input));
        assert_eq!(bot["spec"]["shellRef"]["name"], shell);
        assert_eq!(bot["spec"]["model_policy"]["model"], input["model"]);
    }
    input["model"]["cloud_model"] = json!({"name":"protected"});
    assert!(serde_json::from_value::<Definition>(input).is_err());
}

#[test]
fn definition_validation_combines_native_model_and_assistant_lifecycle() {
    let request = json!({
        "definitions":[{
            "roleId":"@primary",
            "name":"Assistant",
            "prompt":"Review",
            "executionDeviceId":"app-record-7",
            "model":{"runtime":"acp","provider":"acp-opencode","model_id":"review","source":"native"},
            "stoppedDeviceIds":["device-1"],
            "activationPendingDeviceIds":["device-2"]
        }]
    });
    let valid = |request| {
        serde_json::from_value::<Initialize>(request)
            .unwrap()
            .valid()
    };
    assert!(valid(request.clone()));

    let mut unbound = request.clone();
    unbound["definitions"][0]["executionDeviceId"] = Value::Null;
    assert!(!valid(unbound));

    for field in ["stoppedDeviceIds", "activationPendingDeviceIds"] {
        let mut invalid = request.clone();
        invalid["definitions"][0][field] = json!([""]);
        assert!(!valid(invalid), "{field} must reject an empty device ID");
    }
}

#[test]
fn portable_settings_reject_device_state_and_provider_credentials() {
    for value in [
        json!({"workspace":{"projectKey":"local"}}),
        json!({"lifecycle":{"status":"stopped"}}),
        json!({"connections":[{"profile":"local"}]}),
        json!({"model":{"runtime":"codex","provider":"custom","model_id":"test","apiKey":"invalid"}}),
        json!({"calendarPolicy":{"automatic":true,"askBeforeAct":true,"boundary":"cursor"}}),
        json!({"channelTaskPolicy":{"issue":{"crossDevice":"false"}}}),
        json!({"channelTaskPolicy":{"issue":{"deviceId":"another-device"}}}),
        json!({"channelTaskPolicy":{"direct":{"crossDevice":false}}}),
    ] {
        assert!(serde_json::from_value::<DefinitionSettings>(value).is_err());
    }
    let mismatched_model: DefinitionSettings = serde_json::from_value(json!({
        "model":{"runtime":"codex","provider":"cloud","model_id":"test","source":"cloud"}
    }))
    .unwrap();
    assert!(!mismatched_model.valid());
    for provider in ["opencode", "antigravity"] {
        let model =
            json!({"runtime":"acp","provider":provider,"model_id":"fixture","source":"native"});
        let settings: DefinitionSettings = serde_json::from_value(json!({"model":model})).unwrap();
        assert!(settings.valid());
        for field in ["reviewModel", "selfLearningModel"] {
            let mut request = json!({});
            request[field] = json!({"model":model});
            let settings: DefinitionSettings = serde_json::from_value(request).unwrap();
            assert!(!settings.valid());
        }
        let mut cloud = model;
        cloud["source"] = json!("cloud");
        cloud["cloud_model"] =
            json!({"name":"fixture","type":"public","namespace":"default","resource_user_id":0});
        let settings: DefinitionSettings = serde_json::from_value(json!({"model":cloud})).unwrap();
        assert!(!settings.valid());
    }
    let learning = json!({"model":{
        "runtime":"claude_code","provider":"cloud","model_id":"learning","source":"cloud",
        "cloud_model":{"name":"learning","type":"public","namespace":"default","resource_user_id":0}
    }});
    let settings: DefinitionSettings =
        serde_json::from_value(json!({"selfLearningModel":learning})).unwrap();
    assert!(settings.valid());
    let settings: DefinitionSettings =
        serde_json::from_value(json!({"reviewModel":learning})).unwrap();
    assert!(!settings.valid());
}

#[test]
fn stop_intent_patch_has_distinct_validated_shape() {
    let request = json!({"stopIntent":{"deviceId":"device-2","operation":"mark","requestId":"request-1","expectedRequestId":null}});
    let AccountChange::StopIntent(change) = serde_json::from_value(request.clone()).unwrap() else {
        panic!("Stop intent patch decoded as a definition change");
    };
    assert!(change.stop_intent.valid());
    let mut mixed = request.clone();
    mixed["revision"] = json!("revision");
    assert!(serde_json::from_value::<AccountChange>(mixed).is_err());
    let mut foreign = request;
    foreign["stopIntent"]["userId"] = json!(7);
    assert!(serde_json::from_value::<AccountChange>(foreign).is_err());
    let mut invalid = change.stop_intent;
    invalid.expected_request_id = Some(String::new());
    assert!(!invalid.valid());
    invalid.expected_request_id = None;
    invalid.request_id.clear();
    assert!(!invalid.valid());
}

#[test]
fn stop_generation_preserves_confirmed_profile_version_until_replaced() {
    let mut states = StopIntentStates::new();
    let device = "device-2".to_owned();
    let mark = |request, expected, version| StopIntentChange {
        expected_version: version,
        ..stop_change("device-2", StopIntentOperation::Mark, request, expected)
    };
    assert_eq!(
        apply_stop_intent(&mut states, device.clone(), mark("offline", None, None)),
        Ok(true)
    );
    assert_eq!(
        apply_stop_intent(&mut states, device.clone(), mark("offline", None, Some(4))),
        Err(())
    );
    assert_eq!(
        apply_stop_intent(
            &mut states,
            device.clone(),
            mark("confirmed", Some("offline"), Some(4))
        ),
        Ok(true)
    );
    assert_eq!(states[&device].expected_version, Some(4));
    assert_eq!(
        apply_stop_intent(
            &mut states,
            device.clone(),
            mark("delayed", Some("offline"), Some(5))
        ),
        Err(())
    );
    assert_eq!(
        apply_stop_intent(
            &mut states,
            device.clone(),
            mark("older", Some("confirmed"), Some(3))
        ),
        Err(())
    );
    assert_eq!(
        apply_stop_intent(
            &mut states,
            device.clone(),
            mark("retry", Some("confirmed"), Some(5))
        ),
        Ok(true)
    );
    assert_eq!(
        apply_stop_intent(
            &mut states,
            device.clone(),
            stop_change("device-2", StopIntentOperation::Clear, "confirmed", None)
        ),
        Err(())
    );
    assert_eq!(states[&device].request_id, "retry");
    assert_eq!(states[&device].expected_version, Some(5));
}

#[tokio::test]
async fn personal_assistant_get_accepts_device_key_while_mutations_require_session() {
    use crate::auth::AppAuthenticator;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as SqlValue};

    let valid_key = Arc::new(AtomicBool::new(true));
    let valid_key_flag = Arc::clone(&valid_key);
    let fixture = MysqlRows::start_results(move |sql| {
        if sql.contains("FROM api_keys") {
            let schema = vec![
                ("api_keys_id", SqlValue::I32(0)),
                ("api_keys_user_id", SqlValue::I32(0)),
                ("api_keys_expires_at", SqlValue::Null),
            ];
            let rows = if valid_key_flag.load(Ordering::SeqCst) {
                vec![vec![
                    ("api_keys_id", SqlValue::I32(7)),
                    ("api_keys_user_id", SqlValue::I32(77)),
                    ("api_keys_expires_at", SqlValue::Null),
                ]]
            } else {
                vec![]
            };
            return (schema, rows);
        }
        if sql.contains("FROM users") {
            let user = vec![
                ("users_id", SqlValue::I32(77)),
                ("users_user_name", SqlValue::Text("assistant-owner".into())),
                ("users_password_hash", SqlValue::Text(String::new())),
                ("users_email", SqlValue::Null),
                ("users_git_info", SqlValue::Text("{}".into())),
                ("users_is_active", SqlValue::I8(1)),
                ("users_role", SqlValue::Text("user".into())),
                ("users_auth_source", SqlValue::Text("local".into())),
                ("users_preferences", SqlValue::Text("{}".into())),
                ("users_created_at", SqlValue::DateTime),
                ("users_updated_at", SqlValue::DateTime),
            ];
            return (user.clone(), vec![user]);
        }
        if sql.contains("AS task_permissions") {
            return (
                vec![("task_permissions", SqlValue::Text("{}".into()))],
                vec![],
            );
        }
        if sql.contains("FROM kinds") {
            let schema = vec![
                ("kind", SqlValue::Text(String::new())),
                ("name", SqlValue::Text(String::new())),
                ("document", SqlValue::Text("{}".into())),
            ];
            return (schema, vec![]);
        }
        panic!("unexpected query in personal-assistant auth test: {sql}");
    })
    .await;

    let state = crate::app_test_support::app(fixture.mysql.clone());
    let routes = brz_http_server::handlers!(
        state = state.clone(),
        attachment_http = state.attachment_http.clone()
    )
    .unwrap();
    let server = crate::http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        routes,
        AppAuthenticator::new(state.authentication_services()),
    )
    .await
    .unwrap();
    let url = format!(
        "http://{}/api/v1/personal-assistant",
        server.local_addr().unwrap()
    );
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serving = tokio::spawn(async move {
        server
            .serve_until(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });

    let client = brz_http::Client::new();
    let device_key = "wg-personal-assistant-device-key";

    // Valid device key succeeds on GET.
    let response = client
        .get(&url)
        .unwrap()
        .bearer_auth(device_key)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"assistant": null})
    );

    let projection = client
        .get(format!("{url}?roleId=%40primary"))
        .unwrap()
        .bearer_auth(device_key)
        .send()
        .await
        .unwrap();
    assert_eq!(projection.status().as_u16(), 200);
    assert_eq!(
        projection.json::<Value>().await.unwrap(),
        json!({"roleId":"@primary","taskPermissions":null})
    );

    let invalid_role = client
        .get(format!("{url}?roleId=bad%20role"))
        .unwrap()
        .bearer_auth(device_key)
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_role.status().as_u16(), 422);

    // Mutations stay strictly on SessionUser and reject device keys with 401.
    let init_body = json!({
        "definitions": [
            {"roleId": "@primary", "name": "Assistant", "prompt": "Help"}
        ]
    });
    let post_response = client
        .post(&url)
        .unwrap()
        .bearer_auth(device_key)
        .json(&init_body)
        .send()
        .await
        .unwrap();
    assert_eq!(post_response.status().as_u16(), 401);
    assert_eq!(
        post_response.json::<Value>().await.unwrap()["detail"],
        "Could not validate credentials"
    );

    let patch_body = json!({
        "stopIntent": {
            "deviceId": "device-1",
            "operation": "mark",
            "requestId": "req-1",
            "expectedRequestId": null
        }
    });
    let patch_response = client
        .request(brz_http::Method::PATCH, &url)
        .unwrap()
        .bearer_auth(device_key)
        .json(&patch_body)
        .send()
        .await
        .unwrap();
    assert_eq!(patch_response.status().as_u16(), 401);
    assert_eq!(
        patch_response.json::<Value>().await.unwrap()["detail"],
        "Could not validate credentials"
    );

    // Invalid device key is rejected on GET with 401.
    valid_key.store(false, Ordering::SeqCst);
    let invalid_get = client
        .get(&url)
        .unwrap()
        .bearer_auth("wg-unknown-device-key")
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_get.status().as_u16(), 401);
    assert_eq!(
        invalid_get.json::<Value>().await.unwrap()["detail"],
        "Invalid or expired API key"
    );

    // Session JWT continues to work on GET.
    let jwt = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({
            "sub": "assistant-owner",
            "exp": chrono::Utc::now().timestamp() + 300,
        }),
        &jsonwebtoken::EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    )
    .unwrap();
    let jwt_get = client
        .get(&url)
        .unwrap()
        .bearer_auth(&jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(jwt_get.status().as_u16(), 200);
    assert_eq!(
        jwt_get.json::<Value>().await.unwrap(),
        json!({"assistant": null})
    );

    let _ = stop.send(());
    serving.await.unwrap();
}
