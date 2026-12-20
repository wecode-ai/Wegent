// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn created_rule(id: &str, target: &str, config: Value) -> Value {
    let mut created = rule(id, config);
    created["eventType"] = json!("task.created");
    created["targetId"] = json!(target);
    created
}

#[test]
fn creation_filters_limit_assignments_and_conflicts_to_matching_candidates() {
    let (_directory, store, project) = setup();
    let config = json!({
        "executionTarget":"existing_issue", "sources":["local"],
        "tags":["urgent","shelter"], "priorities":["high"]
    });
    let first = created_rule("relief", "7", config);
    let other = created_rule("other", "9", json!({"tags":["el"], "sources":["wework"]}));
    let external = created_rule("external", "11", json!({"sources":["github"]}));
    set_rules(&store, &project, json!([first, other, external]));
    for (tag, priority, expected) in [
        ("urgent", "high", Some(7)),
        ("shelter", "high", Some(7)),
        ("routine", "high", None),
        ("urgent", "low", None),
        ("routine", "low", None),
        ("el", "high", Some(9)),
    ] {
        let task = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({
                    "title":"Intake", "tags":[tag], "priority":priority
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(task.assignee_user_id, expected, "{tag} {priority}");
    }
    assert_eq!(runs(&store, &project, "relief").len(), 2);
    assert_eq!(runs(&store, &project, "other").len(), 1);
    assert!(runs(&store, &project, "external").is_empty());
}

#[test]
fn creation_choices_recheck_the_current_issue_filters_before_retrying() {
    let (_directory, store, project) = setup();
    let tagged = created_rule("tagged", "7", json!({"tags":["review"]}));
    let priority = created_rule("priority", "9", json!({"priorities":["none"]}));
    set_rules(&store, &project, json!([tagged, priority]));
    let task = review_issue(&store, &project, "inbox");
    let tagged = sqlite_budget::check(&store, "unchanged creation choice", 1, 0, || {
        conflict_id(&store, &project, &task, "tagged")
    });
    let priority = conflict_id(&store, &project, &task, "priority");
    let task = store
        .update_task(
            &project.id,
            &task.id,
            TaskUpdate {
                version: task.version,
                tags: Some(vec!["other".into()]),
                ..Default::default()
            },
        )
        .unwrap();
    let history = sqlite_budget::check(&store, "edited creation choice", 2, 0, || {
        runs(&store, &project, "tagged")
    });
    assert_eq!(history[0]["retryable"], false);
    assert_eq!(runs(&store, &project, "priority")[0]["retryable"], true);
    assert!(store
        .retry_project_automation_run(&project.id, &tagged)
        .unwrap_err()
        .to_string()
        .contains("automation_selection_stale"));
    let task = store
        .update_task(
            &project.id,
            &task.id,
            TaskUpdate {
                version: task.version,
                tags: Some(vec!["review".into()]),
                priority: Some("high".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(runs(&store, &project, "priority")[0]["retryable"], false);
    assert!(store
        .retry_project_automation_run(&project.id, &priority)
        .unwrap_err()
        .to_string()
        .contains("automation_selection_stale"));
    assert_eq!(runs(&store, &project, "tagged")[0]["retryable"], true);
    store
        .retry_project_automation_run(&project.id, &tagged)
        .unwrap();
    assert_eq!(
        store
            .get_task(&project.id, &task.id)
            .unwrap()
            .assignee_user_id,
        Some(7)
    );
}

#[test]
fn invalid_or_unsupported_filters_do_not_broaden_local_creation() {
    let (_directory, store, project) = setup();
    let valid = created_rule("intake", "7", json!({}));
    let invalid = [
        ("event_config", json!({"tags":["urgent"]})),
        ("eventconfig", json!({"tags":["urgent"]})),
        ("tags", json!(["urgent"])),
        ("priorities", json!(["high"])),
        ("sources", json!(["github"])),
        ("enabled", json!("false")),
        ("id", json!("  ")),
        ("targetId", json!("desk")),
        ("targetId", json!("-1")),
    ];
    let cases = invalid.into_iter().map(|(key, value)| {
        let mut candidate = valid.clone();
        candidate[key] = value;
        json!([candidate])
    });
    for rules in std::iter::once(json!([valid, valid])).chain(cases) {
        assert!(
            local_automation::validate_rules(
                &store.connection().unwrap(),
                &project.id,
                &project.metadata,
                &rules
            )
            .is_err(),
            "{rules}"
        );
    }
    for config in [
        json!({"tags":"urgent"}),
        json!({"priorities":["high",null]}),
        json!({"sources":[""]}),
        json!({"subscription_id":"hook"}),
        json!({"targetBranches":["main"]}),
        json!({"statuses":["inbox"]}),
    ] {
        let candidate = created_rule("invalid", "7", config.clone());
        assert!(
            local_automation::validate_rules(
                &store.connection().unwrap(),
                &project.id,
                &project.metadata,
                &json!([candidate]),
            )
            .is_err(),
            "{config}"
        );
    }
}

#[test]
fn external_local_boards_keep_drafts_but_cannot_enable_native_issue_events() {
    let (_directory, store, _native) = setup();
    for provider in ["github", "gitlab", "dingtalk_aitable"] {
        let project = store
            .create_project(
                serde_json::from_value(json!({"name":provider,"task_provider":provider})).unwrap(),
            )
            .unwrap();
        let mut candidate = created_rule("intake", "7", json!({}));
        let write = |project: &LoopItem, rule: &Value| {
            store.update_project(
                &project.id,
                ProjectUpdate {
                    version: project.version,
                    automatic_processing_rules: Some(json!([rule])),
                    ..Default::default()
                },
            )
        };
        let error = write(&project, &candidate).unwrap_err().to_string();
        assert!(error.contains("local_automation_requires_native_board"));
        assert!(error.contains(provider));
        assert!(error.contains("task.created"));
        candidate["enabled"] = json!(false);
        let draft = write(&project, &candidate).unwrap();
        candidate["enabled"] = json!(true);
        assert!(write(&draft, &candidate).is_err());
        let saved = store.get_project(&project.id).unwrap();
        assert_eq!(
            saved.metadata["automatic_processing_rules"][0]["enabled"],
            false
        );
        assert_eq!(saved.version, draft.version);
    }
}

#[test]
fn explicit_creation_targets_do_not_start_a_second_dispatch() {
    let (_directory, store, project) = setup();
    let robot = agent(&store, &project);
    install_group(&store, &project, json!({"kind": "human", "id": "7"}));
    let mut created = rule("created", json!({}));
    created["eventType"] = json!("task.created");
    set_rules(&store, &project, json!([created]));
    for mut input in [
        json!({"assignee_user_id": 8}),
        json!({"assignee_agent_id": robot.id}),
        json!({"assignee_group_id": "group"}),
        json!({"workflow": {"stage_mode": "dag"}}),
        json!({"workflow": {"advancement_policy": "ai"}}),
    ] {
        input["title"] = json!("Explicit dispatch");
        let task = store
            .create_task(&project.id, serde_json::from_value(input.clone()).unwrap())
            .unwrap();
        assert!(runs(&store, &project, "created").is_empty(), "{input}");
        assert_eq!(task.assignee_user_id, input["assignee_user_id"].as_i64());
    }
    let pending = store
        .create_task_with_options(
            &project.id,
            serde_json::from_value(json!({"title": "Waiting for runner selection"})).unwrap(),
            crate::TaskCreateOptions {
                assignment_pending: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(pending.assignee_user_id.is_none());
    assert!(pending.assignee_agent_id.is_none());
    assert!(runs(&store, &project, "created").is_empty());
    let executions = store.list_executions(&project.id, None, None, true);
    assert_eq!(executions.unwrap().len(), 1);
}

fn conflict_id(store: &LocalTaskStore, project: &LoopItem, task: &LoopItem, id: &str) -> String {
    let history = runs(store, project, id);
    assert_eq!(history.len(), 1);
    let run = &history[0];
    assert_eq!(run["issueId"], task.id);
    assert_eq!(run["status"], "failed");
    assert!(run["error"]
        .as_str()
        .unwrap()
        .contains("automation_selection_required"));
    assert!(run["startedAt"].is_null());
    assert!(run["completedAt"].is_string());
    run["id"].as_str().unwrap().to_owned()
}

#[test]
fn ambiguous_creation_keeps_the_issue_and_retry_dispatches_only_the_selected_rule() {
    let (_directory, store, project) = setup();
    let candidate = |target: &str| {
        let mut rule = assignment_rule(&store, &project, target, "task.created");
        rule["id"] = json!(target);
        rule["eventConfig"] = json!({});
        rule
    };
    let robot = candidate("agent");
    set_rules(
        &store,
        &project,
        json!([candidate("human_group"), candidate("human"), robot]),
    );
    let receipt = board_receipts::BoardWriteReceipt {
        id: "create-once".into(),
        owner: "test".into(),
        payload: json!({"title": "Choose a rule"}).to_string(),
    };
    let create = || {
        store
            .create_task_with_receipt(
                &project.id,
                serde_json::from_str(&receipt.payload).unwrap(),
                None,
                None,
                Some(&receipt),
            )
            .unwrap()
    };

    let task = create();
    assert_eq!(create().id, task.id);
    assert!(task.assignee_user_id.is_none());
    assert!(task.assignee_agent_id.is_none());
    assert!(task.metadata["collaboration_group"].is_null());
    let executions = || {
        store
            .list_executions(&project.id, None, None, true)
            .unwrap()
    };
    assert!(executions().is_empty());
    let selected = conflict_id(&store, &project, &task, "agent");
    let retried = store
        .retry_project_automation_run(&project.id, &selected)
        .unwrap();
    assert_eq!(retried.as_array().unwrap().len(), 1);
    assert_eq!(retried[0]["status"], "queued");
    assert_eq!(retried[0]["issueId"], task.id);
    assert_eq!(retried[0]["automationId"], "agent");
    assert_eq!(create().id, task.id);
    let queued = executions();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].agent_id, robot["targetId"]);
    assert_eq!(runs(&store, &project, "agent").len(), 2);
    for id in ["human_group", "human"] {
        conflict_id(&store, &project, &task, id);
        assert_eq!(runs(&store, &project, id)[0]["retryable"], false);
    }
}

#[test]
fn a_creation_choice_cannot_overwrite_an_assignment_or_replay_an_edited_rule() {
    for change in [
        "manual", "chosen", "disabled", "trigger", "filter", "target",
    ] {
        let (_directory, store, project) = setup();
        let first = created_rule("first", "7", json!({}));
        let mut second = created_rule("second", "9", json!({"tags":["review"]}));
        set_rules(&store, &project, json!([first, second]));
        let task = review_issue(&store, &project, "inbox");
        let stale = conflict_id(&store, &project, &task, "second");
        let expected = match change {
            "manual" => {
                store
                    .update_task(
                        &project.id,
                        &task.id,
                        TaskUpdate {
                            version: task.version,
                            assignee_user_id: Some(Some(12)),
                            ..Default::default()
                        },
                    )
                    .unwrap();
                Some(12)
            }
            "chosen" => {
                let selected = conflict_id(&store, &project, &task, "first");
                store
                    .retry_project_automation_run(&project.id, &selected)
                    .unwrap();
                Some(7)
            }
            _ => {
                match change {
                    "disabled" => second["enabled"] = json!(false),
                    "trigger" => second["eventType"] = json!("task.tag_added"),
                    "filter" => second["eventConfig"] = json!({"tags":["other"]}),
                    "target" => second["targetId"] = json!("13"),
                    _ => unreachable!(),
                }
                set_rules(&store, &project, json!([first, second]));
                None
            }
        };
        let retry = store.retry_project_automation_run(&project.id, &stale);
        assert!(
            retry
                .unwrap_err()
                .to_string()
                .contains("automation_selection_stale"),
            "{change}"
        );
        assert_eq!(
            store
                .get_task(&project.id, &task.id)
                .unwrap()
                .assignee_user_id,
            expected,
            "{change}"
        );
        let history = runs(&store, &project, "second");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["retryable"], false, "{change}");
    }
}

#[test]
fn creation_choices_pin_assignments_but_allow_display_edits() {
    let (_directory, store, project) = setup();
    let leader = json!({"kind":"human","id":"7","responsibility":"Intake"});
    let mut candidate = install_group(&store, &project, leader.clone());
    candidate["eventType"] = json!("task.created");
    candidate["eventConfig"] = json!({});
    set_rules(
        &store,
        &project,
        json!([candidate, created_rule("other", "9", json!({}))]),
    );
    let task = issue(&store, &project, "inbox");
    let choice = conflict_id(&store, &project, &task, "group");
    let update = |groups| {
        store
            .update_project(
                &project.id,
                ProjectUpdate {
                    version: store.get_project(&project.id).unwrap().version,
                    collaboration_groups: Some(groups),
                    ..Default::default()
                },
            )
            .unwrap();
    };
    let renamed =
        json!({"id":"group", "name":"Reception", "version":2, "leader":leader, "members":[]});
    for groups in [
        json!([]),
        json!([{"id":"group","leader":{"kind":"human","id":"21","responsibility":"Intake"}}]),
        json!([{"id":"group","leader":{"kind":"human","id":"7","responsibility":"Review"}}]),
        json!([{"id":"group","leader":leader,"members":[{"kind":"human","id":"21"}]}]),
        json!([{"id":"group","leader":leader,"stages":[{"id":"review","assignee":leader}]}]),
    ] {
        update(groups);
        assert!(store
            .retry_project_automation_run(&project.id, &choice)
            .unwrap_err()
            .to_string()
            .contains("automation_selection_stale"));
        let history = runs(&store, &project, "group");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["retryable"], false);
        assert_eq!(runs(&store, &project, "other")[0]["retryable"], true);
        assert!(
            store.get_task(&project.id, &task.id).unwrap().metadata["collaboration_group"]
                .is_null()
        );
    }
    update(json!([renamed]));
    assert_eq!(runs(&store, &project, "group")[0]["retryable"], true);
    store
        .retry_project_automation_run(&project.id, &choice)
        .unwrap();
    let assigned = store.get_task(&project.id, &task.id).unwrap();
    assert_eq!(
        assigned.metadata["collaboration_group"]["leader"]["id"],
        "7"
    );
    let view = store
        .human_issue_coordination("get", 7, &project.id, &json!({"loopItemId":task.id}))
        .unwrap();
    assert_eq!(view["canCoordinate"], true);
    assert_eq!(
        view["dispatchId"],
        assigned.metadata["human_coordination_dispatch"]
    );
    store
        .human_issue_coordination(
            "decide",
            7,
            &project.id,
            &json!({
                "loopItemId": task.id, "dispatchId": view["dispatchId"], "roundId": view["roundId"],
                "targetStatus":"completed", "reason":"Done", "idempotencyKey":"finish",
            }),
        )
        .unwrap();
    let records: i64 = store
        .connection()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM loop_items
             WHERE resource_type='issue_coordination' AND loop_item_id=?1",
            [&task.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(records, 1);
}

#[test]
fn human_group_rules_require_an_addressable_leader_even_after_project_edits() {
    let (_directory, store, project) = setup();
    let mut group = install_group(&store, &project, json!({"kind":"human","id":"0"}));
    group["eventType"] = json!("task.created");
    group["eventConfig"] = json!({});
    let other = created_rule("other", "9", json!({"tags":["review"]}));
    let handoff = rule("handoff", json!({"statuses":["in_review"]}));
    let rules = json!([group, other, handoff]);
    let mut metadata = store.get_project(&project.id).unwrap().metadata;
    for id in ["-12", "00", "+0", "-0", "017", "9223372036854775808"] {
        metadata["collaboration_groups"][0]["leader"]["id"] = json!(id);
        assert!(
            local_automation::validate_rules(
                &store.connection().unwrap(),
                &project.id,
                &metadata,
                &rules,
            )
            .is_err(),
            "{id}"
        );
    }
    set_rules(&store, &project, rules);
    let first = issue(&store, &project, "inbox");
    let coordinate = || {
        store
            .human_issue_coordination("get", 0, &project.id, &json!({"loopItemId":first.id}))
            .unwrap()
    };
    let view = coordinate();
    assert_eq!(view["canCoordinate"], true);
    assert_eq!(
        view["dispatchId"],
        first.metadata["human_coordination_dispatch"]
    );
    let handed_off = change_status(&store, &project, &first, "in_review");
    assert_eq!(handed_off.assignee_user_id, Some(7));
    assert!(coordinate().is_null());

    install_group(&store, &project, json!({"kind":"human","id":"-12"}));
    let blocked = issue(&store, &project, "inbox");
    assert!(blocked.metadata["collaboration_group"].is_null());
    assert!(runs(&store, &project, "group")
        .iter()
        .any(|run| run["issueId"] == blocked.id && run["status"] == "failed"));
    install_group(&store, &project, json!({"kind":"human","id":"00"}));
    let conflict = review_issue(&store, &project, "inbox");
    let choices = runs(&store, &project, "group");
    let choice = choices
        .iter()
        .find(|run| run["issueId"] == conflict.id)
        .unwrap();
    assert_eq!(choice["retryable"], false);
    assert!(store
        .retry_project_automation_run(&project.id, choice["id"].as_str().unwrap())
        .unwrap_err()
        .to_string()
        .contains("automation_selection_stale"));
    assert_eq!(runs(&store, &project, "other")[0]["retryable"], true);
}

#[test]
fn archived_agents_invalidate_direct_and_lead_choices_without_new_attempts() {
    let (_directory, store, project) = setup();
    let robot = agent(&store, &project);
    let mut group = install_group(&store, &project, json!({"kind":"agent","id":robot.id}));
    group["eventType"] = json!("task.created");
    group["eventConfig"] = json!({});
    let mut direct = created_rule("direct", &robot.id, json!({}));
    direct["targetKind"] = json!("agent");
    set_rules(
        &store,
        &project,
        json!([direct, group, created_rule("other", "9", json!({}))]),
    );
    let task = issue(&store, &project, "inbox");
    let other = conflict_id(&store, &project, &task, "other");
    let choices = ["direct", "group"].map(|id| {
        let history = runs(&store, &project, id);
        assert_eq!(history[0]["retryable"], true);
        (id, history[0]["id"].as_str().unwrap().to_owned())
    });
    issue(&store, &project, "inbox");
    store
        .archive_chat_agent(&project.id, &robot.id, robot.version)
        .unwrap();
    for (id, choice) in choices {
        let history = sqlite_budget::check(&store, "archived target history", 3, 0, || {
            runs(&store, &project, id)
        });
        assert_eq!(history.len(), 2);
        assert!(history.iter().all(|run| run["retryable"] == false));
        let error = sqlite_budget::check(&store, "archived target selection", 3, 0, || {
            store
                .retry_project_automation_run(&project.id, &choice)
                .unwrap_err()
        });
        assert!(error.to_string().contains("automation_selection_stale"));
        assert_eq!(runs(&store, &project, id).len(), 2);
    }
    store
        .retry_project_automation_run(&project.id, &other)
        .unwrap();
    assert_eq!(
        store
            .get_task(&project.id, &task.id)
            .unwrap()
            .assignee_user_id,
        Some(9)
    );
}

#[test]
fn rebinding_a_numeric_role_never_redirects_an_old_choice() {
    let (_directory, store, project) = setup();
    let first = agent(&store, &project);
    let replacement = agent(&store, &project);
    let rebind = |id: &str| {
        store
            .connection()
            .unwrap()
            .execute(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.wegent_team_id',
                CASE WHEN id=?1 THEN 42 END) WHERE id IN (?2,?3)",
                params![id, first.id, replacement.id],
            )
            .unwrap();
    };
    rebind(&first.id);
    let leader =
        json!({"kind":"agent","id":"42","responsibility":"Private instructions".repeat(1024)});
    let mut group = install_group(&store, &project, leader);
    group["eventType"] = json!("task.created");
    group["eventConfig"] = json!({});
    set_rules(
        &store,
        &project,
        json!([group, created_rule("other", "9", json!({}))]),
    );
    let task = issue(&store, &project, "inbox");
    let choice = conflict_id(&store, &project, &task, "group");
    assert_eq!(runs(&store, &project, "group")[0]["retryable"], true);
    let stored = get_item_from(&store.connection().unwrap(), &choice, "automation_run")
        .unwrap()
        .unwrap();
    let snapshot = stored.metadata.to_string();
    assert!(!snapshot.contains("Private instructions"));
    assert!(!snapshot.contains(&first.id));

    rebind(&replacement.id);
    assert_eq!(runs(&store, &project, "group")[0]["retryable"], false);
    assert_eq!(runs(&store, &project, "other")[0]["retryable"], true);
    assert!(store
        .retry_project_automation_run(&project.id, &choice)
        .unwrap_err()
        .to_string()
        .contains("automation_selection_stale"));
    assert_eq!(runs(&store, &project, "group").len(), 1);
    assert!(store
        .list_executions(&project.id, None, None, true)
        .unwrap()
        .is_empty());
    rebind(&first.id);
    store
        .retry_project_automation_run(&project.id, &choice)
        .unwrap();
    let queued = store
        .list_executions(&project.id, None, None, true)
        .unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].agent_id, first.id);
}

#[test]
fn conflicting_human_assignments_use_one_history_write_for_all_candidates() {
    for count in [2, 64] {
        let (_directory, store, mut project) = setup();
        let task = issue(&store, &project, "inbox");
        let candidates = (1..=count)
            .map(|id| {
                let mut candidate = rule(
                    &id.to_string(),
                    json!({"priorities":["none"],"sources":["local"]}),
                );
                candidate["eventType"] = json!("task.created");
                candidate["targetId"] = json!(id.to_string());
                candidate
            })
            .collect();
        project.metadata["automatic_processing_rules"] = Value::Array(candidates);
        sqlite_budget::check(&store, "creation conflict history", 1, 1, || {
            let mut connection = store.connection().unwrap();
            let transaction = connection.transaction().unwrap();
            local_automation::on_project_event(
                &transaction,
                &project,
                &task.id,
                local_automation::AutomationEvent::Created {
                    priority: task.priority.as_deref().unwrap(),
                    tags: &task.metadata["tags"],
                },
            )
            .unwrap();
            transaction.commit().unwrap();
        });
        let saved = store.get_task(&project.id, &task.id).unwrap();
        assert!(saved.assignee_user_id.is_none());
        for id in ["1", &count.to_string()] {
            conflict_id(&store, &project, &task, id);
        }
    }
}
