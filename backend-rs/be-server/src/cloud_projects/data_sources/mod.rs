// SPDX-License-Identifier: Apache-2.0
//! Project-owned sources. A worker lease is fenced again inside each write transaction.
use super::{authorized_project, issue_creation::batch, parse_project_id};
use crate::{
    auth::SessionUser,
    background_jobs::BackgroundJobRegistry,
    http_compat::FastApiError as Error,
    issue_assignment::{board::Board, repository::user_by_id},
    issue_write_schema::LoopNodeSchema,
    state::AppState,
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use wegent_backend_persistence::transaction_outcome::{Completion, run};
use wegent_project_coordination::project_store::id;

mod failures;
mod provider;
mod records;
#[cfg(test)]
mod tests;
mod transform;
use transform::Config;
type Result<T> = std::result::Result<T, Error>;
fn invalid(msg: &str) -> Error {
    Error::detail(StatusCode::UNPROCESSABLE_ENTITY, msg)
}
fn changed() -> Error {
    Error::detail(StatusCode::CONFLICT, "changed")
}
fn denied() -> Error {
    Error::forbidden("permission")
}
fn db(e: brz_mysql::MysqlError) -> Error {
    #[cfg(test)]
    eprintln!("Project source SQL operation failed: {e:?}");
    tracing::error!(code=?e.database_code(),"Project data source storage failed");
    Error::internal()
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("").trim()
}
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

#[derive(FromMysqlRow)]
struct Source {
    id: String,
    project_id: i64,
    actor: i32,
    revision: i64,
    config: Json<Value>,
    initialized: i8,
    progress: Option<Json<Value>>,
    lease_until: Option<i64>,
    due: Option<i64>,
    lease: Option<String>,
}
const SELECT: &str = "SELECT id,project_id,actor,revision,config,initialized,progress,lease_until,due,lease FROM project_data_sources WHERE project_id=? AND id=?";
async fn authorize(state: &AppState, project: i64, actor: i32) -> Result<()> {
    let Some((row, "Owner" | "Maintainer")) = authorized_project(&state.mysql, project, actor)
        .await
        .map_err(db)?
    else {
        return Err(denied());
    };
    if row.status == "archived"
        || row
            .metadata
            .and_then(|v| v.0.value)
            .and_then(|v| v.task_provider)
            .is_some_and(|s| matches!(s.as_str(), "github" | "gitlab" | "dingtalk_aitable"))
    {
        return Err(denied());
    }
    Ok(())
}
async fn actor_on(tx: &mut Tx, actor: i32) -> Result<wegent_identity::auth::UserRow> {
    user_by_id(tx, actor)
        .await
        .map_err(db)?
        .filter(|u| u.is_active == 1)
        .ok_or_else(denied)
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/data-sources")]
async fn project_data_sources(
    #[inject(state)] state: &Arc<AppState>,
    project_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value> {
    let project = parse_project_id(project_id)?;
    handle(state, project, user.id, body).await
}

async fn handle(state: &AppState, project: i64, actor: i32, body: Value) -> Result<Value> {
    authorize(state, project, actor).await?;
    let key = text(&body["id"]);
    let rev = body["revision"].as_i64().unwrap_or_default();
    match text(&body["action"]) {
        "list" => list(state, project, text(&body["after"])).await,
        "get" => {
            let src: Source = state
                .mysql
                .fetch_optional(SELECT, (project, key))
                .await
                .map_err(db)?
                .ok_or_else(changed)?;
            Ok(json!({"config":src.config.0,"revision":src.revision,"id":key}))
        }
        "preview" => {
            let config = Config::parse(body["config"].clone())?;
            let batch = config
                .read(state, project, actor, &Value::Null, body.get("payload"))
                .await?;
            let rows = batch.rows;
            if rows.is_empty() && !batch.rejected.is_empty() {
                return Err(invalid("row"));
            }
            authorize(state, project, actor).await?;
            Ok(
                json!({"rejected":batch.rejected.len(),"count":rows.len(),"samples":rows.iter().take(3).collect::<Vec<_>>()}),
            )
        }
        "save" => {
            let config = Config::parse(body["config"].clone())?;
            let source = save(state, project, actor, key, rev, &config).await?;
            let report = if !config.enabled {
                json!({"disabled":true})
            } else if config.method == "PUSH" {
                json!({"listening":config.enabled})
            } else {
                sync(state, project, &source, true, None).await?
            };
            Ok(json!({"id":source,"report":report}))
        }
        "deliver" => {
            sync(
                state,
                project,
                key,
                true,
                Some(body.get("payload").ok_or_else(|| invalid("payload"))?),
            )
            .await
        }
        "sync" => sync(state, project, key, true, None).await,
        "lookup" => {
            let fingerprint = wegent_storage::s3_signing::hex_sha256(text(&body["key"]).as_bytes());
            run(&state.mysql, async |tx| {
                let row:Option<(Option<String>,i8)>=tx.fetch_optional("SELECT r.issue_id,r.pending FROM project_source_records r JOIN project_data_sources s ON s.id=r.source_id WHERE s.project_id=? AND s.id=? AND r.fingerprint=?",(project,key,fingerprint)).await.map_err(db)?;
                let mut record=Value::Null;
                if let Some((id,pending))=row{
                    record=json!({"issueId":id,"pending":pending==1});
                    if let Some(id)=id {
                        let user=actor_on(tx,actor).await?;
                        let board=Board{state,actor:&user,project};
                        let item=Box::pin(board.read(tx,&id)).await?;
                        record["version"]=json!(item.version);
                    }
                }
                Ok(Completion::Commit(json!({"record":record})))
            },Error::internal).await
        }
        "failures" | "failure" | "retry" => failures::handle(state, project, key, &body).await,
        "remove" => remove(state, project, key, rev).await,
        _ => Err(invalid("action")),
    }
}
async fn list(state: &AppState, project: i64, after: &str) -> Result<Value> {
    let rows: Vec<(Json<Value>,)> = state
        .mysql
        .fetch_all(
            "SELECT JSON_OBJECT('id', id, 'revision', revision, 'name', config->'$.name',
         'enabled', config->'$.enabled',
         'interval', config->'$.interval', 'lastRun', last_run, 'report', report,
         'hasFailures', EXISTS(SELECT 1 FROM project_source_records r WHERE r.source_id=project_data_sources.id AND r.pending=2), 'created',created_count,'queued', IF(drain_at IS NULL,0,1), 'method',config->'$.method','running', IF(lease_until>UNIX_TIMESTAMP(), 1, 0)) FROM project_data_sources
         WHERE project_id=? AND id>? ORDER BY id LIMIT 51",
            (project, after),
        )
        .await
        .map_err(db)?;
    let more = rows.len() > 50;
    let items = rows
        .into_iter()
        .take(50)
        .map(|(row,)| row.0)
        .collect::<Vec<_>>();
    Ok(json!({"items":items,"more":more}))
}
async fn save(
    state: &AppState,
    project: i64,
    actor: i32,
    key: &str,
    rev: i64,
    c: &Config,
) -> Result<String> {
    let config = Json(json!(c));
    let ts = now();
    let due = (c.enabled && c.method != "PUSH").then_some(ts);
    if key.is_empty() {
        let key = id();
        state
            .mysql
            .execute("INSERT INTO project_data_sources(id,project_id,actor,config,due) VALUES(?,?,?,?,?)", (key.as_str(), project, actor, config, due))
            .await
            .map_err(db)?;
        return Ok(key);
    }
    run(
        &state.mysql,
        async |tx| {
            let src: Source = tx
                .fetch_optional(format!("{SELECT} FOR UPDATE"), (project, key))
                .await
                .map_err(db)?
                .ok_or_else(changed)?;
            if src.revision != rev
                || src.lease.is_some() && src.lease_until > Some(ts)
            {
                return Err(changed());
            }
            let preserve = ["url","method","page","body","credential","format"].iter().all(|field| src.config.0[*field]==config.0[*field]) && src.actor==actor;
            tx.execute("UPDATE project_data_sources SET revision=revision+1,config=?,actor=?,due=?,lease=NULL,lease_until=NULL,progress=IF(?,progress,NULL),initialized=IF(?,initialized,0) WHERE id=?", (config, actor, due, preserve,preserve,key))
                .await
                .map_err(db)?;
            Ok(Completion::Commit(key.to_owned()))
        },
        Error::internal,
    )
    .await
}
async fn remove(state: &AppState, project: i64, key: &str, rev: i64) -> Result<Value> {
    run(
        &state.mysql,
        async |tx| {
            let src: Source = tx
                .fetch_optional(format!("{SELECT} FOR UPDATE"), (project, key))
                .await
                .map_err(db)?
                .ok_or_else(changed)?;
            if src.revision != rev {
                return Err(changed());
            }
            tx.execute("DELETE FROM project_data_sources WHERE id=?", (key,))
                .await
                .map_err(db)?;
            Ok(Completion::Commit(json!({"removed":true})))
        },
        Error::internal,
    )
    .await
}
async fn claim_inner(
    push: bool,
    state: &AppState,
    project: i64,
    key: &str,
    manual: bool,
) -> Result<Source> {
    run(
        &state.mysql,
        async |tx| {
            let mut src: Source = tx
                .fetch_optional(format!("{SELECT} FOR UPDATE"), (project, key))
                .await
                .map_err(db)?
                .ok_or_else(changed)?;
            if (src.config.0["method"] == "PUSH") != push
                || (push && src.config.0["enabled"] != true)
            {
                return Err(invalid("provider"));
            }
            if (!manual && !src.due.is_some_and(|t| t <= now())) || src.lease_until > Some(now()) {
                return Err(changed());
            }
            src.lease = Some(id());
            tx.execute(
                "UPDATE project_data_sources SET lease=?,lease_until=?,due=IF(due IS NULL,NULL,?) WHERE id=?",
                (src.lease.as_deref(), now() + 180,now()+180,key),
            )
            .await
            .map_err(db)?;
            Ok(Completion::Commit(src))
        },
        Error::internal,
    )
    .await
}
#[cfg(test)]
async fn claim(state: &AppState, project: i64, key: &str, manual: bool) -> Result<Source> {
    claim_inner(false, state, project, key, manual).await
}
impl Source {
    async fn lock(&self, tx: &mut Tx) -> Result<()> {
        let row: Option<(i64,)> = tx
            .fetch_optional(
                "SELECT revision FROM project_data_sources WHERE id=? AND lease=? AND revision=? FOR UPDATE",
                (self.id.as_str(), self.lease.as_deref(), self.revision),
            )
            .await
            .map_err(db)?;
        row.ok_or_else(changed)?;
        Ok(())
    }
}
async fn sync(
    state: &AppState,
    project: i64,
    key: &str,
    manual: bool,
    push: Option<&Value>,
) -> Result<Value> {
    let source = claim_inner(push.is_some(), state, project, key, manual).await?;
    let config = Config::parse(source.config.0.clone())?;
    let result = Box::pin(collect(state, &source, &config, push)).await;
    let failed = result.is_err();
    let mut report = result.unwrap_or_else(|e| {
        let code = match e.detail_message() {
            Some(
                v @ ("connector" | "pageSize" | "page" | "size" | "download" | "timeout" | "script"
                | "credential" | "key" | "duplicate" | "json" | "list" | "title"
                | "description" | "permission"),
            ) => v,
            _ => "sync",
        };
        json!({"error":code})
    });
    let backlog = report["more"] == true;
    let due = if config.method == "PUSH" {
        None
    } else if config.enabled && backlog {
        Some(now() + 5)
    } else if config.enabled {
        Some(now() + config.interval * 60)
    } else {
        None
    };
    report["at"] = json!(now());
    run(
        &state.mysql,
        async |tx| {
            source.lock(tx).await?;
            tx.execute("UPDATE project_data_sources SET lease=NULL,lease_until=NULL,due=?,last_run=?,report=? WHERE id=?", (due, now(), Json(report.clone()), key))
                .await
                .map_err(db)?;
            Ok(Completion::Commit(()))
        },
        Error::internal,
    )
    .await?;
    if push.is_some() && failed {
        return Err(invalid("delivery"));
    }
    if manual && report["pending"] == true {
        records::wake(state, source);
    }
    Ok(report)
}
async fn collect(
    state: &AppState,
    src: &Source,
    c: &Config,
    push: Option<&Value>,
) -> Result<Value> {
    authorize(state, src.project_id, src.actor).await?;
    let active: Option<(i32,)> = state
        .mysql
        .fetch_optional(
            "SELECT id FROM users WHERE id=? AND is_active=1",
            (src.actor,),
        )
        .await
        .map_err(db)?;
    active.ok_or_else(denied)?;
    let batch = c
        .read(
            state,
            src.project_id,
            src.actor,
            src.progress.as_ref().map(|p| &p.0).unwrap_or(&Value::Null),
            push,
        )
        .await?;
    if !batch.rejected.is_empty() {
        failures::capture(state, src, &batch.rejected).await?;
    }
    let mut report = records::stage(state, src, c, &batch.rows, &batch.progress).await?;
    report["more"] = json!(!batch.progress["cursor"].is_null());
    report["rejected"] = json!(batch.rejected.len());
    Ok(report)
}

pub(crate) fn register(
    registry: &mut BackgroundJobRegistry,
    state: Arc<AppState>,
) -> anyhow::Result<()> {
    let queue = state.clone();
    registry.register("project_source_queue", move |_, _| {
        let state = queue.clone();
        async move {
            records::tick(&state).await?;
            Ok(Value::Null)
        }
    })?;
    registry.fixed_rate("project_source_queue", Duration::from_secs(5), false)?;
    let name = "project_data_sources";
    registry.register(name, move |_, _| {
        let state = state.clone();
        async move {
            use futures_util::{StreamExt, stream};
            let rows: Vec<(i64, String)> = state.mysql.fetch_all("SELECT project_id,id FROM project_data_sources WHERE due<=? ORDER BY due,id LIMIT 16", (now(),)).await?;
            let n = rows.len();
            stream::iter(rows)
                .for_each_concurrent(4, |(p, k)| {
                    let state = &state;
                    async move {
                        let _ = sync(state, p, &k, false,None).await;
                    }
                })
                .await;
            Ok(json!(n))
        }
    })?;
    registry.fixed_rate(name, Duration::from_secs(15), false)?;
    Ok(())
}
