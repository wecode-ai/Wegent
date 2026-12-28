// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::config::AuthConfig;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as q,
    transaction_outcome::{Completion, run},
};
use wegent_project_coordination::{
    loop_tasks::item_response::response_values_many_with_role, project_store::scheduled::LIVE,
};

#[derive(Deserialize)]
struct Request {
    parent_id: Option<String>,
    status: Option<String>,
    item_ids: Vec<String>,
}

#[derive(FromMysqlRow)]
struct Sibling {
    id: String,
    version: i64,
    sort_order: i64,
    status: String,
    visible: i64,
}

struct Order {
    lane: Vec<String>,
    changes: Vec<(String, i64, i64)>,
}

fn plan(rows: &[Sibling], request: &Request) -> ToolResult<Order> {
    let mut by_id = HashMap::new();
    let mut slots = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        if row.visible != 0 && request.status.as_ref().is_none_or(|s| s == &row.status) {
            by_id.insert(&row.id, row);
            slots.push(index);
        }
    }
    let mut seen = HashSet::new();
    let mut ordered = request
        .item_ids
        .iter()
        .filter_map(|id| by_id.get(id).copied())
        .filter(|row| seen.insert(&row.id))
        .collect::<Vec<_>>();
    if ordered.is_empty() {
        return Err("TODO not found in lane");
    }
    ordered.extend(
        slots
            .iter()
            .map(|&i| &rows[i])
            .filter(|r| !seen.contains(&r.id)),
    );
    let mut changes = Vec::new();
    let mut positions = ordered.iter();
    for (index, row) in rows.iter().enumerate() {
        let item = if by_id.contains_key(&row.id) {
            *positions.next().expect("one row per lane slot")
        } else {
            row
        };
        if item.sort_order != index as i64 {
            changes.push((item.id.clone(), item.version, index as i64));
        }
    }
    Ok(Order {
        lane: ordered.into_iter().map(|r| r.id.clone()).collect(),
        changes,
    })
}

pub(super) async fn execute(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    user_reader: &Arc<dyn UserByIdReader>,
    attachment_http: &brz_http::Client,
    user: &UserRow,
    project: i64,
    raw: &Value,
) -> ToolResult<Value> {
    let permission = access(mysql, project, user.id).await?;
    let p = &permission.project;
    if matches!(p.task_provider().as_str(), "github" | "gitlab") {
        return list(
            mysql,
            auth_config,
            user_reader,
            attachment_http,
            user,
            project,
            false,
        )
        .await;
    }
    if !has_permission(&permission.role, "Developer") {
        return Err("Insufficient permission");
    }
    if p.task_provider() != "local" {
        return Err("Reorder requires a local Issue provider");
    }
    let req: Request =
        serde_json::from_value(raw.clone()).map_err(|_| "Invalid reorder request")?;
    if !(1..=1000).contains(&req.item_ids.len())
        || req
            .parent_id
            .as_ref()
            .is_some_and(|s| s.chars().count() > 64)
        || req.status.as_ref().is_some_and(|s| s.chars().count() > 32)
    {
        return Err("Invalid reorder request");
    }
    let filter = if has_permission(&permission.role, "Maintainer") {
        String::new()
    } else {
        visible_item_filter_sql(user.id, p.default_issue_security())
    };
    let base = format!("cloud_project_id='{project}' AND resource_type='task' AND {LIVE}");
    let parent = match req.parent_id.as_deref() {
        None | Some("") => "(parent_id IS NULL OR parent_id='')".to_owned(),
        Some(id) => format!("parent_id={}", q(id)),
    };
    let rows: Vec<TaskItemFullRow> = run(
        mysql,
        async |tx| {
            if !filter.is_empty() {
                let ids = req.item_ids.iter().map(|id| q(id)).collect::<std::collections::BTreeSet<_>>();
                let count=ids.len();
                let selected=ids.into_iter().collect::<Vec<_>>().join(",");
                let sql = format!("SELECT COUNT(*) FROM loop_items WHERE {base}{filter} AND id IN ({selected})");
                let (visible,): (i64,) = tx.fetch_one(sql, ()).await.map_err(unavailable)?;
                if visible != count as i64 {
                    return Err("TODO not found");
                }
            }
            // Only changed rows are locked and version-checked by persist_board_order.
            let sql = format!("SELECT id,version,sort_order,status,(1=1{filter}) AS visible FROM loop_items WHERE {base} AND {parent} ORDER BY sort_order,updated_at DESC,id");
            let siblings: Vec<Sibling> = tx.fetch_all(sql, ()).await.map_err(unavailable)?;
            let order = plan(&siblings, &req)?;
            crate::issue_assignment::persist_board_order(tx, order.changes).await.map_err(unavailable)?;
            let selected = order.lane.iter().map(|id| q(id)).collect::<Vec<_>>().join(",");
            let sql = format!("SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE {base}{filter} AND id IN ({selected}) ORDER BY sort_order");
            Ok(Completion::Commit(tx.fetch_all(sql, ()).await.map_err(unavailable)?))
        },
        || "Board data unavailable",
    ).await?;
    let reads = LoopItemReads {
        mysql,
        user_reader: user_reader.as_ref(),
    };
    let visibility = p.visibility();
    let facts = ProjectFacts {
        number: project,
        visibility: &visibility,
        provider_is_local: p.task_provider() == "local",
        default_issue_security: p.default_issue_security(),
    };
    let items = response_values_many_with_role(&reads, &rows, user, &facts, &permission.role)
        .await
        .map_err(unavailable)?;
    serde_json::to_value(items).map_err(unavailable)
}

#[test]
fn reorder_preserves_hidden_and_other_lane_slots() {
    let rows = ["first", "hidden", "other", "last", "concurrent"]
        .into_iter()
        .enumerate()
        .map(|(index, id)| Sibling {
            id: id.into(),
            version: 2,
            sort_order: index as i64,
            visible: i64::from(id != "hidden"),
            status: if id == "other" { "done" } else { "open" }.into(),
        })
        .collect::<Vec<_>>();
    let mut request = Request {
        parent_id: None,
        status: Some("open".into()),
        item_ids: vec!["last".into(), "last".into()],
    };
    let result = plan(&rows, &request).unwrap();
    assert_eq!(result.lane, ["last", "first", "concurrent"]);
    assert_eq!(
        result.changes,
        vec![("last".into(), 2, 0), ("first".into(), 2, 3)]
    );
    request.item_ids = vec!["other".into()];
    assert!(plan(&rows, &request).is_err());
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/loop-items/reorder")]
async fn reorder_loop_items(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    project_id: i64,
    #[auth] user: wegent_identity::flexible_auth::FlexibleUser,
    body: Value,
) -> Result<Value, FastApiError> {
    use brz_http_server::StatusCode;
    let items = execute(
        mysql,
        auth_config,
        user_reader,
        attachment_http,
        &user,
        project_id,
        &body,
    )
    .await
    .map_err(|reason| match reason {
        "Insufficient permission" => FastApiError::forbidden(reason),
        "TODO not found" | NOT_FOUND => FastApiError::not_found(reason),
        "Invalid reorder request"
        | "TODO not found in lane"
        | "Reorder requires a local Issue provider" => {
            FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, reason)
        }
        _ => FastApiError::internal(),
    })?;
    Ok(json!({"items":items}))
}
