use super::*;
use wegent_backend_persistence::sql_support::quote_sql_literal as literal;
use wegent_storage::s3_signing::hex_sha256;

// Capture the entire snapshot before draining new rows. A retry, overlapping page or edit
// can never replace an existing link, resurrect a deleted issue or discard a queued item.
#[cfg(test)]
pub(super) async fn ingest(
    state: &AppState,
    src: &Source,
    c: &Config,
    rows: &[Value],
) -> Result<Value> {
    let report = stage(state, src, c, rows, &Value::Null).await?;
    consume(state, src, rows.len(), report["baseline"] == true).await
}
pub(super) async fn stage(
    state: &AppState,
    src: &Source,
    c: &Config,
    rows: &[Value],
    progress: &Value,
) -> Result<Value> {
    let baseline = src.initialized == 0 && !c.import_existing && c.method != "PUSH";
    let pending=run(
        &state.mysql,
        async |tx| {
            src.lock(tx).await?;
            let actor = actor_on(tx, src.actor).await?;
            let board = Board {
                state,
                actor: &actor,
                project: src.project_id,
            };
            board.role(tx, "Maintainer").await?;
            for page in rows.chunks(256) {
                let values = page
                    .iter()
                    .map(|row| {
                        let hash = hex_sha256(text(&row["key"]).as_bytes());
                        let payload = if baseline {
                            "NULL".to_string()
                        } else {
                            literal(&row.to_string())
                        };
                        format!(
                            "({},'{}',{},{})",
                            literal(src.id.as_str()),
                            hash,
                            payload,
                            i32::from(!baseline)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                tx.execute(format!("INSERT INTO project_source_records(source_id,fingerprint,payload,pending) VALUES {values} AS incoming(src,fp,body,queued) ON DUPLICATE KEY UPDATE
                    payload=IF(pending=2 AND failure='validation',incoming.body,payload),
                    pending=IF(pending=2 AND failure='validation',incoming.queued,pending),
                    failure=IF(pending<>2,NULL,failure)"), ()).await.map_err(db)?;
            }
            // MySQL may count unchanged duplicate keys as affected rows.
            let queued = if baseline || rows.is_empty() { false } else {
              let row: Option<(i64,)> = tx.fetch_optional(
                "SELECT 1 FROM project_source_records FORCE INDEX (queue) WHERE source_id=? AND pending=1 LIMIT 1", (src.id.as_str(),)
            ).await.map_err(db)?;
              row.is_some()
            };
            tx.execute("UPDATE project_data_sources SET initialized=GREATEST(initialized,?),progress=?,drain_at=IF(?,COALESCE(drain_at,?),drain_at) WHERE id=?", (i32::from(progress["cursor"].is_null()),Json(progress),i32::from(queued),now(),src.id.as_str())).await.map_err(db)?;
            Ok(Completion::Commit(queued))
        },
        Error::internal,
    )
    .await?;
    Ok(json!({"read":rows.len(),"created":0,"baseline":baseline,"pending":pending}))
}

// Manual writes can wake one bounded batch immediately. The durable queue
// remains responsible for backlog, saturation and process restarts.
pub(super) fn wake(state: &AppState, src: Source) {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let Some(app) = state.completion_app.get().and_then(|v| v.upgrade()) else {
        return;
    };
    let Ok(slot) = SLOTS.try_acquire() else {
        return;
    };
    tokio::spawn(async move {
        let _slot = slot;
        Box::pin(drain_source(&app, src)).await;
    });
}

pub(super) async fn tick(state: &AppState) -> anyhow::Result<()> {
    use futures_util::{StreamExt, stream};
    let rows:Vec<Source>=state.mysql.fetch_all("SELECT id,project_id,actor,revision,config,initialized,progress,lease_until,due,lease FROM project_data_sources WHERE drain_at<=? ORDER BY drain_at,id LIMIT 16",(now(),)).await?;
    stream::iter(rows)
        .for_each_concurrent(4, |src| drain_source(state, src))
        .await;
    Ok(())
}
async fn drain_source(state: &AppState, src: Source) {
    let result = async {
        authorize(state, src.project_id, src.actor).await?;
        consume(state, &src, 0, false).await.map(|_| ())
    }
    .await;
    if result.is_err() {
        tracing::warn!("Project source queue could not process records");
        let _=state.mysql.execute("UPDATE project_data_sources SET drain_at=?,report=JSON_SET(COALESCE(report,JSON_OBJECT()),'$.error','queue') WHERE id=? AND revision=?",(now()+60,src.id.as_str(),src.revision)).await;
    }
}

pub(super) async fn consume(
    state: &AppState,
    src: &Source,
    read: usize,
    baseline: bool,
) -> Result<Value> {
    let mut created = 0;
    let mut pending = false;
    if !baseline {
        for _ in 0..4 {
            let (items, more) = Box::pin(drain(state, src)).await?;
            created += items.len();
            for mut item in items {
                let event = item.automation_event.take();
                item.publish(state).await;
                Box::pin(super::super::issue_creation::automation::dispatch(
                    state, event,
                ))
                .await;
            }
            pending = more;
            if !pending {
                break;
            }
        }
    }
    Ok(json!({"read":read,"created":created,"baseline":baseline,"pending":pending}))
}
async fn drain(state: &AppState, src: &Source) -> Result<(Vec<batch::Created>, bool)> {
    Box::pin(run(
        &state.mysql,
        async |tx| {
            let locked:Option<(i64,)>=tx.fetch_optional("SELECT revision FROM project_data_sources WHERE id=? AND revision=? FOR UPDATE",(src.id.as_str(),src.revision)).await.map_err(db)?;
            locked.ok_or_else(changed)?;
            let rows: Vec<(String, Json<Value>)> = tx.fetch_all("SELECT fingerprint,payload FROM project_source_records WHERE source_id=? AND pending=1 ORDER BY fingerprint LIMIT 6 FOR UPDATE", (src.id.as_str(),)).await.map_err(db)?;
            let mut items = vec![];
            if !rows.is_empty() {
                let user = actor_on(tx, src.actor).await?;
                let board = Board { state, actor: &user, project: src.project_id };
                board.role(tx, "Maintainer").await?;
                let schema = LoopNodeSchema::load(tx).await.map_err(db)?;
                let context=batch::CreationContext::load(tx,&board).await?;
                let config=Config::parse(src.config.0.clone())?;
                for (hash, row) in rows.iter().take(5) {
                    // The locked source record and Issue commit together. Replays cannot reach this row again.
                    let mut body=row.0.clone();
                    body["require_native_project"]=json!(true);
                    body["automation_rule_id"]=json!(config.automation_rule_id);
                    tx.execute("SAVEPOINT source_record",()).await.map_err(db)?;
                    let attempt=Box::pin(async {
                        let mut created=Box::pin(context.create(tx,&board,&schema,body)).await?;
                        created.flush_event(tx,&schema).await?;
                        Ok::<_,Error>(created)
                    }).await;
                    match attempt{
                        Ok(created)=>{
                            tx.execute("UPDATE project_source_records SET issue_id=?,pending=0,payload=NULL,failure=NULL WHERE source_id=? AND fingerprint=?", (created.id.as_str(), src.id.as_str(), hash.as_str())).await.map_err(db)?;
                            items.push(created);
                        }
                        Err(error) if error.status().is_client_error() =>{
                            tx.execute("ROLLBACK TO SAVEPOINT source_record",()).await.map_err(db)?;
                            let reason=if error.status()==StatusCode::CONFLICT{"conflict"}else{"invalid"};
                            tx.execute("UPDATE project_source_records SET pending=2,failure=? WHERE source_id=? AND fingerprint=?",(reason,src.id.as_str(),hash.as_str())).await.map_err(db)?;
                        }
                        Err(error)=>return Err(error),
                    }
                }
            }
            tx.execute("UPDATE project_data_sources SET drain_at=?,created_count=created_count+? WHERE id=?",((rows.len()>5).then_some(now()),items.len() as i64,src.id.as_str())).await.map_err(db)?;
            Ok(Completion::Commit((items, rows.len() > 5)))
        },
        Error::internal,
    ))
    .await
}
