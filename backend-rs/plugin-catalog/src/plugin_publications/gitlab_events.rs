// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project-bound GitLab event deduplication and publication state transitions.
use super::sql::{REQUEST_COLUMNS, REVISION_COLUMNS, RequestRow};
use brz_mysql::{
    FromMysqlRow, Json, MysqlIsolationLevel, MysqlResult, MysqlService, MysqlTransaction,
    MysqlTransactionOptions,
};
use chrono::NaiveDateTime;
use serde_json::{Value, json};

#[derive(Debug, Default, FromMysqlRow)]
struct Revision {
    #[mysql(rename = "plugin_publication_revisions_id")]
    id: i64,
    #[mysql(rename = "plugin_publication_revisions_request_id")]
    request_id: i64,
    #[mysql(rename = "plugin_publication_revisions_status")]
    status: String,
    #[mysql(rename = "plugin_publication_revisions_commit_sha")]
    commit: String,
    #[mysql(rename = "plugin_publication_revisions_snapshot_sha256")]
    snapshot: String,
    #[mysql(rename = "plugin_publication_revisions_source_tree_sha256")]
    tree: String,
    #[mysql(rename = "plugin_publication_revisions_pipeline_status")]
    pipeline: String,
    #[mysql(rename = "plugin_publication_revisions_pipeline_id")]
    pipeline_id: i64,
    #[mysql(rename = "plugin_publication_revisions_pipeline_url")]
    pipeline_url: String,
    #[mysql(rename = "plugin_publication_revisions_merge_request_status")]
    mr_status: String,
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn positive(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| text(v).trim().parse().ok())
        .filter(|n| *n > 0)
}

fn branch(reference: &str) -> Option<(i64, i64, &str)> {
    let name = reference.strip_prefix("refs/heads/").unwrap_or(reference);
    let (request, revision) = name.strip_prefix("wework/publication-")?.split_once("-r")?;
    for part in [request, revision] {
        if part.starts_with('0') || !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
    }
    Some((request.parse().ok()?, revision.parse().ok()?, name))
}

async fn locate(
    tx: &mut impl MysqlTransaction,
    project: &str,
    payload: &Value,
) -> MysqlResult<Option<Revision>> {
    let attrs = &payload["object_attributes"];
    let mr = &payload["merge_request"];
    let mr = if mr.as_object().is_some_and(|o| !o.is_empty()) {
        mr
    } else {
        attrs
    };
    let select = format!("SELECT {REVISION_COLUMNS} FROM plugin_publication_revisions WHERE ");
    if let Some(iid) = positive(&mr["iid"]) {
        return tx.fetch_optional(format!("{select}plugin_publication_revisions.gitlab_project_id = ? AND plugin_publication_revisions.merge_request_iid = ? LIMIT 1"),(project,iid)).await;
    }
    let mut reference = text(&attrs["ref"]);
    if reference.is_empty() {
        reference = text(&payload["ref"])
    }
    let Some((request, revision, name)) = branch(reference) else {
        return Ok(None);
    };
    tx.fetch_optional(format!("{select}plugin_publication_revisions.request_id = ? AND plugin_publication_revisions.revision = ? AND plugin_publication_revisions.gitlab_project_id = ? AND plugin_publication_revisions.source_branch = ? LIMIT 1"),(request,revision,project,name)).await
}

fn rank(s: &str) -> Option<u8> {
    match s.trim().to_ascii_lowercase().as_str() {
        "created" => Some(0),
        "pending" => Some(1),
        "running" => Some(2),
        "success" | "failed" | "canceled" => Some(3),
        _ => None,
    }
}

fn valid_digest(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn matches_pipeline(r: &Revision, attrs: &Value) -> bool {
    let Some(id) = positive(&attrs["id"]) else {
        return false;
    };
    let sha = text(&attrs["sha"]).trim().to_ascii_lowercase();
    let Some(next) = rank(text(&attrs["status"])) else {
        return false;
    };
    valid_digest(&sha, 40)
        && r.commit.trim().eq_ignore_ascii_case(&sha)
        && valid_digest(&r.snapshot, 64)
        && valid_digest(&r.tree, 64)
        && (id > r.pipeline_id
            || (id == r.pipeline_id && rank(&r.pipeline).is_none_or(|old| next > old)))
}

fn transition(current: &str, r: &Revision, name: &str, attrs: &Value) -> Option<&'static str> {
    let name = name.to_lowercase();
    let next = if name.contains("merge request") {
        let state = text(&attrs["state"]);
        let action = text(&attrs["action"]);
        if state == "merged" || action == "merge" {
            "merged"
        } else if state == "closed" || action == "close" {
            "closed"
        } else if state == "opened" || matches!(action, "open" | "reopen") {
            "draft_mr_open"
        } else {
            return None;
        }
    } else if name.contains("pipeline") && matches_pipeline(r, attrs) {
        match text(&attrs["status"]) {
            "running" | "pending" | "created" => "ci_running",
            "success" => "merge_ready",
            "failed" | "canceled" => "code_changes_requested",
            _ => return None,
        }
    } else {
        return None;
    };
    let allowed = match current {
        "admin_accepted" | "materializing" => matches!(next, "draft_mr_open" | "merged" | "closed"),
        "draft_mr_open" => true,
        "ci_running" | "code_changes_requested" => next != "draft_mr_open",
        "merge_ready" => matches!(next, "merge_ready" | "merged" | "closed"),
        _ => false,
    };
    allowed.then_some(next)
}

fn clipped(value: &Value, max: usize) -> String {
    text(value).trim().chars().take(max).collect()
}

fn failures(payload: &Value) -> Vec<Value> {
    payload["builds"]
        .as_array()
        .into_iter()
        .flatten()
        .take(50)
        .filter_map(|build| {
            let status = text(&build["status"]).trim().to_lowercase();
            let job = clipped(&build["name"], 200);
            if !matches!(status.as_str(), "failed" | "canceled") || job.is_empty() {
                return None;
            }
            let mut detail = json!({"jobName":job,"status":status});
            for (key, field, len) in [("stage", "stage", 200), ("reason", "failure_reason", 500)] {
                let value = clipped(&build[field], len);
                if !value.is_empty() {
                    detail[key] = json!(value)
                }
            }
            let url = if text(&build["web_url"]).is_empty() {
                &build["url"]
            } else {
                &build["web_url"]
            };
            let url = clipped(url, 2000);
            if url.starts_with("https://") || url.starts_with("http://") {
                detail["jobUrl"] = json!(url)
            }
            Some(detail)
        })
        .collect()
}

struct Event {
    kind: &'static str,
    actor: &'static str,
    author: String,
    message: String,
    payload: Value,
}
fn project_event(name: &str, payload: &Value, status: &str, reason: &str) -> Event {
    let mut event = Event {
        kind: "gitlab.event_received",
        actor: "gitlab",
        author: String::new(),
        message: format!("GitLab event synchronized: {name}"),
        payload: json!({"eventName":name,"state":status}),
    };
    if !reason.is_empty() {
        event.kind = "gitlab.event_ignored";
        event.message = format!("GitLab event ignored: {name}");
    } else if status == "code_changes_requested" {
        event.kind = "gitlab.pipeline_failed";
        event.actor = "pipeline";
        event.message = "GitLab Pipeline did not pass".into();
        event.payload["pipelineStatus"] = payload["object_attributes"]["status"].clone();
        event.payload["failureDetails"] = json!(failures(payload));
    } else if status == "closed" {
        event.kind = "gitlab.merge_request_closed";
        event.author = ["name", "username"]
            .into_iter()
            .map(|key| clipped(&payload["user"][key], 200))
            .find(|v| !v.is_empty())
            .unwrap_or_default();
        event.message = "GitLab merge request was closed without a supplied reason".into();
        event.payload["reasonProvided"] = json!(false);
    }
    event.payload["reason"] = json!(reason);
    event
}

async fn now(_site: &'static str) -> MysqlResult<NaiveDateTime> {
    Ok(chrono::Utc::now().naive_utc())
}

async fn seen(tx: &mut impl MysqlTransaction, key: &str) -> MysqlResult<bool> {
    let row:Option<(i64,)>=tx.fetch_optional("SELECT plugin_publication_events.id AS plugin_publication_events_id FROM plugin_publication_events WHERE plugin_publication_events.external_event_id = ? LIMIT 1",(key,)).await?;
    Ok(row.is_some())
}

async fn apply(
    tx: &mut impl MysqlTransaction,
    r: &Revision,
    status: &str,
    attrs: &Value,
) -> MysqlResult<()> {
    if matches!(status, "merged" | "draft_mr_open" | "closed") {
        let mr = [text(&attrs["state"]), text(&attrs["action"])]
            .into_iter()
            .find(|v| !v.is_empty())
            .unwrap_or_default();
        let commit = if status == "merged" {
            [
                text(&attrs["merge_commit_sha"]),
                text(&attrs["last_commit"]["id"]),
            ]
            .into_iter()
            .find(|v| !v.is_empty())
            .unwrap_or(&r.commit)
        } else {
            &r.commit
        };
        if r.status != status || r.mr_status != mr || r.commit != commit {
            tx.execute("UPDATE plugin_publication_revisions SET status=?, merge_request_status=?, commit_sha=?, updated_at=? WHERE plugin_publication_revisions.id = ?",
            (status,mr,commit,now("plugins.gitlab.revision").await?,r.id)).await?;
        }
    } else {
        let url = text(&attrs["url"]);
        let url = if url.is_empty() {
            r.pipeline_url.as_str()
        } else {
            url
        };
        tx.execute("UPDATE plugin_publication_revisions SET status=?, pipeline_id=?, pipeline_url=?, pipeline_status=?, updated_at=? WHERE plugin_publication_revisions.id = ?",
            (status,positive(&attrs["id"]).unwrap_or(r.pipeline_id),url,text(&attrs["status"]),now("plugins.gitlab.revision").await?,r.id)).await?;
    }
    Ok(())
}

pub(crate) async fn record(
    db: &MysqlService,
    project: &str,
    name: &str,
    id: &str,
    payload: &Value,
) -> MysqlResult<Option<(i64, String)>> {
    let key = format!("gitlab:{id}");
    db.with_transaction_options(MysqlTransactionOptions::default().with_isolation_level(MysqlIsolationLevel::ReadCommitted),async |tx|{
        if seen(tx,&key).await?{return Ok(None)}
        let Some(found)=locate(tx,project,payload).await? else{return Ok(None)};
        let request:Option<RequestRow>=tx.fetch_optional(format!("SELECT {REQUEST_COLUMNS} FROM plugin_publication_requests WHERE plugin_publication_requests.id = ? LIMIT 1 FOR UPDATE"),(found.request_id,)).await?;
        let Some(request)=request else{return Ok(None)};
        if seen(tx,&key).await?{return Ok(None)}
        let revision:Option<Revision>=tx.fetch_optional(format!("SELECT {REVISION_COLUMNS} FROM plugin_publication_revisions WHERE plugin_publication_revisions.id = ? AND plugin_publication_revisions.request_id = ? LIMIT 1 FOR UPDATE"),(found.id,request.id)).await?;
        let Some(r)=revision else{return Ok(None)};
        let current=request.aggregate_status.as_str();
        let attrs=&payload["object_attributes"];
        let (next,reason)=if request.current_revision_id!=r.id{(None,"stale_revision")}
        else if matches!(current,"published"|"withdrawn"|"closed"|"merged"|"publishing"|"publish_failed"){(None,"terminal_or_release_state")}
        else if let Some(target)=transition(current,&r,name,attrs){(Some(target),"")}
        else{(None,"non_monotonic_or_unsupported")};
        let event=project_event(name,payload,next.unwrap_or(&r.status),reason);
        tx.execute("INSERT INTO plugin_publication_events (revision_id, event_type, actor_type, actor_id, actor_name, message, payload_json, external_event_id, created_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)",
          (r.id,event.kind,event.actor,event.author,event.message.chars().take(1000).collect::<String>(),Json(event.payload),key.as_str(),now("plugins.gitlab.event").await?)).await?;
        if let Some(target)=next{
            if current!=target{
                tx.execute("UPDATE plugin_publication_requests SET aggregate_status=?, updated_at=? WHERE plugin_publication_requests.id = ?",(target,now("plugins.gitlab.request").await?,request.id)).await?;
            }
            apply(tx,&r,target,attrs).await?;
        }
        Ok(Some((request.id,next.unwrap_or(current).to_owned())))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_branch_and_mr_transitions() {
        assert_eq!(
            branch("refs/heads/wework/publication-9-r4"),
            Some((9, 4, "wework/publication-9-r4"))
        );
        assert!(branch("wework/publication-09-r4").is_none());
        let revision = Revision::default();
        let merged = json!({"action":"merge"});
        assert_eq!(
            transition("admin_accepted", &revision, "Merge Request Hook", &merged),
            Some("merged")
        );
        assert_eq!(
            transition(
                "merged",
                &revision,
                "Merge Request Hook",
                &json!({"action":"close"})
            ),
            None
        );
    }
    #[test]
    fn pipeline_cannot_regress_or_cross_revisions() {
        let mut r = Revision {
            pipeline_id: 2,
            commit: "a".repeat(40),
            snapshot: "b".repeat(64),
            tree: "c".repeat(64),
            pipeline: "running".into(),
            ..Default::default()
        };
        let mut attrs = json!({"id":2,"sha":r.commit,"status":"failed"});
        assert_eq!(
            transition("ci_running", &r, "Pipeline Hook", &attrs),
            Some("code_changes_requested")
        );
        r.pipeline = "success".into();
        assert!(!matches_pipeline(&r, &attrs));
        attrs["id"] = json!(3);
        assert!(matches_pipeline(&r, &attrs));
        attrs["sha"] = json!("f".repeat(40));
        assert!(!matches_pipeline(&r, &attrs));
    }
    #[test]
    fn audit_payload_excludes_unrelated_build_fields() {
        let payload = json!({"builds":[{"name":" test ","status":"failed","url":"file:///tmp/log","trace":"text"},{"name":"skip","status":"success"}]});
        assert_eq!(
            failures(&payload),
            vec![json!({"jobName":"test","status":"failed"})]
        );
        assert_eq!(
            project_event("Pipeline Hook", &payload, "closed", "stale_revision").kind,
            "gitlab.event_ignored"
        );
    }
}
