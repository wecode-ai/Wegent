// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn schedule_creates_one_group_issue_per_occurrence_without_triggering_creation_rules() {
    let (_directory, store, project) = setup();
    let leader = agent(&store, &project);
    install_group(&store, &project, json!({"kind": "agent", "id": leader.id}));
    let mut schedule = workday_rule();
    schedule["workdayOnly"] = json!(false);
    schedule["targetKind"] = json!("collaboration_group");
    schedule["targetId"] = json!("group");
    schedule["prompt"] = json!("Review adoption metrics");
    schedule["eventConfig"] = json!({"execution_target":"create_issue"});
    let mut created = rule("created", json!({"executionTarget":"existing_issue"}));
    created["eventType"] = json!("task.created");
    set_rules(&store, &project, json!([schedule, created]));

    set_due(&store, &project, "2026-10-02T01:00:00Z");
    let due = "2026-10-02T01:00:00Z".parse().unwrap();
    store.tick_project_automations_at(due).unwrap();
    store.tick_project_automations_at(due).unwrap();
    let first = runs(&store, &project, "workdays");
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["scheduledFor"], "2026-10-02T01:00:00+00:00");
    let task = store
        .get_task(&project.id, first[0]["issueId"].as_str().unwrap())
        .unwrap();
    assert_eq!(task.description, "Review adoption metrics");
    assert_eq!(task.metadata["collaboration_group"]["id"], "group");
    assert!(runs(&store, &project, "created").is_empty());

    let unrelated = issue(&store, &project, "inbox");
    assert_eq!(runs(&store, &project, "created").len(), 1);
    // Editing the same rule through the shared UI uses the camelCase spelling.
    schedule["eventConfig"] = json!({"executionTarget":"create_issue"});
    set_rules(&store, &project, json!([schedule, created]));
    store
        .tick_project_automations_at("2026-10-03T01:00:00Z".parse().unwrap())
        .unwrap();
    store
        .run_project_automation(&project.id, "workdays", None)
        .unwrap();
    let history = sqlite_budget::check(&store, "schedule run history", 1, 0, || {
        runs(&store, &project, "workdays")
    });
    assert_eq!(history.len(), 3);
    let ids: HashSet<_> = history
        .iter()
        .map(|run| run["issueId"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 3);
    assert!(!ids.contains(unrelated.id.as_str()));
    assert!(history.iter().all(|run| run["status"] == "queued"));
    assert_eq!(runs(&store, &project, "created").len(), 1);
    let executions = store
        .list_executions(&project.id, None, None, true)
        .unwrap();
    assert_eq!(executions.len(), 3);
    assert!(executions
        .iter()
        .all(|execution| execution.agent_id == leader.id));
}

#[test]
fn switching_to_an_external_board_blocks_only_schedules_that_create_issues() {
    let (_directory, store, project) = setup();
    let task = issue(&store, &project, "inbox");
    let mut legacy = workday_rule();
    legacy["workdayOnly"] = json!(false);
    let mut create = legacy.clone();
    create["eventConfig"] = json!({"executionTarget":"create_issue"});
    legacy["id"] = json!("existing");
    set_rules(&store, &project, json!([create, legacy]));

    // Simulate a previously enabled rule surviving a board change.
    let due = "2026-10-02T01:00:00Z";
    store
        .connection()
        .unwrap()
        .execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.task_provider','github',
            '$.automation_schedule',json(?1)) WHERE id=?2",
            params![
                json!({"workdays:1":due,"existing:1":due}).to_string(),
                project.id
            ],
        )
        .unwrap();
    let before = store.get_project(&project.id).unwrap();
    store
        .tick_project_automations_at(due.parse().unwrap())
        .unwrap();
    let current = store.get_project(&project.id).unwrap();
    assert_eq!(current.next_item_number, before.next_item_number);
    assert!(current.metadata["automation_schedule_errors"]["workdays:1"]
        .as_str()
        .unwrap()
        .contains("local_automation_requires_native_board"));
    assert!(runs(&store, &project, "workdays").is_empty());
    assert_eq!(runs(&store, &project, "existing")[0]["issueId"], task.id);

    create["enabled"] = json!(false);
    set_rules(&store, &project, json!([create, legacy]));
    for id in [None, Some(task.id.as_str())] {
        let error = store
            .run_project_automation(&project.id, "workdays", id)
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("local_automation_requires_native_board"));
    }
    let manual = store
        .run_project_automation(&project.id, "existing", Some(&task.id))
        .unwrap();
    assert_eq!(manual[0]["status"], "succeeded");
    assert!(runs(&store, &project, "workdays").is_empty());
}

#[test]
fn enabling_validates_all_changed_roles_in_one_read_and_does_not_block_emergency_pause() {
    let (_directory, store, project) = setup();
    let leader = agent(&store, &project);
    let member = store
        .create_chat_agent(
            &project.id,
            serde_json::from_value(json!({
                "name":"Analyst", "runtime":"codex","execution_mode":"auto",
                "execution_policy":{"mode":"project_pool"}, "model_policy":{"mode":"user_select"},
            }))
            .unwrap(),
        )
        .unwrap();
    let mut metadata = project.metadata.clone();
    metadata["collaboration_groups"] = json!([{
        "id":"roles","leader":{"kind":"agent","id":leader.id},
        "members":[{"kind":"agent","id":member.id}]
    }]);
    let mut schedule = workday_rule();
    schedule["workdayOnly"] = json!(false);
    schedule["targetKind"] = json!("collaboration_group");
    schedule["targetId"] = json!("roles");
    let mut other = schedule.clone();
    other["id"] = json!("other");
    let validate = |metadata: &Value, rules: Value, max_reads| {
        sqlite_budget::check(&store, "changed automation policies", max_reads, 0, || {
            local_automation::validate_rules(
                &store.connection().unwrap(),
                &project.id,
                metadata,
                &rules,
            )
        })
    };
    let rules = json!([schedule, other]);
    assert!(validate(&metadata, rules.clone(), 1)
        .unwrap_err()
        .to_string()
        .contains("RUNNER_MODEL_REQUIRED"));
    metadata["collaboration_groups"][0]["members"][0]["model_override"] =
        json!({"runtime":"codex","provider":"test","model_id":"model-a"});
    validate(&metadata, rules.clone(), 1).unwrap();
    metadata["automatic_processing_rules"] = rules;
    metadata["collaboration_groups"] = json!([]);
    schedule["enabled"] = json!(false);
    other["name"] = json!("Renamed without retargeting");
    validate(&metadata, json!([schedule, other]), 0).unwrap();
}

#[test]
fn run_history_excludes_failed_attempts_superseded_by_retries() {
    let (_directory, store, project) = setup();
    let runner = agent(&store, &project);
    let mut schedule = workday_rule();
    schedule["targetKind"] = json!("agent");
    schedule["targetId"] = json!(runner.id);
    schedule["eventConfig"] = json!({"execution_target":"create_issue"});
    schedule["workdayOnly"] = json!(false);
    set_rules(&store, &project, json!([schedule]));
    store
        .run_project_automation(&project.id, "workdays", None)
        .unwrap();
    let catalog = json!({"models":[{"runtime":"codex","provider":"test","model_id":"model-a","local_model_id":"native-model"}]});
    let claim = || {
        store
            .claim_next_execution_with_catalog(Some("runner-a"), "instance", 300, Some(&catalog))
            .unwrap()
            .unwrap()
    };
    let first = claim();
    let retry = store
        .fail_execution(first.id, "temporary", true)
        .unwrap()
        .unwrap();
    assert_eq!(retry.previous_execution_id, Some(first.id));
    assert_eq!(runs(&store, &project, "workdays")[0]["status"], "queued");
    let claimed = claim();
    assert_eq!(claimed.id, retry.id);
    store
        .complete_execution(claimed.id, Some("Complete"))
        .unwrap();
    assert_eq!(runs(&store, &project, "workdays")[0]["status"], "succeeded");
    // Older stores have neither an ordered run key nor execution links. Exercise
    // both forms of the same retry chain, without changing the raw run metadata.
    store
        .connection()
        .unwrap()
        .execute_batch(
            "DELETE FROM loop_items WHERE resource_type='automation_run_attempt';
         UPDATE loop_items SET parent_id=NULL,path=NULL WHERE resource_type='automation_run';",
        )
        .unwrap();
    let (history, more) = store
        .project_automation_run_page(&project.id, "workdays", None, 1)
        .unwrap();
    assert_eq!(history[0]["status"], "succeeded");
    assert!(more.is_none());
    assert_eq!(history, runs(&store, &project, "workdays"));
}
