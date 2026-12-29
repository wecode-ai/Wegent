use super::*;
#[tokio::test]
async fn batch_checks_script_once_for_three_deletions() {
    for cached in [true, false] {
        let redis = if cached {
            ScriptCapture::default()
        } else {
            ScriptCapture::missing_digest()
        };
        let events = [1, 2, 3].map(|subtask_id| SubtaskMetricEvent {
            subtask_id,
            created_at: at(16, 10, 56, 4),
            failed: false,
            state_changed_at: at(16, 10, 56, 5),
            message: None,
            record_total: false,
            sync_failure: true,
        });
        record_events(&redis, &events).await.unwrap();
        let captured = redis.captured();
        let start = if cached { 1 } else { 2 };
        assert_eq!(captured.len(), start + 3);
        assert_eq!(captured[0].1[0], "EXISTS");
        if !cached {
            assert_eq!(captured[1].1[0], "LOAD");
        }
        for (i, cmd) in captured[start..].iter().enumerate() {
            assert_eq!(cmd.0, "EVALSHA");
            assert_eq!(cmd.1[9], (i + 1).to_string());
        }
    }
}
/// A server that lost the script is loaded before the sync runs.
#[tokio::test]
async fn a_missing_digest_is_loaded_before_the_sync() {
    let redis = ScriptCapture::missing_digest();
    let event = SubtaskMetricEvent {
        subtask_id: 7,
        created_at: at(16, 10, 56, 4),
        failed: true,
        state_changed_at: at(16, 10, 56, 5),
        message: Some("execution failed".to_string()),
        record_total: false,
        sync_failure: true,
    };
    record_events(&redis, std::slice::from_ref(&event))
        .await
        .expect("metrics published");
    let captured = redis.captured();
    assert_eq!(captured.len(), 3, "{captured:?}");
    assert_eq!(captured[0].0, "SCRIPT");
    assert_eq!(captured[0].1[0], "EXISTS");
    assert_eq!(captured[1].0, "SCRIPT");
    assert_eq!(captured[1].1[0], "LOAD");
    assert_eq!(captured[1].1[1], SYNC_FAILURE_SCRIPT);
    assert_eq!(captured[2].0, "EVALSHA");
    assert_eq!(captured[2].1[0], sync_failure_sha1());
    // digest, numkeys, seven keys, then ARGV[1..9].
    assert_eq!(captured[2].1.len(), 18, "{:?}", captured[2].1);
    assert_eq!(captured[2].1[10], "1");
    assert_eq!(
        captured[2].1[11],
        failure_reason_id(Some("execution failed"))
    );
    assert_eq!(captured[2].1[12], "execution failed");
}
