// SPDX-License-Identifier: Apache-2.0
//! Persist rejected rows before committing the page. Never retain a raw
//! transport response or connector credential.
use super::*;
use wegent_storage::s3_signing::hex_sha256;

pub(super) async fn capture(state: &AppState, src: &Source, rows: &[Value]) -> Result<()> {
    let mut failures = std::collections::HashMap::new();
    for row in rows {
        let key = match &row["key"] {
            Value::Number(n) => n.to_string(),
            v => text(v).to_string(),
        };
        let hash = if key.is_empty() {
            hex_sha256(format!("rejected:{row}").as_bytes())
        } else {
            hex_sha256(key.as_bytes())
        };
        failures.insert(hash, row);
    }
    let entries = failures
        .into_iter()
        .map(|(hash, row)| json!({"hash":hash,"row":row}))
        .collect::<Vec<_>>();
    run(&state.mysql,async |tx|{
        src.lock(tx).await?;
        for values in entries.chunks(256){
            tx.execute("INSERT INTO project_source_records(source_id,fingerprint,payload,pending,failure)
                SELECT ?,r.fp,r.row_data,2,'validation' FROM JSON_TABLE(?, '$[*]' COLUMNS(fp CHAR(64) PATH '$.hash', row_data JSON PATH '$.row')) AS r
                ON DUPLICATE KEY UPDATE payload=IF(pending=2 AND failure='validation',r.row_data,payload)",(src.id.as_str(),Json(values))).await.map_err(db)?;
        }
        Ok(Completion::Commit(()))
    },Error::internal).await
}
pub(super) async fn handle(
    state: &AppState,
    project: i64,
    id: &str,
    body: &Value,
) -> Result<Value> {
    if body["action"] == "failures" {
        let rows:Vec<(Json<Value>,)>=state.mysql.fetch_all(
            "SELECT JSON_OBJECT('id',r.fingerprint,'reason',r.failure,'key',LEFT(r.payload->>'$.key',128))
             FROM project_data_sources s JOIN project_source_records r ON r.source_id=s.id
             WHERE s.id=? AND s.project_id=? AND r.pending=2 AND r.fingerprint>? ORDER BY r.fingerprint LIMIT 11",
            (id,project,text(&body["after"]))).await.map_err(db)?;
        let items = rows.iter().take(10).map(|(v,)| &v.0).collect::<Vec<_>>();
        return Ok(json!({"items":items,"more":rows.len()>10}));
    }
    if body["action"] == "failure" {
        let (row,revision):(Json<Value>,i64)=state.mysql.fetch_optional(
            "SELECT r.payload,s.revision FROM project_data_sources s JOIN project_source_records r ON r.source_id=s.id
             WHERE s.id=? AND s.project_id=? AND r.pending=2 AND r.fingerprint=?",
            (id,project,text(&body["failure"]))).await.map_err(db)?.ok_or_else(changed)?;
        return Ok(json!({"row":row.0,"revision":revision}));
    }
    let queued=run(&state.mysql,async |tx|{
        let src:Source=tx.fetch_optional(format!("{SELECT} FOR UPDATE"),(project,id)).await.map_err(db)?.ok_or_else(changed)?;
        if body["revision"]!=src.revision{return Err(changed())}
        let hash=text(&body["failure"]);
        let (original,):(Json<Value>,)=tx.fetch_optional("SELECT payload FROM project_source_records WHERE source_id=? AND fingerprint=? AND pending=2 FOR UPDATE",(id,hash)).await.map_err(db)?.ok_or_else(changed)?;
        let config=Config::parse(src.config.0.clone())?;
        let input=body.get("row").unwrap_or(&original.0);
        let row=config.validate_row(input)?;
            let key=hex_sha256(text(&row["key"]).as_bytes());
            if hash==key{
                tx.execute("UPDATE project_source_records SET payload=?,pending=1,failure=NULL WHERE source_id=? AND fingerprint=?",(Json(row),id,hash)).await.map_err(db)?;
            }else{
                let existing:Option<(i8,)>=tx.fetch_optional("SELECT pending FROM project_source_records WHERE source_id=? AND fingerprint=? FOR UPDATE",(id,key.as_str())).await.map_err(db)?;
                if existing.is_some(){return Err(changed())}
                tx.execute("INSERT INTO project_source_records(source_id,fingerprint,payload,pending) VALUES(?,?,?,1)",(id,key,Json(row))).await.map_err(db)?;
            }
            tx.execute("UPDATE project_data_sources SET drain_at=? WHERE id=?",(now(),id)).await.map_err(db)?;
        tx.execute("UPDATE project_source_records SET pending=0,payload=NULL,failure=NULL WHERE source_id=? AND fingerprint=? AND pending=2",(id,hash)).await.map_err(db)?;
        Ok(Completion::Commit(src))
    },Error::internal).await?;
    records::wake(state, queued);
    Ok(json!({"accepted":true}))
}
