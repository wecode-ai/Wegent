// SPDX-License-Identifier: Apache-2.0

//! Accepted subscription follows, ordered by the time the user followed.
//! The selected follow rows determine pagination, including inactive targets.
use super::{
    FOLLOW_COLUMNS, FastApiError, FollowRow, InvitationListQuery, KindRow, SessionUser,
    SubscriptionState, fetch_user, pydantic_datetime, validated_display_name,
};
use crate::subscriptions_list::convert::{SubscriptionItem, followed_subscription, internal_i64};
use crate::subscriptions_list::workspaces::{RepoFields, extract_repo_fields};
use brz_mysql::{Json, MysqlError, MysqlRow};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Serialize)]
struct FollowingPage {
    total: i64,
    items: Vec<FollowedItem>,
}

#[derive(Serialize)]
struct FollowedItem {
    subscription: SubscriptionItem,
    follow_type: String,
    followed_at: String,
}

const BY_USER: &str = "subscription_follows.follower_user_id = ?";
const BY_SUBSCRIPTION: &str = "subscription_follows.subscription_id = ?";

fn accepted(filter: &str) -> String {
    format!(
        "SELECT {FOLLOW_COLUMNS} FROM subscription_follows WHERE {filter} AND subscription_follows.invitation_status = 'accepted'"
    )
}

fn count_sql(filter: &str) -> String {
    format!(
        "SELECT count(*) AS count_1 FROM ({}) AS anon_1",
        accepted(filter)
    )
}

fn internal(error: MysqlError) -> FastApiError {
    tracing::error!(%error,"reading followed subscriptions");
    FastApiError::unhandled()
}

#[brz_http_server::get("/api/users/me/following-subscriptions")]
async fn get_following_subscriptions(
    #[inject(state)] state: &SubscriptionState,
    #[auth] current_user: SessionUser,
    query: brz_http_server::Query<InvitationListQuery>,
) -> Result<FollowingPage, FastApiError> {
    following(state, i64::from(current_user.id), &query).await
}

async fn following(
    state: &SubscriptionState,
    user: i64,
    query: &InvitationListQuery,
) -> Result<FollowingPage, FastApiError> {
    let params = query.validated()?;
    let mysql = &state.mysql;
    let (total,): (i64,) = mysql
        .fetch_one(count_sql(BY_USER), (user,))
        .await
        .map_err(internal)?;
    let follows: Vec<FollowRow> = mysql
        .fetch_all(
            format!(
                "{} ORDER BY subscription_follows.created_at DESC LIMIT ?, ?",
                accepted(BY_USER)
            ),
            (user, params.skip, params.limit),
        )
        .await
        .map_err(internal)?;
    let mut items = Vec::with_capacity(follows.len());
    if follows.is_empty() {
        return Ok(FollowingPage { total, items });
    }
    let ids = follows
        .iter()
        .map(|f| i64::from(f.subscription_id))
        .collect::<Vec<_>>();
    let placeholders = vec!["?"; ids.len()].join(", ");
    let kind_sql = format!(
        "SELECT {} FROM kinds WHERE kinds.id IN ({placeholders}) \
         AND kinds.kind = 'Subscription' AND kinds.is_active = true",
        KindRow::COLUMNS,
    );
    let rows: Vec<KindRow> = mysql.fetch_all(kind_sql, ids).await.map_err(internal)?;
    let mut seen = HashSet::new();
    let workspace_ids = rows
        .iter()
        .filter_map(workspace_id)
        .filter(|id| seen.insert(*id))
        .collect::<Vec<_>>();
    let mut cache = state
        .workspace_repository
        .fetch_repo_fields(mysql, &workspace_ids)
        .await
        .map_err(internal)?;
    let by_id = rows
        .into_iter()
        .map(|r| (r.id, r))
        .collect::<HashMap<_, _>>();
    let current_sql = format!(
        "{} LIMIT 1",
        accepted(&format!("{BY_SUBSCRIPTION} AND {BY_USER}"))
    );
    let followers_sql = count_sql(BY_SUBSCRIPTION);
    for follow in follows {
        let Some(row) = by_id.get(&follow.subscription_id) else {
            continue;
        };
        validated_display_name(&row.json.0)?;
        let id = i64::from(row.id);
        let (count,): (i64,) = mysql
            .fetch_one(&followers_sql, (id,))
            .await
            .map_err(internal)?;
        let current: Option<MysqlRow> = mysql
            .fetch_optional(&current_sql, (id, user))
            .await
            .map_err(internal)?;
        let owner = fetch_user(mysql, i64::from(row.user_id)).await?;
        let repo = workspace_fields(state, row, &mut cache)
            .await
            .map_err(internal)?;
        items.push(FollowedItem {
            subscription: followed_subscription(
                row,
                repo,
                count,
                current.is_some(),
                owner.map(|u| u.user_name),
            ),
            follow_type: follow.follow_type,
            followed_at: pydantic_datetime(follow.created_at),
        });
    }
    Ok(FollowingPage { total, items })
}

fn workspace_id(row: &KindRow) -> Option<i64> {
    internal_i64(&row.json.0["_internal"], "workspace_id").filter(|id| *id != 0)
}

async fn workspace_fields(
    state: &SubscriptionState,
    row: &KindRow,
    cache: &mut HashMap<i64, RepoFields>,
) -> Result<RepoFields, MysqlError> {
    if let Some(id) = workspace_id(row) {
        if let Some(fields) = cache.get(&id) {
            return Ok(fields.clone());
        }
        // Missing workspace in the batch: recheck the active row before returning empty fields.
        let tables = state.task_store.message_edit_tables(id).await?;
        let t = &tables.tasks;
        let columns = wegent_task_store::task_store_statements::task_projection(t);
        let sql = format!(
            "SELECT {columns} FROM {t} WHERE {t}.id = ? \
             AND {t}.kind = 'Workspace' AND {t}.is_active = 1 LIMIT 1"
        );
        let workspace: Option<MysqlRow> = state.mysql.fetch_optional(sql, (id,)).await?;
        if let Some(workspace) = workspace {
            let document: Json<Value> =
                wegent_task_store::task_store_edit::edit_task_column(&workspace, "json")?;
            let fields = extract_repo_fields(&document.0);
            cache.insert(id, fields.clone());
            return Ok(fields);
        }
    } else {
        let reference = &row.json.0["spec"]["workspaceRef"];
        if let Some(name) = reference["name"].as_str()
            && let Some(workspace) = state
                .task_store
                .get_workspace_by_ref(
                    i64::from(row.user_id),
                    name,
                    reference["namespace"].as_str().unwrap_or("default"),
                )
                .await?
            && let Some(document) = workspace.get::<Json<Value>>("json")?
        {
            return Ok(extract_repo_fields(&document.0));
        }
    }
    Ok(RepoFields::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as Cell};
    use crate::subscription::tests::state_with_mysql;
    use serde_json::json;

    fn follow(id: i32) -> Row {
        vec![
            ("subscription_follows_id", Cell::I32(id)),
            ("subscription_follows_subscription_id", Cell::I32(id)),
            ("subscription_follows_follower_user_id", Cell::I32(5)),
            (
                "subscription_follows_follow_type",
                Cell::Text("direct".into()),
            ),
            ("subscription_follows_invited_by_user_id", Cell::I32(0)),
            (
                "subscription_follows_invitation_status",
                Cell::Text("accepted".into()),
            ),
            ("subscription_follows_invited_at", Cell::Null),
            ("subscription_follows_responded_at", Cell::Null),
            ("subscription_follows_created_at", Cell::DateTime),
            ("subscription_follows_updated_at", Cell::DateTime),
            ("subscription_follows_config", Cell::Null),
        ]
    }

    #[tokio::test]
    async fn accepted_page_counts_missing_targets_but_only_renders_active_subscriptions() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, _)| *path == "/api/users/me/following-subscriptions")
        );
        let fixture=MysqlRows::start_results(|sql|{
            let row=if sql.starts_with("SELECT count(*)") {
                vec![("count_1",Cell::I64(if sql.contains("WHERE subscription_follows.subscription_id") {3} else {2}))]
            } else if sql.contains("FROM subscription_follows") {
                if sql.contains("ORDER BY") {return (follow(7),vec![follow(7),follow(8)])}
                follow(8)
            } else if sql.contains("FROM kinds") {
                vec![
                    ("kinds_id",Cell::I32(8)),("kinds_user_id",Cell::I32(10)),
                    ("kinds_kind",Cell::Text("Subscription".into())),("kinds_name",Cell::Text("updates".into())),
                    ("kinds_namespace",Cell::Text("default".into())),
                    ("kinds_json",Cell::Text(json!({"spec":{"displayName":"Updates","skillRefs":[{"name":"private"}]},"_internal":{"workspace_id":41,"is_rental":true}}).to_string())),
                    ("kinds_is_active",Cell::I8(1)),("kinds_created_at",Cell::DateTime),("kinds_updated_at",Cell::DateTime)
                ]
            } else if sql.contains("FROM tasks") {
                vec![
                    ("tasks_id",Cell::I64(41)),("tasks_user_id",Cell::I64(10)),
                    ("tasks_kind",Cell::Text("Workspace".into())),("tasks_name",Cell::Text("example".into())),
                    ("tasks_namespace",Cell::Text("default".into())),
                    ("tasks_json",Cell::Text(json!({"spec":{"repository":{"gitRepo":"sample"}}}).to_string())),
                ]
            } else {
                assert!(sql.contains("FROM users"));
                return (vec![("users_id",Cell::I32(10))],vec![])
            };
            (row.clone(),vec![row])
        }).await;
        let state = state_with_mysql(fixture.mysql.clone());
        let result = following(&state, 5, &InvitationListQuery::default())
            .await
            .unwrap();
        assert_eq!(result.total, 2);
        assert_eq!(result.items.len(), 1);
        let item = serde_json::to_value(&result.items[0]).unwrap();
        let subscription = &item["subscription"];
        assert_eq!(subscription["id"], 8);
        assert_eq!(subscription["git_repo"], "sample");
        assert_eq!(subscription["followers_count"], 3);
        assert_eq!(subscription["is_following"], true);
        assert!(subscription["owner_username"].is_null());
        assert!(subscription["market_whitelist_user_ids"].is_null());
        assert!(subscription["skill_refs"].is_null());
        assert_eq!(subscription["is_rental"], false);
        let queries = fixture.queries();
        assert_eq!(queries.len(), 7);
        assert!(queries[1].ends_with("ORDER BY subscription_follows.created_at DESC LIMIT ?, ?"));
        assert!(queries[2].contains("kinds.id IN (?, ?)"));
        assert!(queries[3].starts_with("SELECT tasks.id AS tasks_id"));
        assert!(queries[4].contains("subscription_follows.subscription_id = ?"));
        assert!(queries[5].contains("subscription_follows.follower_user_id = ?"));
    }

    #[tokio::test]
    async fn empty_page_avoids_empty_in_clause() {
        let fixture = MysqlRows::start_results(|sql| {
            if sql.starts_with("SELECT count(*)") {
                let count = vec![("count_1", Cell::I64(1))];
                (count.clone(), vec![count])
            } else {
                (follow(1), vec![])
            }
        })
        .await;
        let state = state_with_mysql(fixture.mysql.clone());
        let result = following(
            &state,
            5,
            &InvitationListQuery {
                page: Some("2".into()),
                limit: Some("1".into()),
            },
        )
        .await
        .unwrap();
        assert_eq!(result.total, 1);
        assert!(result.items.is_empty());
        assert_eq!(fixture.queries().len(), 2);
    }
}
