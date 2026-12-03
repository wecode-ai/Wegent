use super::*;

const OLD: &str = "2020-01-01T00:00:00Z";

fn role() -> Value {
    json!({"enabled":true,"enabledAfter":OLD,"collaboration":{
        "enabled":true,"allProjects":false,"projects":[{"id":"existing","store":"local"}],
        "excludedProjects":[],"tags":[]}})
}

fn boundary(role: &Value, id: &str, store: &str) -> Value {
    project_role(role, 7, id, store)["enabledAfter"].clone()
}

#[test]
fn project_intake_does_not_trust_saved_dispatch_flags() {
    let mut saved = role();
    saved["manual"] = json!(true);
    saved["intakeRouted"] = json!(true);
    saved["recoveringDispatch"] = json!(true);
    saved["triggerCommentId"] = json!("untrusted-comment");
    saved["triggerMessage"] = json!("untrusted-message");
    let config = project_role(&saved, 7, "existing", "local");
    for key in [
        "manual",
        "intakeRouted",
        "recoveringDispatch",
        "triggerCommentId",
        "triggerMessage",
    ] {
        assert!(
            config.get(key).is_none(),
            "{key} must come from trusted dispatch"
        );
    }
    assert_eq!(config["userId"], 7);
    assert_eq!(config["projectId"], "existing");
    assert_eq!(config["enabledAfter"], OLD);
    assert!(role_project_matches(&saved, "existing", "local"));
    assert!(!role_project_matches(&saved, "other", "local"));
}

#[test]
fn project_intake_new_connections_do_not_inherit_role_age_or_client_timestamps() {
    let previous = role();
    let mut next = previous.clone();
    next["collaboration"]["projects"] = json!([
        {"id":"existing","store":"local"}, {"id":"new","store":"local"},
        {"id":"new","store":"cloud"}]);
    next["projectBoundaries"] = json!([{"id":"new","store":"local","enabledAfter":OLD}]);
    stamp_project_enabled(&mut next, &previous);
    assert_eq!(boundary(&next, "existing", "local"), OLD);
    for store in ["local", "cloud"] {
        assert_ne!(boundary(&next, "new", store), OLD);
    }
    let saved = next.clone();
    next["prompt"] = json!("Updated instructions");
    stamp_project_enabled(&mut next, &saved);
    assert_eq!(next["collaboration"], saved["collaboration"]);
    assert_eq!(next["projectBoundaries"], saved["projectBoundaries"]);
}

#[test]
fn project_intake_reconnecting_and_reenabling_reset_only_affected_boundaries() {
    let previous = role();
    let mut disconnected = previous.clone();
    disconnected["collaboration"]["projects"] = json!([]);
    stamp_project_enabled(&mut disconnected, &previous);
    let mut reconnected = previous.clone();
    stamp_project_enabled(&mut reconnected, &disconnected);
    assert_ne!(boundary(&reconnected, "existing", "local"), OLD);
    for field in ["enabled", "collaboration"] {
        let mut disabled = previous.clone();
        if field == "enabled" {
            disabled["enabled"] = json!(false);
        } else {
            disabled["collaboration"]["enabled"] = json!(false);
        }
        let mut enabled = previous.clone();
        stamp_project_enabled(&mut enabled, &disabled);
        assert_ne!(boundary(&enabled, "existing", "local"), OLD);
    }
}

#[test]
fn project_intake_all_projects_preserves_existing_scope_and_resets_expanded_scope() {
    let previous = role();
    let mut all = previous.clone();
    all["collaboration"]["allProjects"] = json!(true);
    stamp_project_enabled(&mut all, &previous);
    assert_eq!(boundary(&all, "existing", "local"), OLD);
    assert_ne!(boundary(&all, "new", "local"), OLD);
    let mut excluded = all.clone();
    excluded["collaboration"]["excludedProjects"] = json!([{"id":"new","store":"local"}]);
    stamp_project_enabled(&mut excluded, &all);
    let mut restored = excluded.clone();
    restored["collaboration"]["excludedProjects"] = json!([]);
    // Establish a distinguishable old default without relying on wall-clock sleeps.
    excluded["enabledAfter"] = json!(OLD);
    stamp_project_enabled(&mut restored, &excluded);
    assert_ne!(boundary(&restored, "new", "local"), OLD);
    assert_eq!(boundary(&restored, "existing", "local"), OLD);
}

#[test]
fn project_intake_both_save_paths_persist_the_same_project_boundary() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&path).unwrap();
    let mut personal = store.personal_stand_in(7, "mac").unwrap();
    let mut initial = empty_role("default", "mac");
    initial["enabled"] = json!(true);
    initial["collaboration"] = role()["collaboration"].clone();
    personal["roles"] = json!([initial]);
    let saved = store.save_personal_stand_in(7, "mac", personal).unwrap();
    let old_boundary = boundary(&saved["roles"][0], "existing", "local");
    let mut config = project_role(&saved["roles"][0], 7, "new", "cloud");
    config["enabledAfter"] = json!(OLD);
    let connected = store.save_stand_in_settings("new", 7, config).unwrap();
    assert_ne!(connected["enabledAfter"], OLD);
    let reopened = LocalTaskStore::open(&path).unwrap();
    let persisted = reopened.personal_stand_in(7, "mac").unwrap();
    assert_eq!(
        boundary(&persisted["roles"][0], "new", "cloud"),
        connected["enabledAfter"]
    );
    assert_eq!(
        boundary(&persisted["roles"][0], "existing", "local"),
        old_boundary
    );
}

#[test]
fn independent_issue_intake_keeps_its_own_enable_boundary() {
    let previous = role();
    let mut enabled = previous.clone();
    enabled["collaboration"]["includeIndependentIssues"] = json!(true);
    stamp_project_enabled(&mut enabled, &previous);
    assert_eq!(boundary(&enabled, "existing", "local"), OLD);
    assert!(enabled["independentIssuesEnabledAfter"].is_string());
    assert_ne!(enabled["independentIssuesEnabledAfter"], OLD);

    enabled["independentIssuesEnabledAfter"] = json!(OLD);
    let mut renamed = enabled.clone();
    renamed["name"] = json!("Triage");
    stamp_project_enabled(&mut renamed, &enabled);
    assert_eq!(renamed["independentIssuesEnabledAfter"], OLD);

    let mut paused = enabled.clone();
    paused["collaboration"]["includeIndependentIssues"] = json!(false);
    stamp_project_enabled(&mut paused, &enabled);
    assert!(paused["independentIssuesEnabledAfter"].is_null());
    stamp_project_enabled(&mut renamed, &paused);
    assert_ne!(renamed["independentIssuesEnabledAfter"], OLD);
}

#[test]
fn enabling_a_previous_trigger_keeps_its_boundary_separate_from_the_existing_trigger() {
    let mut saved = role();
    saved["collaboration"]["projectTrigger"] = json!("assignment");
    saved["collaboration"]["participatingTrigger"] = json!("mention");
    let mut changed = saved.clone();
    changed["collaboration"]["projectTrigger"] = json!("both");
    changed["issueTriggerBoundaries"]["projectTrigger"]["mention"] = json!(OLD);
    stamp_project_enabled(&mut changed, &saved);

    let boundaries = &changed["issueTriggerBoundaries"];
    assert!(boundaries["projectTrigger"]["assignment"].is_null());
    assert!(boundaries["projectTrigger"]["mention"].is_string());
    assert_ne!(boundaries["projectTrigger"]["mention"], OLD);
    assert!(boundaries["participatingTrigger"].is_null());
    assert_eq!(boundary(&changed, "existing", "local"), OLD);
}

#[test]
fn comment_modes_keep_distinct_activation_boundaries_and_do_not_replay_on_expansion() {
    let previous = role();
    let mut following = previous.clone();
    following["collaboration"]["projectCommentMode"] = json!("following");
    following["issueCommentBoundaries"]["projectCommentMode"]["following"] = json!(OLD);
    stamp_project_enabled(&mut following, &previous);
    assert!(
        issue_comment_mode_enabled_after(&following, "projectCommentMode", "following").is_some()
    );
    assert_ne!(
        issue_comment_mode_enabled_after(&following, "projectCommentMode", "following"),
        Some(OLD)
    );
    assert!(issue_comment_mode_enabled_after(&following, "projectCommentMode", "all").is_none());
    following["issueCommentBoundaries"]["projectCommentMode"]["following"] = json!(OLD);

    let mut all = following.clone();
    all["collaboration"]["projectCommentMode"] = json!("all");
    all["collaboration"]["participatingCommentMode"] = json!("all");
    stamp_project_enabled(&mut all, &following);
    assert_eq!(
        issue_comment_mode_enabled_after(&all, "projectCommentMode", "following"),
        Some(OLD)
    );
    assert!(
        issue_comment_mode_enabled_after(&all, "projectCommentMode", "all")
            .is_some_and(|cutoff| cutoff > OLD)
    );
    assert!(issue_comment_mode_enabled_after(&all, "participatingCommentMode", "all").is_none());

    let mut narrowed = all.clone();
    narrowed["collaboration"]["projectCommentMode"] = json!("following");
    stamp_project_enabled(&mut narrowed, &all);
    assert_eq!(
        issue_comment_mode_enabled_after(&narrowed, "projectCommentMode", "following"),
        Some(OLD)
    );
    assert!(issue_comment_mode_enabled_after(&narrowed, "projectCommentMode", "all").is_none());

    let mut disabled = all.clone();
    disabled["enabled"] = json!(false);
    stamp_project_enabled(&mut disabled, &all);
    assert!(disabled.get("issueCommentBoundaries").is_none());
    stamp_project_enabled(&mut following, &disabled);
    assert!(
        issue_comment_mode_enabled_after(&following, "projectCommentMode", "following")
            .is_some_and(|cutoff| cutoff > OLD)
    );
}

#[test]
fn independent_comments_and_mentions_are_opted_in_separately_from_assignments() {
    let mut previous = role();
    previous["collaboration"]["includeIndependentIssues"] = json!(true);
    previous["independentIssuesEnabledAfter"] = json!(OLD);
    assert!(IssueIntakeTrigger::Assignment.matches(&previous, "independentTrigger"));
    assert!(!IssueIntakeTrigger::Mention.matches(&previous, "independentTrigger"));
    assert!(issue_comment_mode_enabled_after(&previous, "independentCommentMode", "all").is_none());

    let mut next = previous.clone();
    next["collaboration"]["independentTrigger"] = json!("both");
    next["collaboration"]["independentCommentMode"] = json!("all");
    assert!(valid_collaboration(&next["collaboration"]));
    stamp_project_enabled(&mut next, &previous);
    assert_eq!(next["independentIssuesEnabledAfter"], OLD);
    assert!(IssueIntakeTrigger::Mention.matches(&next, "independentTrigger"));
    assert!(next["issueTriggerBoundaries"]["independentTrigger"]["mention"].is_string());
    assert!(issue_comment_mode_enabled_after(&next, "independentCommentMode", "all").is_some());
    next["collaboration"]["independentCommentMode"] = json!("unknown");
    assert!(!valid_collaboration(&next["collaboration"]));
}
