use super::*;

#[test]
fn feedback_filters_passive_ai_and_respects_exact_cross_conversation_origin() {
    let subscription = json!({"userId":7,"roleId":"coordinator","taskId":"parent"});
    let role = json!({"id":"coordinator","enabled":true});
    let mut feedback = json!({"issueId":"issue","commentId":"comment","projectStore":"local","projectId":"project","body":"Additional details","generationSource":"human","publicationSource":"human","actorUserId":"7"});
    assert_eq!(
        explicit_delivery(&subscription, &role, &feedback).unwrap()["taskId"],
        "parent"
    );
    feedback["generationSource"] = json!("ai");
    feedback["publicationSource"] = json!("ai");
    feedback["standIn"] = json!({"userId":7,"roleId":"coordinator","taskId":"child"});
    feedback["automationDepth"] = json!(2);
    assert!(explicit_delivery(&subscription, &role, &feedback).is_none());
    feedback["replyToStandIn"] = json!({"userId":7,"taskId":"parent"});
    assert_eq!(
        explicit_delivery(&subscription, &role, &feedback).unwrap()["reason"],
        "reply"
    );
    feedback["automationDepth"] = json!(4);
    assert!(explicit_delivery(&subscription, &role, &feedback).is_none());
    assert!(!passive::comment_can_wake(
        &feedback,
        7,
        "coordinator",
        "parent",
        true
    ));
    feedback["publicationSource"] = json!("human");
    assert!(explicit_delivery(&subscription, &role, &feedback).is_some());
    assert!(passive::comment_can_wake(
        &feedback,
        7,
        "coordinator",
        "parent",
        true
    ));
    assert!(!passive::comment_can_wake(
        &feedback,
        7,
        "coordinator",
        "parent",
        false
    ));
    feedback["automationDepth"] = json!(1);
    feedback["standIn"]["taskId"] = json!("parent");
    assert!(explicit_delivery(&subscription, &role, &feedback).is_none());
}

#[test]
fn shared_source_reads_from_earliest_cursor_and_keeps_activation_boundaries() {
    let source = json!({"store":"cloud","kind":"issue","id":"issue"});
    let consumers = vec![
        json!({"source":source,"cursor":12,"activation":"2026-12-02T00:00:00Z"}),
        json!({"source":source,"cursor":10,"activation":"2026-12-02T00:00:01Z"}),
        json!({"source":source,"cursor":null,"activation":"2026-12-02T00:00:01Z"}),
        json!({"source":source,"cursor":null,"activation":"2026-12-02T00:00:02Z"}),
    ];
    let active = source_queries(&consumers, false, false);
    let (query, owners) = active.values().next().unwrap();
    assert_eq!(query["after"], 10);
    assert_eq!(owners.len(), 2);
    let baseline = source_queries(&consumers, false, true);
    let (query, owners) = baseline.values().next().unwrap();
    assert_eq!(query["since"], "2026-12-02T00:00:01Z");
    assert_eq!(owners.len(), 2);
    let gap = json!({"throughCursor": 11, "throughCreatedAt": "2026-12-02T00:00:01Z"});
    // One shared page is read at the lowest cursor; only a consumer
    // whose own cursor or activation missed that prefix needs attention.
    assert!(retention_gap_for_subscription(&consumers[0], &gap).is_none());
    assert_eq!(
        retention_gap_for_subscription(&consumers[1], &gap),
        Some(&gap)
    );
    assert_eq!(
        retention_gap_for_subscription(&consumers[2], &gap),
        Some(&gap)
    );
    assert!(retention_gap_for_subscription(&consumers[3], &gap).is_none());
}
