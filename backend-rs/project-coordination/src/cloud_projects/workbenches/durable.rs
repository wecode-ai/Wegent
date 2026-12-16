// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Declarative background actions. Never execute code from a release.
use super::*;
use brz_mysql::{MysqlResult, MysqlService};

pub(super) fn valid_manifest(manifest: &Value) -> bool {
    let Some(actions) = manifest.get("actions") else {
        return true;
    };
    let mut names = std::collections::HashSet::new();
    let mut events = std::collections::HashSet::new();
    actions.as_array().is_some_and(|items| {
        items.len() <= 64
            && items.iter().all(|a| {
                a["provider"] == "data.put"
                    && field(a, "collection", 100).is_ok()
                    && field(a, "name", 100).is_ok_and(|name| names.insert(name))
                    && (a.get("event").is_none()
                        || field(a, "event", 100).is_ok_and(|event| events.insert(event)))
            })
    })
}

#[derive(FromMysqlRow)]
struct Binding {
    revision: i64,
    grant_revision: i64,
    manifest: Json<Value>,
}

async fn authorized(
    tx: &mut impl MysqlTransaction,
    project: i64,
    installation: &str,
) -> MysqlResult<Option<Binding>> {
    tx.fetch_optional(
        "SELECT i.revision,g.revision AS grant_revision,r.manifest
         FROM project_workbench_installations i
         JOIN project_workbench_grants g ON g.app_id=i.app_id AND g.project_id=i.project_id
         JOIN project_workbench_releases r ON r.id=i.release_id AND r.app_id=i.app_id
         WHERE i.id=? AND i.project_id=? AND i.enabled=1 AND i.archived=0
           AND g.enabled=1 AND r.withdrawn=0 AND r.scan_status='passed'
           AND JSON_CONTAINS(i.config->'$.approved',JSON_QUOTE('actions.run'))
           AND JSON_CONTAINS(i.config->'$.approved',JSON_QUOTE('data.write'))
         FOR SHARE",
        (installation, project),
    )
    .await
}

fn receipt_id(project: i64, user: i32, installation: &str, key: &str) -> String {
    let bytes = json!([project, user, installation, key]).to_string();
    format!("{:x}", Sha256::digest(bytes))
}

fn resolve<'a>(manifest: &'a Value, request: &Value) -> Option<&'a Value> {
    let selector = match (request.get("name"), request.get("event")) {
        (Some(_), None) => "name",
        (None, Some(_)) => "event",
        _ => return None,
    };
    let key = field(request, selector, 100).ok()?;
    manifest["actions"]
        .as_array()?
        .iter()
        .find(|a| a["provider"] == "data.put" && a[selector] == key)
}

#[derive(serde::Deserialize)]
struct ReceiptQuery {
    id: String,
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id/workbenches/:installation_id/actions", group=project_coordination)]
async fn action_status(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    installation_id: &str,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<ReceiptQuery>,
) -> Result<Value, FastApiError> {
    let m = member(state, parse_project_id(project_id)?, user.0.id).await?;
    from_session(
        state,
        &m,
        installation_id,
        "actions.status",
        &json!({"id":query.id}),
    )
    .await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/workbenches/:installation_id/actions",group=project_coordination)]
async fn submit_action(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    installation_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let m = member(state, parse_project_id(project_id)?, user.0.id).await?;
    from_session(state, &m, installation_id, "actions.run", &body).await
}

fn reject(reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: reason.to_owned(),
    }
}

pub(super) async fn from_session(
    state: &ProjectState,
    m: &Member,
    installation: &str,
    method: &str,
    p: &Value,
) -> Api<Value> {
    if !m.write() {
        return Err(denied());
    }
    let submit = method == "actions.run";
    let id = if submit {
        field(p, "key", 255)?;
        if p.get("value").is_none()
            || p.get("revision")
                .is_some_and(|r| r.as_i64().is_none_or(|n| !(0..i64::MAX).contains(&n)))
        {
            return Err(invalid());
        }
        receipt_id(
            m.project,
            m.user,
            installation,
            field(p, "idempotencyKey", 128)?,
        )
    } else {
        field(p, "id", 64)?.to_owned()
    };
    let input = p.to_string();
    if input.len() > 256 * 1024 {
        return Err(invalid());
    }
    let digest = format!("{:x}", Sha256::digest(input.as_bytes()));
    state.mysql.with_transaction(async |tx|{
        let binding=authorized(tx,m.project,installation).await?.ok_or_else(||reject("wb_denied"))?;
        if submit{
            let action=resolve(&binding.manifest.0,p).ok_or_else(||reject("wb_invalid"))?;
            enqueue(tx,m,installation,&id,&binding,action,&digest,p).await?;
        }
        let row:Record=tx.fetch_optional(
            "SELECT JSON_OBJECT('id',id,'name',payload->>'$.name','status',status,'digest',payload->>'$.digest') AS entry
             FROM project_workbench_actions WHERE id=? AND project_id=? AND installation_id=? AND user_id=? FOR SHARE",
            (id.as_str(),m.project,installation,m.user)
        ).await?.ok_or_else(||reject("wb_denied"))?;
        let mut result=row.entry.0;
        if submit && result["digest"]!=digest{return Err(reject("wb_conflict"))}
        if let Some(o)=result.as_object_mut(){o.remove("digest");}
        Ok(result)
    }).await.map_err(db)
}

#[allow(clippy::too_many_arguments)]
async fn enqueue(
    tx: &mut impl MysqlTransaction,
    m: &Member,
    installation: &str,
    id: &str,
    binding: &Binding,
    action: &Value,
    digest: &str,
    p: &Value,
) -> MysqlResult<()> {
    let payload = json!({"digest":digest,"name":action["name"],"collection":action["collection"],
        "key":p["key"],"value":p["value"],"revision":p["revision"].as_i64().unwrap_or(0)});
    // INSERT IGNORE is safe here because the subsequent locked read checks
    // both the principal and the exact request digest, including the event.
    let inserted=tx.execute(
        "INSERT IGNORE INTO project_workbench_actions(id,project_id,installation_id,user_id,revision,grant_revision,payload,status)
         VALUES (?,?,?,?,?,?,?,'pending')",
        (id,m.project,installation,m.user,binding.revision,binding.grant_revision,payload.to_string())
    ).await?;
    if inserted.rows_affected == 1 {
        audit(
            tx,
            m.project,
            m.user,
            id,
            if p.get("event").is_some() {
                "event.queued"
            } else {
                "action.queued"
            },
        )
        .await?;
    }
    Ok(())
}

async fn audit(
    tx: &mut impl MysqlTransaction,
    project: i64,
    user: i32,
    id: &str,
    event: &str,
) -> MysqlResult<()> {
    tx.execute("INSERT INTO project_workbench_audit(project_id,user_id,event_type,target_id) VALUES (?,?,?,?)",
        (project,user,event,id)).await?;
    Ok(())
}

#[derive(FromMysqlRow)]
struct Job {
    id: String,
    installation_id: String,
    project_id: i64,
    user_id: i32,
    revision: i64,
    grant_revision: i64,
    payload: Json<Value>,
}

async fn can_apply(mut tx: &mut impl MysqlTransaction, job: &Job) -> MysqlResult<bool> {
    let Some(binding) = authorized(tx, job.project_id, &job.installation_id).await? else {
        return Ok(false);
    };
    if !enabled()
        || binding.revision != job.revision
        || binding.grant_revision != job.grant_revision
    {
        return Ok(false);
    }
    let access = authorized_project_on(&mut tx, job.user_id, job.project_id).await?;
    Ok(access.is_some_and(|row| {
        row.sources
            .iter()
            .any(|s| matches!(s["type"].as_str(), Some("workspace" | "direct")))
            && matches!(
                role_for_priority(row.priority),
                Some("Owner" | "Maintainer" | "Developer")
            )
    }))
}

async fn apply(tx: &mut impl MysqlTransaction, job: &Job) -> MysqlResult<&'static str> {
    if !can_apply(tx, job).await? {
        return Ok("revoked");
    }
    let p = &job.payload.0;
    let target = job.installation_id.as_str();
    let collection = p["collection"]
        .as_str()
        .ok_or_else(|| reject("wb_invalid"))?;
    let key = p["key"].as_str().ok_or_else(|| reject("wb_invalid"))?;
    let revision = p["revision"].as_i64().ok_or_else(|| reject("wb_invalid"))?;
    // Copy JSON server-side. The queue is locked until both the result and
    // the mutation are committed. No business payload enters worker logs.
    let changed = if revision == 0 {
        tx.execute(
            "INSERT IGNORE INTO project_workbench_data(installation_id,subject,collection,item_key,payload)
             SELECT installation_id,'project',?,?,payload->'$.value' FROM project_workbench_actions WHERE id=?",
            (collection,key,job.id.as_str())
        ).await?
    } else {
        tx.execute(
            "UPDATE project_workbench_data SET payload=(SELECT payload->'$.value' FROM project_workbench_actions WHERE id=?),revision=revision+1
             WHERE installation_id=? AND subject='project' AND collection=? AND item_key=? AND revision=?",
            (job.id.as_str(),target,collection,key,revision)
        ).await?
    };
    Ok(if changed.rows_affected == 1 {
        "succeeded"
    } else {
        "conflict"
    })
}

async fn process_one(tx: &mut impl MysqlTransaction) -> MysqlResult<Option<(String, bool)>> {
    let row:Option<Job>=tx.fetch_optional(
        "SELECT id COLLATE utf8mb4_unicode_ci AS id, installation_id COLLATE utf8mb4_unicode_ci AS installation_id,
         project_id,user_id,revision,grant_revision,JSON_REMOVE(payload,'$.value') AS payload
         FROM project_workbench_actions WHERE status='pending'
         ORDER BY created_at,project_workbench_actions.id LIMIT 1 FOR UPDATE SKIP LOCKED",
        ()).await?;
    let Some(job) = row else { return Ok(None) };
    let status = apply(tx, &job).await?;
    tx.execute(
        "UPDATE project_workbench_actions SET status=?,payload=JSON_REMOVE(payload,'$.value','$.key') WHERE id=?",
        (status,job.id.as_str())
    ).await?;
    audit(
        tx,
        job.project_id,
        job.user_id,
        &job.id,
        &format!("action.{status}"),
    )
    .await?;
    Ok(Some((job.installation_id, status == "succeeded")))
}

const BATCH_SIZE: usize = 32;
const MAX_BATCHES: usize = 8;
const DRAIN_BUDGET: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(FromMysqlRow)]
struct OldestPending {
    age: i64,
}

/// Returns processed count and the age of the oldest remaining action, if
/// backlogged. The idle path never counts the queue or schedules an extra poll.
pub async fn process_pending_actions(
    mysql: &MysqlService,
    events: &dyn WorkbenchPublisher,
) -> MysqlResult<(usize, Option<i64>)> {
    let started = std::time::Instant::now();
    let mut total = 0;
    for _ in 0..MAX_BATCHES {
        if !enabled() {
            return Ok((total, None));
        }
        if started.elapsed() >= DRAIN_BUDGET {
            break;
        }
        let (processed, empty) = process_batch(mysql, events, started).await?;
        total += processed;
        if empty {
            return Ok((total, None));
        }
    }
    // Bounded index probe only when the time or batch budget was exhausted.
    let pending: Option<OldestPending> = mysql
        .fetch_optional(
            "SELECT GREATEST(0,TIMESTAMPDIFF(SECOND,created_at,CURRENT_TIMESTAMP(6))) AS age
         FROM project_workbench_actions WHERE status='pending' ORDER BY created_at,id LIMIT 1",
            (),
        )
        .await?;
    Ok((total, pending.map(|row| row.age)))
}

async fn process_batch(
    mysql: &MysqlService,
    events: &dyn WorkbenchPublisher,
    started: std::time::Instant,
) -> MysqlResult<(usize, bool)> {
    let mut changed = std::collections::HashSet::new();
    let mut count = 0;
    let result = async {
        // Finish each transaction even if the drain budget expires while it runs.
        while count < BATCH_SIZE && started.elapsed() < DRAIN_BUDGET && enabled() {
            let Some((installation, success)) = mysql
                .with_transaction(async |tx| process_one(tx).await)
                .await?
            else {
                return Ok((count, true));
            };
            if success {
                changed.insert(installation);
            }
            count += 1;
        }
        Ok((count, false))
    }
    .await;
    for id in changed {
        events.invalidate(invalidation::channel("data", id)).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn event_resolves_only_to_the_published_target() {
        let rule =
            json!({"name":"ingest","provider":"data.put","collection":"inbox","event":"incoming"});
        let manifest = json!({"actions":[rule]});
        assert!(valid_manifest(&manifest));
        let request = json!({"event":"incoming","collection":"other"});
        assert_eq!(resolve(&manifest, &request).unwrap()["collection"], "inbox");
        assert!(resolve(&manifest, &json!({"event":"incoming","name":"ingest"})).is_none());
        assert!(resolve(&manifest, &json!({"event":"missing"})).is_none());
        assert!(!valid_manifest(&json!({"actions":[rule,rule]})));
        assert!(!valid_manifest(
            &json!({"actions":[{"name":"run","collection":"inbox","provider":"script"}]})
        ));
    }
    #[test]
    fn replay_is_scoped_to_the_submitter_and_installation() {
        let id = receipt_id(1, 2, "a", "id");
        assert_ne!(id, receipt_id(1, 2, "b", "id"));
        assert_ne!(id, receipt_id(1, 3, "a", "id"));
        assert_ne!(id, receipt_id(2, 2, "a", "id"));
    }
}
