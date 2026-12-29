//! Bounded per-work timing, status and display targets. No transcripts or prompts.
use super::{response::RuntimeTaskLink, stand_in_result::has_result_recipient};
use serde_json::{json, Value};

const WEEK_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const MAX_RUNS: usize = 32;

pub(super) fn start(link: &mut RuntimeTaskLink, at: i64) {
    if has_result_recipient(link) && link.runtime_handle["origin"]["initiatedBy"] == "stand_in" {
        link.runtime_handle["standInTiming"] = json!({"start":at, "wait":0});
    }
}

// Count only blocking interactions. Async questions may run concurrently with work.
pub(super) fn interaction(link: &mut RuntimeTaskLink, at: i64, status: Option<&str>) {
    let Some(timing) = link
        .runtime_handle
        .get_mut("standInTiming")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if let Some(since) = timing.remove("waitingSince").and_then(|v| v.as_i64()) {
        let wait = timing
            .get("wait")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        timing.insert(
            "wait".into(),
            json!(wait.saturating_add(at.saturating_sub(since).max(0))),
        );
    }
    if matches!(status, Some("waitingForApproval" | "waitingForUserInput")) {
        timing.insert("waitingSince".into(), json!(at));
    }
}

pub(super) fn finish(link: &mut RuntimeTaskLink, status: &str, at: i64, detail: Option<Value>) {
    interaction(link, at, None);
    let handle = &mut link.runtime_handle;
    let Some(timing) = handle
        .as_object_mut()
        .and_then(|h| h.remove("standInTiming"))
    else {
        return;
    };
    let Some(start) = timing["start"]
        .as_i64()
        .filter(|&start| start > 0 && start <= at)
    else {
        return;
    };
    let wait = timing["wait"]
        .as_i64()
        .unwrap_or_default()
        .clamp(0, at - start);
    let mut runs = handle
        .get_mut("standInRuns")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    runs.retain(|row| {
        row[1]
            .as_i64()
            .is_some_and(|end| end > at.saturating_sub(WEEK_MS))
    });
    if runs.len() >= MAX_RUNS {
        let discard = runs.len() + 1 - MAX_RUNS;
        handle["standInTruncatedAt"] = runs[discard - 1][1].clone();
        runs.drain(..discard);
    }
    // The list projection exposes only the latest row and a history marker.
    let mut row = vec![json!(start), json!(at), json!(wait), json!(status)];
    row.extend(detail);
    runs.push(Value::Array(row));
    handle["standInRuns"] = Value::Array(runs);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resumed_issue_keeps_separate_runs_and_only_blocking_waits() {
        let mut task = RuntimeTaskLink::new_pending("issue".into(), ".".into(), "Issue".into());
        task.runtime_handle = json!({"origin":{"type":"issue_dispatch","initiatedBy":"stand_in"},
            "executionRequest":{"standInReportTo":{"userId":7}}});
        start(&mut task, 100);
        interaction(&mut task, 110, Some("waitingForApproval"));
        interaction(&mut task, 150, None);
        interaction(&mut task, 160, Some("awaiting_user_reply"));
        finish(&mut task, "done", 200, None);
        finish(&mut task, "done", 201, None);
        start(&mut task, 500);
        finish(&mut task, "failed", 600, None);
        assert_eq!(
            task.runtime_handle["standInRuns"],
            json!([[100, 200, 40, "done"], [500, 600, 0, "failed"]])
        );
        let summary = task.list_summary();
        assert!(summary.runtime_handle.get("standInRuns").is_none());
        assert_eq!(
            summary.runtime_handle["standInLastRun"],
            json!([500, 600, 0, "failed"])
        );
        assert_eq!(summary.runtime_handle["standInPreviousAt"], 200);
        start(&mut task, WEEK_MS + 700);
        finish(&mut task, "done", WEEK_MS + 800, None);
        assert_eq!(
            task.runtime_handle["standInRuns"].as_array().unwrap().len(),
            1
        );
    }
}
