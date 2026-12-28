use super::*;
#[derive(FromMysqlRow)]
struct Item {
    item_key: String,
    payload: Json<Value>,
    revision: i64,
}
impl Item {
    fn value(self) -> Value {
        json!({"key":self.item_key,"value":self.payload.0,"revision":self.revision})
    }
}
// The path index orders hex-encoded UTF-8 keys bytewise even under a
// case-insensitive database collation. A separate unique key enforces CAS.
pub(super) async fn dispatch(
    state: &ProjectState,
    user: &SessionUser,
    m: &Member,
    id: &str,
    method: &str,
    p: &Value,
) -> Api<Value> {
    let write = matches!(method, "data.put" | "data.delete");
    let subject = match p["scope"].as_str().unwrap_or("project") {
        "project" if !write || m.write() => "project".to_owned(),
        "user" => format!("user:{}", m.user),
        "issue" => {
            let issue = field(p, "issueId", 64)?;
            let issue = operations::require_issue(state, user, m.project, issue, write).await?;
            format!("issue:{issue}")
        }
        _ => return Err(denied()),
    };
    let collection = field(p, "collection", 100)?;
    let scope = storage::prefix("d", [id, &subject, collection]);
    access(&state.mysql, id, &scope, method, p).await
}

pub(super) async fn access(
    mysql: &brz_mysql::MysqlService,
    id: &str,
    scope: &str,
    method: &str,
    p: &Value,
) -> Api<Value> {
    if method == "data.list" {
        let limit = p["limit"].as_u64().unwrap_or(30).clamp(1, 100) as usize;
        let cursor = p["cursor"].as_str().unwrap_or("");
        let mut rows: Vec<Item> = mysql
            .fetch_all(
                "SELECT name COLLATE utf8mb4_unicode_ci AS item_key,
                    metadata->'$.value' AS payload, CAST(version AS SIGNED) AS revision
             FROM loop_items FORCE INDEX(idx_loop_items_project_path)
             WHERE cloud_project_id <=> DEFAULT(cloud_project_id) AND resource_type='wb_data'
               AND path>CONCAT(?,HEX(?)) AND path<CONCAT(?,'Z') ORDER BY path LIMIT ?",
                (scope, cursor, scope, (limit + 1) as i64),
            )
            .await
            .map_err(db)?;
        let next = if rows.len() > limit {
            rows.pop();
            rows.last().map(|r| r.item_key.clone())
        } else {
            None
        };
        return Ok(
            json!({"items":rows.into_iter().map(Item::value).collect::<Vec<_>>(),"nextCursor":next}),
        );
    }
    let key = field(p, "key", 255)?;
    if method == "data.get" {
        let row:Option<Item>=mysql.fetch_optional(
            "SELECT name COLLATE utf8mb4_unicode_ci AS item_key,
                    metadata->'$.value' AS payload, CAST(version AS SIGNED) AS revision
             FROM loop_items WHERE resource_type='wb_data' AND storage_prefix=CONCAT(?,SHA2(?,256))",
            (scope,key)
        ).await.map_err(db)?;
        return Ok(row.map(Item::value).unwrap_or(Value::Null));
    }
    let revision = p["revision"].as_i64().unwrap_or(0);
    let result=match method {
        "data.put"=>{
            let payload=p.get("value").ok_or_else(invalid)?.to_string();
            if payload.len()>256*1024 { return Err(invalid()); }
            if revision==0 {
                mysql.execute(
                    "INSERT IGNORE INTO loop_items
                       (resource_type,description,created_at,updated_at,id,parent_id,name,path,storage_prefix,metadata)
                     VALUES ('wb_data','',NOW(),NOW(),UUID(),?,?,CONCAT(?,HEX(name)),
                             CONCAT(?,SHA2(name,256)),JSON_OBJECT('value',CAST(? AS JSON)))",
                    (id,key,scope,scope,payload)
                ).await
            } else {
                mysql.execute(
                    "UPDATE loop_items SET metadata=JSON_OBJECT('value',CAST(? AS JSON)),version=version+1,updated_at=NOW()
                     WHERE resource_type='wb_data' AND storage_prefix=CONCAT(?,SHA2(?,256)) AND version=?",
                    (payload,scope,key,revision)
                ).await
            }
        },
        "data.delete"=>mysql.execute(
            "DELETE FROM loop_items WHERE resource_type='wb_data'
             AND storage_prefix=CONCAT(?,SHA2(?,256)) AND version=?",
            (scope,key,revision)
        ).await,
        _=>return Err(invalid()),
    }.map_err(db)?;
    if result.rows_affected != 1 {
        return Err(conflict());
    }
    if method == "data.delete" {
        return Ok(Value::Null);
    }
    Ok(json!({"key":key,"value":p["value"],"revision":revision+1}))
}
