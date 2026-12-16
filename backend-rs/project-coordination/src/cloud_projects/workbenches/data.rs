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
            operations::require_issue(state, user, m.project, issue, write).await?;
            format!("issue:{issue}")
        }
        _ => return Err(denied()),
    };
    let collection = field(p, "collection", 100)?;
    let mysql = &state.mysql;
    if method == "data.list" {
        let limit = p["limit"].as_u64().unwrap_or(30).clamp(1, 100) as usize;
        let cursor = p["cursor"].as_str().unwrap_or("");
        let mut rows:Vec<Item>=mysql.fetch_all(format!("SELECT item_key COLLATE utf8mb4_unicode_ci AS item_key,payload,revision FROM project_workbench_data WHERE installation_id=? AND subject=? AND collection=? AND item_key>? ORDER BY project_workbench_data.item_key LIMIT {}",limit+1),(id,subject.as_str(),collection,cursor)).await.map_err(db)?;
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
        let row:Option<Item>=mysql.fetch_optional("SELECT item_key COLLATE utf8mb4_unicode_ci AS item_key,payload,revision FROM project_workbench_data WHERE installation_id=? AND subject=? AND collection=? AND item_key=?",(id,subject,collection,key)).await.map_err(db)?;
        return Ok(row.map(Item::value).unwrap_or(Value::Null));
    }
    let revision = p["revision"].as_i64().unwrap_or(0);
    let result=match method{
 "data.put"=>{
 let payload=p.get("value").ok_or_else(invalid)?.to_string();
 if payload.len()>256*1024{return Err(invalid())}
 if revision==0{
 mysql.execute("INSERT IGNORE INTO project_workbench_data(installation_id,subject,collection,item_key,payload) VALUES (?,?,?,?,?)",(id,subject,collection,key,payload)).await.map_err(db)?
 }else{
 mysql.execute("UPDATE project_workbench_data SET payload=?,revision=revision+1 WHERE installation_id=? AND subject=? AND collection=? AND item_key=? AND revision=?",(payload,id,subject,collection,key,revision)).await.map_err(db)?
 }
 },
 "data.delete"=>mysql.execute("DELETE FROM project_workbench_data WHERE installation_id=? AND subject=? AND collection=? AND item_key=? AND revision=?",(id,subject,collection,key,revision)).await.map_err(db)?,
 _=>return Err(invalid())
 };
    if result.rows_affected != 1 {
        return Err(conflict());
    }
    if method == "data.delete" {
        return Ok(Value::Null);
    }
    Ok(json!({"key":key,"value":p["value"],"revision":revision+1}))
}
