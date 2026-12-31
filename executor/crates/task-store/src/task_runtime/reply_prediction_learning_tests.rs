use super::*;

fn temp_store() -> (tempfile::TempDir, LocalTaskStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
    (dir, store)
}

#[test]
fn defaults_to_disabled_for_fresh_and_migrated_databases() {
    let (_dir, store) = temp_store();
    let settings = store.reply_prediction_learning_settings().unwrap();
    assert_eq!(settings["enabled"], false);
    assert_eq!(settings["intervalHours"], DEFAULT_LEARNING_INTERVAL_HOURS);
    assert!(settings["model"].is_null());

    let report = store.reply_prediction_learning_report().unwrap();
    assert_eq!(report["settings"]["enabled"], false);
    assert_eq!(report["stats"]["totalSamples"], 0);
    assert_eq!(report["iterations"], 0);
    assert!(report["latest"].is_null());
}

#[test]
fn saves_settings_preserves_custom_instructions_and_undoes_revisions() {
    let (_dir, store) = temp_store();
    let saved = store
        .save_reply_prediction_learning_settings(&json!({
            "enabled": true,
            "intervalHours": 18,
            "model": {
                "modelName": "gpt-5",
                "modelType": "runtime",
                "executionModelId": "gpt-5",
                "executionModelType": "runtime"
            },
            "customInstructions": "永远用简短中文指令回复",
        }))
        .unwrap();
    assert_eq!(saved["enabled"], true);
    assert_eq!(saved["intervalHours"], 18);
    assert_eq!(saved["model"]["modelName"], "gpt-5");
    assert!(store
        .save_reply_prediction_learning_settings(&json!({"intervalHours": 0}))
        .is_err());
    assert!(store
        .save_reply_prediction_learning_settings(&json!({"intervalHours": 721}))
        .is_err());

    let sample_id = store
        .record_reply_prediction_sample(&json!({
            "taskId": "task-1",
            "turnId": "turn-1",
            "taskKind": "code",
            "assistantTail": "已完成修改，需要我跑测试吗？",
            "predicted": "好的，请运行单元测试并汇报结果。",
            "actual": "跑下测试",
            "outcome": "ignored",
            "styleVersion": 0,
        }))
        .unwrap();
    assert!(sample_id.starts_with("reply-prediction-sample:"));

    let samples = store.list_reply_prediction_samples(10).unwrap();
    assert_eq!(samples.len(), 1);
    let newest_at = samples[0]["createdAt"].as_str().unwrap().to_owned();
    assert_eq!(
        store.reply_prediction_learning_due_counts(None).unwrap(),
        (1, 1)
    );
    assert_eq!(
        store
            .reply_prediction_learning_due_counts(Some(&newest_at))
            .unwrap(),
        (0, 0)
    );

    store
        .record_reply_prediction_learning_round(
            &json!({
                "status": "applied",
                "baselineScore": 45.0,
                "candidateScore": 85.0,
                "sampleCount": 4,
                "reason": "收紧回复长度，去掉礼貌客套",
            }),
            Some("- 中文极简指令型，5-15字为主\n- 不使用客套语"),
            Some(&newest_at),
        )
        .unwrap();

    let report = store.reply_prediction_learning_report().unwrap();
    assert_eq!(report["iterations"], 1);
    assert_eq!(
        report["profile"]["customInstructions"],
        "永远用简短中文指令回复"
    );
    assert!(report["profile"]["content"]
        .as_str()
        .unwrap()
        .contains("极简指令"));
    assert_eq!(report["stats"]["newSamplesSinceLastRun"], 0);
    assert_eq!(report["revision"]["before"], "");

    let undone = store.undo_reply_prediction_style_revision().unwrap();
    assert_eq!(undone["content"], "");
    assert_eq!(undone["customInstructions"], "永远用简短中文指令回复");
    assert!(undone["previous"].is_null());

    let after_undo = store.reply_prediction_learning_report().unwrap();
    assert_eq!(after_undo["latest"]["status"], "reverted");
    assert!(after_undo["revision"].is_null());
}

#[test]
fn enforces_rolling_sample_capacity_and_clear() {
    let (_dir, store) = temp_store();
    for index in 0..(REPLY_PREDICTION_SAMPLE_CAPACITY + 5) {
        store
            .record_reply_prediction_sample(&json!({
                "taskId": format!("task-{index}"),
                "turnId": format!("turn-{index}"),
                "taskKind": "code",
                "assistantTail": "done",
                "predicted": "ok",
                "actual": format!("next-{index}"),
                "outcome": "ignored",
                "styleVersion": 0,
            }))
            .unwrap();
    }
    let samples = store.list_reply_prediction_samples(400).unwrap();
    assert_eq!(samples.len() as i64, REPLY_PREDICTION_SAMPLE_CAPACITY);
    assert_eq!(
        samples[0]["taskId"],
        format!("task-{}", REPLY_PREDICTION_SAMPLE_CAPACITY + 4)
    );

    store
        .clear_reply_prediction_learning_data(true, true)
        .unwrap();
    let report = store.reply_prediction_learning_report().unwrap();
    assert_eq!(report["stats"]["totalSamples"], 0);
    assert_eq!(report["iterations"], 0);
}

#[test]
fn fences_stale_sample_writes_and_inflight_distillation_after_clear_or_edit() {
    let (_dir, store) = temp_store();
    let enabled = store
        .save_reply_prediction_learning_and_report(&json!({"enabled": true}))
        .unwrap();
    let epoch_0 = enabled["settings"]["sampleEpoch"].as_i64().unwrap();
    let token_before_clear =
        ReplyPredictionLearningStateToken::from_snapshot(&enabled["settings"], &enabled["profile"]);

    // Sample matching live epoch succeeds.
    let sample = json!({
        "taskId": "task-1",
        "turnId": "turn-1",
        "taskKind": "code",
        "assistantTail": "已完成修改",
        "predicted": "继续",
        "actual": "跑下测试",
        "outcome": "ignored",
        "styleVersion": 0,
    });
    assert!(store
        .record_reply_prediction_sample_if_current(&sample, epoch_0)
        .unwrap()
        .is_some());

    // Clear bumps settings.version and sampleEpoch; stale sample & in-flight round must be rejected.
    let cleared = store
        .clear_reply_prediction_learning_and_report(true, true)
        .unwrap();
    assert_eq!(cleared["stats"]["totalSamples"], 0);
    assert!(cleared["settings"]["sampleEpoch"].as_i64().unwrap() > epoch_0);
    assert!(store
        .record_reply_prediction_sample_if_current(&sample, epoch_0)
        .unwrap()
        .is_none());
    assert!(store
        .record_reply_prediction_learning_round_if_current(
            &json!({"status": "applied", "sampleCount": 6, "checked": 2}),
            Some("stale style"),
            None,
            token_before_clear,
        )
        .unwrap()
        .is_none());
    let after_fenced = store.reply_prediction_learning_report().unwrap();
    assert_eq!(after_fenced["stats"]["totalSamples"], 0);
    assert_eq!(after_fenced["iterations"], 0);
    assert_eq!(after_fenced["profile"]["content"], "");

    // Failure recording exposes lastError without advancing watermark and clears on disable.
    let live_token = ReplyPredictionLearningStateToken::from_snapshot(
        &after_fenced["settings"],
        &after_fenced["profile"],
    );
    assert!(store
        .record_reply_prediction_learning_failure_if_current(
            "model_request_failed",
            "HTTP 500 upstream error",
            live_token,
        )
        .unwrap());
    let with_error = store.reply_prediction_learning_report().unwrap();
    assert_eq!(with_error["lastError"]["code"], "model_request_failed");
    assert!(with_error["profile"]["lastEvaluatedSampleAt"].is_null());

    let disabled = store
        .save_reply_prediction_learning_and_report(&json!({"enabled": false}))
        .unwrap();
    assert!(disabled["lastError"].is_null());
    // Queued sample after disable is rejected even with matching epoch.
    let live_epoch = disabled["settings"]["sampleEpoch"].as_i64().unwrap();
    assert!(store
        .record_reply_prediction_sample_if_current(&sample, live_epoch)
        .unwrap()
        .is_none());
}

#[test]
fn learning_report_uses_one_snapshot_during_a_concurrent_apply() {
    thread_local! {
        static WRITER: std::cell::Cell<Option<LocalTaskStore>> = const { std::cell::Cell::new(None) };
    }
    let (_dir, reader) = temp_store();
    WRITER.set(Some(LocalTaskStore::open(reader.path()).unwrap()));
    // Commit on a second WAL connection between the profile and history reads.
    reader.connection().unwrap().trace(Some(|sql| {
        if sql.contains(SAMPLE_TYPE) {
            if let Some(writer) = WRITER.take() {
                writer
                    .record_reply_prediction_learning_round(
                        &json!({"status": "applied"}),
                        Some("concise"),
                        None,
                    )
                    .unwrap();
            }
        }
    }));
    let during = reader.reply_prediction_learning_report().unwrap();
    reader.connection().unwrap().trace(None);
    let after = reader.reply_prediction_learning_report().unwrap();
    assert_eq!(after["latest"]["status"], "applied");
    assert_eq!(after["profile"]["content"], "concise");
    assert_eq!(during["profile"]["content"], "");
    assert_eq!(during["iterations"], 0);
    assert!(during["latest"].is_null());
}
