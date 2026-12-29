// SPDX-License-Identifier: Apache-2.0

//! `GET /api/subscriptions/discover` — public subscription discovery.
//!
//! Mirrors `app.api.endpoints.adapter.subscriptions.discover_subscriptions`
//! (the static `/discover` route declared before the `/{subscription_id}`
//! dynamic route) and `SubscriptionFollowService.discover_subscriptions`
//! (`app/services/subscription/follow_service.py`).
//!
//! Source pipeline:
//! 1. FastAPI validates the query (`page >= 1`, `1 <= limit <= 100`;
//!    defaults `page = 1`, `limit = 50`, `sort_by = "popularity"`).
//! 2. `security.get_current_user` — JWT session decode plus the labeled
//!    `users` lookup.
//! 3. One `kinds` read of every active Subscription row; each CRD is
//!    validated for reading and dropped unless `spec.visibility` is
//!    `public` (an optional case-insensitive `search` narrows the set).
//! 4. Per public row: the accepted-follower count, the caller's own accepted
//!    follow, then the owner `users` row.
//! 5. A stable sort (`popularity` by follower count, otherwise `recent` by
//!    `updated_at`) and the `[skip : skip + limit]` slice decide the page;
//!    `total` counts every public row before pagination.
//!
//! Response field order is the pydantic declaration order:
//! `DiscoverSubscriptionsListResponse` (`total`, `items`), each
//! `DiscoverSubscriptionResponse` (`id, name, display_name, description,
//! task_type, owner_user_id, owner_username, followers_count, is_following,
//! created_at, updated_at`).
use brz_mysql::{FromMysqlRow, Mysql};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};

use crate::SubscriptionState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::subscriptions_list::KindRow;
use crate::subscriptions_list::convert::{SubscriptionJson, pydantic_datetime};
use crate::users_me_subscription_invitations::{FOLLOW_COLUMNS, fetch_user, parse_query_int};

/// `SubscriptionVisibility.PUBLIC`.
const PUBLIC_VISIBILITY: &str = "public";
/// `SubscriptionTaskType.COLLECTION`, the pydantic default.
const DEFAULT_TASK_TYPE: &str = "collection";

/// `db.query(Kind).filter(kind='Subscription', is_active=true).all()`.
fn active_subscriptions_sql() -> String {
    format!(
        "SELECT {} \nFROM kinds \nWHERE kinds.kind = 'Subscription' AND kinds.is_active = true",
        KindRow::COLUMNS
    )
}

/// `get_followers_count`: `query.count()` wraps the labeled follow projection
/// in `SELECT count(*) ... AS anon_1` restricted to accepted follows.
fn followers_count_sql() -> String {
    format!(
        "SELECT count(*) AS count_1 \nFROM (SELECT {FOLLOW_COLUMNS} \
         \nFROM subscription_follows \nWHERE subscription_follows.subscription_id = ? \
         AND subscription_follows.invitation_status = 'accepted') AS anon_1"
    )
}

/// `is_following`: the accepted follow of this user for the subscription,
/// `LIMIT 1` (the source renders a newline before the clause).
fn is_following_sql() -> String {
    format!(
        "SELECT {FOLLOW_COLUMNS} \nFROM subscription_follows \
         \nWHERE subscription_follows.subscription_id = ? \
         AND subscription_follows.follower_user_id = ? \
         AND subscription_follows.invitation_status = 'accepted' \n LIMIT 1"
    )
}

/// Query parameters of the discover endpoint (`sort_by` is an unvalidated
/// string: any value other than `popularity` behaves like `recent`).
#[derive(Debug, Default, Deserialize)]
pub struct DiscoverQuery {
    #[serde(default)]
    pub sort_by: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub page: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

/// Validated discover parameters.
#[derive(Debug)]
struct DiscoverParams {
    sort_by: String,
    search: Option<String>,
    skip: i64,
    limit: i64,
}

impl DiscoverQuery {
    /// Validate the FastAPI query contract. Defaults: `page = 1`,
    /// `limit = 50`, `sort_by = "popularity"`; `skip = (page - 1) * limit`.
    fn validated(&self) -> Result<DiscoverParams, FastApiError> {
        let page = parse_query_int(self.page.as_deref(), "page", 1, Some(1), None)?;
        let limit = parse_query_int(self.limit.as_deref(), "limit", 50, Some(1), Some(100))?;
        Ok(DiscoverParams {
            sort_by: self
                .sort_by
                .clone()
                .unwrap_or_else(|| "popularity".to_owned()),
            // `if search:` — an empty query value disables the filter.
            search: self.search.clone().filter(|value| !value.is_empty()),
            skip: (page - 1).saturating_mul(limit),
            limit,
        })
    }
}

/// One `DiscoverSubscriptionsListResponse` in pydantic field order.
#[derive(Debug, Serialize)]
struct DiscoverResponse {
    total: usize,
    items: Vec<DiscoverItem>,
}

/// One `DiscoverSubscriptionResponse` in pydantic field declaration order.
#[derive(Debug, Serialize)]
struct DiscoverItem {
    id: i32,
    name: String,
    display_name: String,
    description: Option<String>,
    task_type: String,
    owner_user_id: i32,
    owner_username: String,
    followers_count: i64,
    is_following: bool,
    created_at: String,
    updated_at: String,
}

/// The `count(*) AS count_1` row of `get_followers_count`.
#[derive(Debug, FromMysqlRow)]
struct CountRow {
    count_1: i64,
}

/// Existence probe for `is_following`: only the selected `id` column is
/// decoded, so the query keeps the source's full labeled projection.
#[derive(Debug, FromMysqlRow)]
struct ExistsRow {
    #[allow(dead_code, reason = "selected to match source column list")]
    #[mysql(rename = "subscription_follows_id")]
    id: i32,
}

/// One resolved public subscription, kept with its sort keys until the page
/// slice is taken.
struct Candidate {
    followers_count: i64,
    updated_at: NaiveDateTime,
    item: DiscoverItem,
}

/// The `spec` block of a readable subscription CRD. `Subscription.model_validate`
/// requires `displayName`; `taskType` and `visibility` default in the pydantic
/// model. Deserializing from `&Value` keeps the stored document unmoved.
fn parse_spec(document: &serde_json::Value) -> Result<SubscriptionJson, FastApiError> {
    use serde::Deserialize as _;
    SubscriptionJson::deserialize(document).map_err(|error| {
        tracing::error!(%error, "subscription discover CRD parse failure");
        FastApiError::unhandled()
    })
}

/// `search_lower in displayName.lower() or search_lower in description.lower()`.
fn matches_search(
    spec: &crate::subscriptions_list::convert::SubscriptionSpecJson,
    needle: &str,
) -> bool {
    let display_hit = spec
        .display_name
        .as_deref()
        .is_some_and(|name| name.to_lowercase().contains(needle));
    let description_hit = spec
        .description
        .as_deref()
        .is_some_and(|description| description.to_lowercase().contains(needle));
    display_hit || description_hit
}

/// `discover_subscriptions`: load public subscriptions, then resolve the
/// per-row follower/follow/owner reads in source order.
async fn discover<M: Mysql>(
    mysql: &M,
    user_id: i64,
    query: &DiscoverQuery,
) -> Result<DiscoverResponse, FastApiError> {
    let params = query.validated()?;

    let rows: Vec<KindRow> = mysql
        .fetch_all(active_subscriptions_sql(), ())
        .await
        .map_err(|error| {
            tracing::error!(%error, "subscription discover kinds database failure");
            FastApiError::unhandled()
        })?;

    let mut candidates: Vec<Candidate> = Vec::new();
    // `search_lower` is computed once per request, not once per stored row.
    let needle_lower = params.search.as_deref().map(str::to_lowercase);
    for row in &rows {
        let crd = parse_spec(&row.json.0)?;
        let spec = crd.spec.unwrap_or_default();
        // `_validate_subscription_for_read` runs for every stored row before
        // the visibility filter, and `Subscription.model_validate` requires
        // `spec.displayName`.
        let display_name = spec.display_name.clone().ok_or_else(|| {
            tracing::error!("subscription discover CRD missing spec.displayName");
            FastApiError::unhandled()
        })?;
        let visibility = spec.visibility.as_deref().unwrap_or("private");
        if visibility != PUBLIC_VISIBILITY {
            continue;
        }
        if let Some(needle) = needle_lower.as_deref()
            && !matches_search(&spec, needle)
        {
            continue;
        }

        let count: Option<CountRow> = mysql
            .fetch_optional(followers_count_sql(), (i64::from(row.id),))
            .await
            .map_err(|error| {
                tracing::error!(%error, "subscription discover follower count failure");
                FastApiError::unhandled()
            })?;
        let followers_count = count.map_or(0, |row| row.count_1);

        let follow: Option<ExistsRow> = mysql
            .fetch_optional(is_following_sql(), (i64::from(row.id), user_id))
            .await
            .map_err(|error| {
                tracing::error!(%error, "subscription discover follow lookup failure");
                FastApiError::unhandled()
            })?;
        let is_following = follow.is_some();

        let owner = fetch_user(mysql, i64::from(row.user_id)).await?;

        candidates.push(Candidate {
            followers_count,
            updated_at: row.updated_at,
            item: DiscoverItem {
                id: row.id,
                name: row.name.clone(),
                display_name,
                description: spec.description,
                task_type: spec
                    .task_type
                    .unwrap_or_else(|| DEFAULT_TASK_TYPE.to_owned()),
                owner_user_id: row.user_id,
                owner_username: owner.map(|user| user.user_name).unwrap_or_default(),
                followers_count,
                is_following,
                created_at: pydantic_datetime(row.created_at),
                updated_at: pydantic_datetime(row.updated_at),
            },
        });
    }

    // Python's `sort(key=..., reverse=True)` is stable, so ties keep the
    // order of the subscription read.
    if params.sort_by == "popularity" {
        candidates.sort_by_key(|item| std::cmp::Reverse(item.followers_count));
    } else {
        candidates.sort_by_key(|item| std::cmp::Reverse(item.updated_at));
    }

    let total = candidates.len();
    let skip = usize::try_from(params.skip).unwrap_or(usize::MAX);
    let limit = usize::try_from(params.limit).unwrap_or(usize::MAX);
    let items = candidates
        .into_iter()
        .skip(skip)
        .take(limit)
        .map(|candidate| candidate.item)
        .collect();
    Ok(DiscoverResponse { total, items })
}

/// GET /api/subscriptions/discover: the discover free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/subscriptions/discover")]
async fn discover_subscriptions(
    #[inject(state)] state: &SubscriptionState,
    #[auth] current_user: SessionUser,
    query: brz_http_server::Query<DiscoverQuery>,
) -> Result<DiscoverResponse, FastApiError> {
    discover(&state.mysql, i64::from(current_user.id), &query).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json_contract_tests::serialized;
    use crate::sql_test_support::KindQueryCapture;
    use serde_json::json;

    #[test]
    fn default_query_matches_source_defaults() {
        let params = DiscoverQuery::default().validated().unwrap();
        assert_eq!(params.sort_by, "popularity");
        assert_eq!(params.skip, 0);
        assert_eq!(params.limit, 50);
        assert!(params.search.is_none());
    }

    #[test]
    fn explicit_query_parses_and_empty_search_is_falsy() {
        let params = DiscoverQuery {
            sort_by: Some("recent".to_owned()),
            search: Some(String::new()),
            page: Some("2".to_owned()),
            limit: Some("20".to_owned()),
        }
        .validated()
        .unwrap();
        assert_eq!(params.sort_by, "recent");
        assert_eq!(params.skip, 20);
        assert_eq!(params.limit, 20);
        assert!(params.search.is_none());
    }

    #[test]
    fn rejects_out_of_range_pagination() {
        for query in [
            DiscoverQuery {
                page: Some("0".to_owned()),
                ..Default::default()
            },
            DiscoverQuery {
                limit: Some("101".to_owned()),
                ..Default::default()
            },
        ] {
            let error = query.validated().unwrap_err();
            assert_eq!(
                error.status(),
                brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }

    #[test]
    fn statements_match_the_recorded_source_rendering() {
        assert_eq!(
            followers_count_sql(),
            "SELECT count(*) AS count_1 \nFROM (SELECT subscription_follows.id AS \
             subscription_follows_id, subscription_follows.subscription_id AS \
             subscription_follows_subscription_id, subscription_follows.follower_user_id AS \
             subscription_follows_follower_user_id, subscription_follows.follow_type AS \
             subscription_follows_follow_type, subscription_follows.invited_by_user_id AS \
             subscription_follows_invited_by_user_id, subscription_follows.invitation_status AS \
             subscription_follows_invitation_status, subscription_follows.invited_at AS \
             subscription_follows_invited_at, subscription_follows.responded_at AS \
             subscription_follows_responded_at, subscription_follows.created_at AS \
             subscription_follows_created_at, subscription_follows.updated_at AS \
             subscription_follows_updated_at, subscription_follows.config AS \
             subscription_follows_config \nFROM subscription_follows \nWHERE \
             subscription_follows.subscription_id = ? AND \
             subscription_follows.invitation_status = 'accepted') AS anon_1"
        );
        assert!(is_following_sql().ends_with("'accepted' \n LIMIT 1"));
        assert!(
            active_subscriptions_sql()
                .ends_with("WHERE kinds.kind = 'Subscription' AND kinds.is_active = true")
        );
    }

    /// The literal `/discover` route is registered alongside the dynamic
    /// `/{subscription_id}` template. `brz-http-router` resolves exact literal
    /// rules before parameter patterns (the same ordering the existing
    /// `/api/subscriptions/executions` routes rely on), so the static route
    /// keeps the source's `MUST be defined before /{subscription_id}` rule.
    #[tokio::test]
    async fn discover_route_is_registered_as_a_literal() {
        let fixture = crate::sql_test_support::mysql_rows::MysqlRows::start(|_| Vec::new()).await;
        let router = crate::routes(crate::subscription::tests::state_with_mysql(
            fixture.mysql.clone(),
        ))
        .unwrap();
        assert!(router.matches("GET", "/api/subscriptions/discover"));
        let registered = crate::registered_routes();
        assert!(registered.iter().any(|(path, methods)| {
            *path == "/api/subscriptions/discover" && methods & (1 << 1) != 0
        }));
        assert!(
            registered
                .iter()
                .any(|(path, _)| *path == "/api/subscriptions/:subscription_id")
        );
    }

    #[tokio::test]
    async fn no_rows_issues_only_the_kinds_read() {
        let mysql = KindQueryCapture::default();
        let response = discover(&mysql, 1621, &DiscoverQuery::default())
            .await
            .unwrap();
        assert_eq!(response.total, 0);
        assert!(response.items.is_empty());
        let captured = mysql.queries();
        assert_eq!(captured.len(), 1);
        assert!(captured[0].sql.contains("kinds.kind = 'Subscription'"));
    }

    /// One public row issues exactly the source's three per-row reads, in
    /// order: accepted-follower count, the caller's follow, then the owner.
    #[tokio::test]
    async fn public_rows_issue_count_follow_and_owner_reads() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as Cell};

        fn kinds_row() -> Row {
            vec![
                ("kinds_id", Cell::I32(112_949)),
                ("kinds_user_id", Cell::I32(86)),
                ("kinds_kind", Cell::Text("Subscription".into())),
                ("kinds_name", Cell::Text("wegentai".into())),
                ("kinds_namespace", Cell::Text("default".into())),
                (
                    "kinds_json",
                    Cell::Text(
                        json!({"spec":{"displayName":"Updates","description":"Daily",
                            "taskType":"collection","visibility":"public"}})
                        .to_string(),
                    ),
                ),
                ("kinds_is_active", Cell::I8(1)),
                ("kinds_created_at", Cell::DateTime),
                ("kinds_updated_at", Cell::DateTime),
            ]
        }

        let fixture = MysqlRows::start_results(|sql| {
            let row = if sql.starts_with("SELECT count(*)") {
                vec![("count_1", Cell::I64(191))]
            } else if sql.starts_with("SELECT subscription_follows.id AS") {
                vec![("subscription_follows_id", Cell::I32(11))]
            } else if sql.contains("FROM users") {
                vec![
                    ("users_id", Cell::I32(86)),
                    ("users_user_name", Cell::Text("owner".into())),
                    ("users_password_hash", Cell::Text(String::new())),
                    ("users_email", Cell::Null),
                    ("users_git_info", Cell::Text("{}".into())),
                    ("users_is_active", Cell::I8(1)),
                    ("users_role", Cell::Text("user".into())),
                    ("users_auth_source", Cell::Text("oidc".into())),
                    ("users_preferences", Cell::Text("{}".into())),
                    ("users_created_at", Cell::DateTime),
                    ("users_updated_at", Cell::DateTime),
                ]
            } else {
                assert!(sql.contains("kinds.kind = 'Subscription'"), "{sql}");
                kinds_row()
            };
            (row.clone(), vec![row])
        })
        .await;

        let response = discover(&fixture.mysql, 1621, &DiscoverQuery::default())
            .await
            .unwrap();
        assert_eq!(response.total, 1);
        let item = &response.items[0];
        assert_eq!(item.id, 112_949);
        assert_eq!(item.display_name, "Updates");
        assert_eq!(item.owner_username, "owner");
        assert_eq!(item.followers_count, 191);
        assert!(item.is_following);
        assert_eq!(item.created_at, "2026-10-23T00:00:00");

        let statements: Vec<String> = fixture.queries();
        assert_eq!(statements.len(), 4, "{statements:?}");
        assert!(statements[0].contains("kinds.kind = 'Subscription'"));
        assert!(statements[1].starts_with("SELECT count(*) AS count_1"));
        assert!(statements[2].starts_with("SELECT subscription_follows.id AS"));
        assert!(statements[2].ends_with("LIMIT 1"));
        assert!(statements[3].contains("FROM users"));
    }

    #[test]
    fn item_field_order_matches_pydantic() {
        let item = discover_item();
        assert_eq!(
            serialized(&item).unwrap(),
            json!({
                "id": 7,
                "name": "sub",
                "display_name": "Display",
                "description": "Description",
                "task_type": "collection",
                "owner_user_id": 3,
                "owner_username": "owner",
                "followers_count": 2,
                "is_following": true,
                "created_at": "2026-01-21T17:10:53",
                "updated_at": "2026-12-18T08:26:38"
            })
        );
    }

    fn discover_item() -> DiscoverItem {
        DiscoverItem {
            id: 7,
            name: "sub".to_owned(),
            display_name: "Display".to_owned(),
            description: Some("Description".to_owned()),
            task_type: "collection".to_owned(),
            owner_user_id: 3,
            owner_username: "owner".to_owned(),
            followers_count: 2,
            is_following: true,
            created_at: "2026-01-21T17:10:53".to_owned(),
            updated_at: "2026-12-18T08:26:38".to_owned(),
        }
    }

    /// The recorded 200 body renders `total` then `items`, and every item in
    /// pydantic declaration order; JSON object order is observable bytes.
    #[test]
    fn response_body_field_order_matches_pydantic() {
        let response = DiscoverResponse {
            total: 1,
            items: vec![discover_item()],
        };
        assert_eq!(
            serde_json::to_string(&response).unwrap(),
            "{\"total\":1,\"items\":[{\"id\":7,\"name\":\"sub\",\
             \"display_name\":\"Display\",\"description\":\"Description\",\
             \"task_type\":\"collection\",\"owner_user_id\":3,\
             \"owner_username\":\"owner\",\"followers_count\":2,\
             \"is_following\":true,\"created_at\":\"2026-01-21T17:10:53\",\
             \"updated_at\":\"2026-12-18T08:26:38\"}]}"
        );
    }
}
