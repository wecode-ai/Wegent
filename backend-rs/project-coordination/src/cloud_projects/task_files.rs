// SPDX-License-Identifier: Apache-2.0

//! Read task attachments and delivered assets with their project-local item paths.
use super::{cloud_project_not_found, internal_error, members::has_permission, parse_project_id};
use crate::{
    ProjectState,
    auth::SessionUser,
    board_snapshot::repository::{BoardSnapshotRepository, ProjectAccess},
    http_compat::FastApiError,
    loop_item_attachments::response::{AttachmentResponse, datetime_value},
    loop_tasks::loop_repository::visible_item_filter_sql,
};
use brz_mysql::{FromMysqlRow, Mysql, RequestMysql};
use chrono::NaiveDateTime;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) async fn viewer(
    mysql: &impl Mysql,
    id: i64,
    uid: i32,
) -> Result<ProjectAccess, FastApiError> {
    let repo = BoardSnapshotRepository::new(mysql);
    let access = repo
        .require_cloud_project_role(id, uid)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    repo.project_entity(id)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    if !has_permission(&access.role, "Viewer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(access)
}

#[derive(Debug, FromMysqlRow)]
struct Item {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_parent_id")]
    parent: Option<String>,
    #[mysql(rename = "loop_items_title")]
    title: Option<String>,
}

#[derive(FromMysqlRow)]
struct Asset {
    #[mysql(rename = "loop_items_1_id")]
    asset_id: String,
    #[mysql(rename = "loop_items_1_relative_path")]
    relative_path: String,
    #[mysql(rename = "loop_items_1_display_name")]
    display_name: String,
    #[mysql(rename = "loop_items_1_content_type")]
    content_type: Option<String>,
    #[mysql(rename = "loop_items_1_size_bytes")]
    size_bytes: i64,
    #[mysql(rename = "loop_items_2_id")]
    delivery_id: String,
    #[mysql(rename = "loop_items_2_delivered_at")]
    delivered_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_items_3_id")]
    item_id: String,
    #[mysql(rename = "loop_items_3_title")]
    title: Option<String>,
    #[mysql(rename = "loop_items_3_parent_id")]
    parent: Option<String>,
}
fn title<'a>(title: Option<&'a str>, id: &'a str) -> &'a str {
    title.filter(|s| !s.is_empty()).unwrap_or(id)
}
fn hierarchy<'a>(
    mut item: &'a Item,
    all: &'a HashMap<String, Item>,
) -> Result<Vec<Value>, FastApiError> {
    let mut seen = HashSet::new();
    let mut path = Vec::new();
    loop {
        if !seen.insert(item.id.as_str()) {
            return Err(FastApiError::internal());
        }
        path.push(json!({"id":item.id,"title":title(item.title.as_deref(),&item.id)}));
        let Some(parent) = item.parent.as_ref().filter(|p| !p.is_empty()) else {
            break;
        };
        item = all.get(parent).ok_or_else(FastApiError::internal)?;
    }
    path.reverse();
    Ok(path)
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id/delivery-files",group=project_coordination)]
async fn delivery_files(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let id = parse_project_id(project_id)?;
    viewer(&mysql, id, user.id).await?;
    let sql = format!(
        "SELECT loop_items_1.id AS loop_items_1_id, loop_items_1.relative_path AS loop_items_1_relative_path, loop_items_1.display_name AS loop_items_1_display_name, loop_items_1.content_type AS loop_items_1_content_type, loop_items_1.size_bytes AS loop_items_1_size_bytes, loop_items_2.id AS loop_items_2_id, loop_items_2.delivered_at AS loop_items_2_delivered_at, loop_items_3.id AS loop_items_3_id, loop_items_3.title AS loop_items_3_title, loop_items_3.parent_id AS loop_items_3_parent_id FROM loop_items AS loop_items_1 \
 INNER JOIN loop_items AS loop_items_2 ON loop_items_2.id = loop_items_1.delivery_id AND loop_items_2.resource_type IN ('delivery') \
 INNER JOIN loop_items AS loop_items_3 ON loop_items_3.id = loop_items_2.loop_item_id AND loop_items_3.resource_type IN ('task') \
 WHERE loop_items_3.cloud_project_id = '{id}' AND loop_items_2.status = 'delivered' AND loop_items_1.resource_type IN ('delivery_asset') \
 ORDER BY loop_items_2.delivered_at DESC, loop_items_3.sequence_number, loop_items_1.relative_path",
    );
    let assets: Vec<Asset> = mysql.fetch_all(sql, ()).await.map_err(internal_error)?;
    let rows:Vec<Item>=mysql.fetch_all(format!("SELECT loop_items.id AS loop_items_id, loop_items.parent_id AS loop_items_parent_id, loop_items.title AS loop_items_title FROM loop_items WHERE loop_items.cloud_project_id = '{id}' AND loop_items.resource_type IN ('task')"),()).await.map_err(internal_error)?;
    let all = rows.into_iter().map(|r| (r.id.clone(), r)).collect();
    let mut items = Vec::with_capacity(assets.len());
    for row in assets {
        let Some(delivered) = datetime_value(row.delivered_at) else {
            continue;
        };
        let item = Item {
            id: row.item_id,
            title: row.title,
            parent: row.parent,
        };
        items.push(json!({"asset_id":row.asset_id,"delivery_id":row.delivery_id,"loop_item_id":item.id,"loop_item_title":title(item.title.as_deref(),&item.id),"relative_path":row.relative_path,"display_name":row.display_name,"content_type":row.content_type,"size_bytes":row.size_bytes,"delivered_at":delivered,"loop_item_path":hierarchy(&item,&all)?}));
    }
    Ok(json!({"items":items}))
}

#[brz_http_server::get("/api/v1/projects/:project_id/delivery-files",group=project_coordination)]
async fn delivery_files_alias(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    delivery_files(mysql, project_id, user).await
}

#[derive(FromMysqlRow)]
struct Attachment {
    #[mysql(rename = "loop_items_1_id")]
    id: String,
    #[mysql(rename = "loop_items_1_display_name")]
    display_name: Option<String>,
    #[mysql(rename = "loop_items_1_content_type")]
    content_type: Option<String>,
    #[mysql(rename = "loop_items_1_size_bytes")]
    size: Option<i64>,
    #[mysql(rename = "loop_items_1_sha256")]
    sha: Option<String>,
    #[mysql(rename = "loop_items_1_created_at")]
    created_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_items_1_created_by_user_id")]
    creator: Option<i32>,
    #[mysql(rename = "loop_items_2_id")]
    item_id: String,
    #[mysql(rename = "loop_items_2_title")]
    title: Option<String>,
    #[mysql(rename = "loop_items_2_name")]
    name: Option<String>,
}
#[derive(Serialize)]
struct Entry {
    #[serde(flatten)]
    attachment: AttachmentResponse,
    loop_item_title: String,
}

fn attachments_sql(id: i64, visibility: Option<(i32, &str)>) -> String {
    let mut sql = format!(
        "SELECT loop_items_1.id AS loop_items_1_id, loop_items_1.display_name AS loop_items_1_display_name, loop_items_1.content_type AS loop_items_1_content_type, loop_items_1.size_bytes AS loop_items_1_size_bytes, loop_items_1.sha256 AS loop_items_1_sha256, loop_items_1.created_at AS loop_items_1_created_at, loop_items_1.created_by_user_id AS loop_items_1_created_by_user_id, loop_items_2.id AS loop_items_2_id, loop_items_2.title AS loop_items_2_title, loop_items_2.name AS loop_items_2_name FROM loop_items AS loop_items_1 INNER JOIN loop_items AS loop_items_2 \
 ON loop_items_2.id = loop_items_1.loop_item_id AND loop_items_2.resource_type IN ('task') \
 WHERE loop_items_2.cloud_project_id = '{id}' AND (loop_items_2.deleted_at IS NULL OR loop_items_2.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))",
    );
    if let Some((uid, security)) = visibility {
        let filter = visible_item_filter_sql(uid, security);
        sql.push_str(&format!(" AND loop_items_2.id IN (SELECT loop_items.id FROM loop_items WHERE {} AND loop_items.resource_type IN ('task'))",filter.trim_start_matches(" AND ")));
    }
    sql.push_str(" AND loop_items_1.resource_type IN ('attachment') ORDER BY loop_items_1.created_at DESC, loop_items_2.sequence_number");
    sql
}
#[brz_http_server::get("/api/v1/cloud-projects/:project_id/task-attachments",group=project_coordination)]
async fn task_attachments(
    #[inject(state)] state: &ProjectState,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let id = parse_project_id(project_id)?;
    let access = viewer(&mysql, id, user.id).await?;
    let local = access.project.task_provider() == "local";
    let visibility = (local && !has_permission(&access.role, "Maintainer"))
        .then(|| (user.id, access.project.default_issue_security()));
    let mut rows: Vec<Attachment> = mysql
        .fetch_all(attachments_sql(id, visibility), ())
        .await
        .map_err(internal_error)?;
    if !local && !rows.is_empty() {
        let visible = super::archive::visible_external(
            state,
            &http,
            &access,
            &user,
            rows.iter().map(|row| row.item_id.as_str()),
        )
        .await?;
        rows.retain(|row| visible.contains(&row.item_id));
    }
    let items = rows
        .into_iter()
        .map(|row| {
            let loop_item_title = row
                .title
                .filter(|t| !t.is_empty())
                .or_else(|| row.name.filter(|t| !t.is_empty()))
                .unwrap_or_else(|| row.item_id.clone());
            Entry {
                attachment: AttachmentResponse::build(
                    row.id,
                    row.item_id,
                    row.display_name.unwrap_or_default(),
                    row.content_type.filter(|s| !s.is_empty()),
                    row.size.unwrap_or_default(),
                    row.sha.unwrap_or_default(),
                    row.creator.unwrap_or_default(),
                    datetime_value(row.created_at),
                    None,
                ),
                loop_item_title,
            }
        })
        .collect::<Vec<_>>();
    Ok(json!({"items":items}))
}

#[brz_http_server::get("/api/v1/projects/:project_id/task-attachments",group=project_coordination)]
async fn task_attachments_alias(
    #[inject(state)] state: &ProjectState,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    task_attachments(state, http, mysql, project_id, user).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parent_chain_is_ordered_and_validated() {
        let item = |id: &str, parent: Option<&str>| Item {
            id: id.into(),
            parent: parent.map(str::to_owned),
            title: None,
        };
        let leaf = item("b", Some("a"));
        let mut rows = HashMap::new();
        assert!(hierarchy(&leaf, &rows).is_err());
        rows.insert("a".into(), item("a", Some("a")));
        assert!(hierarchy(&leaf, &rows).is_err());
        rows.insert("a".into(), item("a", None));
        assert_eq!(
            hierarchy(&leaf, &rows).unwrap(),
            [json!({"id":"a","title":"a"}), json!({"id":"b","title":"b"})]
        );
    }
    #[test]
    fn restricts_attachment_reads_to_visible_tasks() {
        let sql = attachments_sql(4, Some((7, "open")));
        assert!(!sql.contains("loop_items_1.metadata"));
        assert!(sql.contains("loop_items_2.id IN (SELECT loop_items.id"));
        assert!(sql.contains("loop_items.created_by_user_id = 7"));
        assert!(!attachments_sql(4, None).contains("loop_items_2.id IN (SELECT"));
    }
}
