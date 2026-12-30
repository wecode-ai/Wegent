// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Database access for the Smart app marketplace listing.
//!
//! SQL strings reproduce the source SQLAlchemy statement shapes
//! (`SmartAppMarketplaceService.list_marketplace` and `_item`).
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};

use super::models::PublishedSmartAppRow;
use crate::user_reader::users_projection;

pub(crate) const SMART_APP_SELECT: &str = "SELECT smart_apps.id AS smart_apps_id, smart_apps.owner_user_id AS smart_apps_owner_user_id, \
     smart_apps.name AS smart_apps_name, smart_apps.display_name AS smart_apps_display_name, \
     smart_apps.summary AS smart_apps_summary, \
     smart_apps.description_md AS smart_apps_description_md, \
     smart_apps.source_type AS smart_apps_source_type, \
     smart_apps.visibility AS smart_apps_visibility, \
     smart_apps.status AS smart_apps_status, smart_apps.tags_json AS smart_apps_tags_json, \
     smart_apps.icon_storage_key AS smart_apps_icon_storage_key, \
     smart_apps.screenshots_json AS smart_apps_screenshots_json, \
     smart_apps.extensions_json AS smart_apps_extensions_json, \
     smart_apps.latest_release_id AS smart_apps_latest_release_id, \
     smart_apps.featured_rank AS smart_apps_featured_rank, \
     smart_apps.is_listed AS smart_apps_is_listed, \
     smart_apps.created_at AS smart_apps_created_at, \
     smart_apps.updated_at AS smart_apps_updated_at, \
     smart_apps.published_at AS smart_apps_published_at \n\
     FROM smart_apps \nWHERE ";

fn published_statement() -> String {
    format!("{SMART_APP_SELECT}smart_apps.status = 'published'")
}

fn owned_statement(user_id: i64) -> String {
    format!(
        "{SMART_APP_SELECT}smart_apps.owner_user_id = {user_id} AND smart_apps.status = 'published' ORDER BY smart_apps.updated_at DESC"
    )
}

pub async fn find_owned_apps<M: Mysql>(
    mysql: &M,
    user_id: i64,
) -> MysqlResult<Vec<PublishedSmartAppRow>> {
    mysql.fetch_all(owned_statement(user_id), ()).await
}

#[derive(FromMysqlRow)]
struct UserNameRow {
    #[mysql(rename = "users_user_name")]
    user_name: String,
}

fn owner_statement(user_id: i64) -> String {
    format!(
        "SELECT {} FROM users WHERE users.id = {user_id}",
        users_projection()
    )
}

/// `db.query(SmartApp).filter(SmartApp.status == "published").all()` in the
/// database's returned order (the source applies no `ORDER BY`).
pub async fn find_published_apps<M>(mysql: &M) -> MysqlResult<Vec<PublishedSmartAppRow>>
where
    M: Mysql,
{
    mysql.fetch_all(published_statement(), ()).await
}

/// `db.get(User, owner_user_id)`: the owner's display name, or `None` when the
/// row is absent (or the source's falsy `owner_user_id` skips the lookup).
pub async fn find_user_name<M>(mysql: &M, user_id: i64) -> MysqlResult<Option<String>>
where
    M: Mysql,
{
    let row: Option<UserNameRow> = mysql.fetch_optional(owner_statement(user_id), ()).await?;
    Ok(row.map(|row| row.user_name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn published_apps_query_matches_the_source_projection() {
        // Exact recorded statement (`sequence` 1734): every mapped column is
        // aliased `smart_apps_<column>` and the status filter is inlined.
        assert!(published_statement().contains("smart_apps.id AS smart_apps_id"));
        assert!(published_statement().contains(
            "smart_apps.published_at AS smart_apps_published_at \nFROM smart_apps \n\
             WHERE smart_apps.status = 'published'"
        ));
        assert_eq!(published_statement().matches('?').count(), 0);
    }

    #[test]
    fn owned_apps_include_unlisted_rows_in_update_order() {
        assert_eq!(
            owned_statement(17),
            format!(
                "{SMART_APP_SELECT}smart_apps.owner_user_id = 17 AND smart_apps.status = 'published' ORDER BY smart_apps.updated_at DESC"
            )
        );
    }

    #[test]
    fn owner_lookup_uses_labeled_entity_columns_without_a_limit() {
        let sql = owner_statement(17);
        assert!(sql.contains("users.user_name AS users_user_name"));
        assert!(sql.ends_with("FROM users WHERE users.id = 17"));
    }
}
