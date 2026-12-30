// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Current user's rented subscriptions, including each original owner's id.
use super::{fetch_user_subscriptions, internal_error};
use crate::SubscriptionState;
use crate::http_compat::FastApiError;
use crate::subscriptions_list::KindRow;
use crate::subscriptions_list::convert::{
    ParsedDatetime, internal_datetime, internal_flag, internal_i64, internal_string,
    pydantic_aware_datetime, pydantic_datetime, validated_trigger_config,
};
use crate::users_me_subscription_invitations::parse_query_int;
use brz_mysql::Mysql;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Default, Deserialize)]
pub struct RentalQuery {
    skip: Option<String>,
    limit: Option<String>,
}

impl RentalQuery {
    fn page(&self) -> Result<(usize, usize), FastApiError> {
        Ok((
            parse_query_int(self.skip.as_deref(), "skip", 0, Some(0), None)? as usize,
            parse_query_int(self.limit.as_deref(), "limit", 20, Some(1), Some(100))? as usize,
        ))
    }
}

#[derive(Serialize)]
struct Rentals {
    total: usize,
    items: Vec<Rental>,
}

#[derive(Serialize, Deserialize)]
struct ModelRef {
    name: String,
    #[serde(default = "default_namespace")]
    namespace: String,
}
fn default_namespace() -> String {
    "default".into()
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum TriggerType {
    #[default]
    Cron,
    Interval,
    OneTime,
    Event,
}

#[derive(Serialize)]
struct Rental {
    id: i32,
    name: String,
    display_name: String,
    namespace: String,
    source_subscription_id: i64,
    source_subscription_name: String,
    source_subscription_display_name: String,
    source_owner_user_id: i32,
    source_owner_username: String,
    trigger_type: TriggerType,
    trigger_config: Value,
    model_ref: Option<ModelRef>,
    enabled: bool,
    last_execution_time: Option<String>,
    last_execution_status: Option<String>,
    next_execution_time: Option<String>,
    execution_count: i64,
    created_at: String,
    updated_at: String,
}

#[brz_http_server::get("/api/market/users/me/rentals")]
async fn get_user_rentals(
    #[inject(state)] state: &SubscriptionState,
    #[auth] user: crate::auth::SessionUser,
    query: brz_http_server::Query<RentalQuery>,
) -> Result<Rentals, FastApiError> {
    let (skip, limit) = query.page()?;
    let rows = fetch_user_subscriptions(&state.mysql, user.id)
        .await
        .map_err(internal_error)?;
    rentals(&state.mysql, rows, skip, limit).await
}

async fn rentals<M: Mysql>(
    mysql: &M,
    mut rows: Vec<KindRow>,
    skip: usize,
    limit: usize,
) -> Result<Rentals, FastApiError> {
    rows.retain(|row| internal_flag(&row.json.0["_internal"], "is_rental", false));
    let total = rows.len();
    rows.sort_by_key(|row| std::cmp::Reverse(row.updated_at));
    let mut items = Vec::new();
    for row in rows.into_iter().skip(skip).take(limit) {
        let source_id =
            internal_i64(&row.json.0["_internal"], "source_subscription_id").unwrap_or_default();
        let source: Option<KindRow> = if source_id != 0 {
            let sql = format!(
                "SELECT {} \nFROM kinds \nWHERE kinds.id = ? \n LIMIT 1",
                KindRow::COLUMNS
            );
            mysql
                .fetch_optional(sql, (source_id,))
                .await
                .map_err(internal_error)?
        } else {
            None
        };
        items.push(rental(row, source_id, source.map_or(0, |s| s.user_id))?);
    }
    Ok(Rentals { total, items })
}

fn rental(
    row: KindRow,
    source_subscription_id: i64,
    source_owner_user_id: i32,
) -> Result<Rental, FastApiError> {
    let internal = &row.json.0["_internal"];
    let spec = &row.json.0["spec"];
    let datetime = |key: &str| {
        internal_datetime(internal, key).map(|dt| match dt {
            ParsedDatetime::Naive(v) => pydantic_datetime(v),
            ParsedDatetime::Aware(v) => pydantic_aware_datetime(&v),
        })
    };
    Ok(Rental {
        id: row.id,
        name: row.name,
        namespace: row.namespace,
        display_name: internal_string(spec, "displayName").unwrap_or_default(),
        source_subscription_id,
        source_subscription_name: internal_string(internal, "source_subscription_name")
            .unwrap_or_default(),
        source_subscription_display_name: internal_string(
            internal,
            "source_subscription_display_name",
        )
        .unwrap_or_default(),
        source_owner_user_id,
        source_owner_username: internal_string(internal, "source_owner_username")
            .unwrap_or_default(),
        trigger_type: internal
            .get("trigger_type")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| FastApiError::unhandled())?
            .unwrap_or_default(),
        trigger_config: validated_trigger_config(&spec.get("trigger").cloned()).0,
        model_ref: serde_json::from_value(spec["modelRef"].clone())
            .map_err(|_| FastApiError::unhandled())?,
        enabled: internal_flag(internal, "enabled", true),
        last_execution_time: datetime("last_execution_time"),
        last_execution_status: internal_string(internal, "last_execution_status"),
        next_execution_time: datetime("next_execution_time"),
        execution_count: internal_i64(internal, "execution_count").unwrap_or_default(),
        created_at: pydantic_datetime(row.created_at),
        updated_at: pydantic_datetime(row.updated_at),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;
    use serde_json::json;

    fn row(id: i32, day: u32) -> KindRow {
        let date = chrono::NaiveDate::from_ymd_opt(2026, 1, day)
            .unwrap()
            .and_hms_opt(0, 0, 0)
            .unwrap();
        KindRow {
            id,
            user_id: 2,
            kind: "Subscription".into(),
            name: "test".into(),
            namespace: "default".into(),
            is_active: 1,
            created_at: date,
            updated_at: date,
            json: brz_mysql::Json(
                json!({"spec":{"displayName":"Sample","modelRef":{"name":"example","namespace":"org"},"trigger":{"type":"cron","cron":{"expression":"0 8 * * *"}}},
                "_internal":{"is_rental":true,"source_subscription_id":id+100,"last_execution_time":"invalid","next_execution_time":"2026-03-01T02:00:00+00:00"}}),
            ),
        }
    }

    #[test]
    fn pagination_bounds() {
        assert_eq!(RentalQuery::default().page().unwrap(), (0, 20));
        for (skip, limit) in [("-1", "10"), ("0", "0"), ("0", "101"), ("bad", "1")] {
            assert!(
                RentalQuery {
                    skip: Some(skip.into()),
                    limit: Some(limit.into())
                }
                .page()
                .is_err()
            );
        }
    }

    #[tokio::test]
    async fn page_only_resolves_selected_sources() {
        let mysql = KindQueryCapture::default();
        let mut owned = row(4, 4);
        owned.json.0["_internal"]["is_rental"] = json!(false);
        let page = rentals(&mysql, vec![row(1, 1), owned, row(2, 2), row(3, 3)], 1, 1)
            .await
            .unwrap();
        assert_eq!(page.total, 3);
        assert_eq!(page.items.len(), 1);
        let item = &page.items[0];
        assert_eq!(item.id, 2);
        assert_eq!(item.source_owner_user_id, 0);
        assert!(item.enabled);
        assert!(item.last_execution_time.is_none());
        assert_eq!(
            item.next_execution_time.as_deref(),
            Some("2026-03-01T02:00:00Z")
        );
        assert_eq!(item.model_ref.as_ref().unwrap().namespace, "org");
        assert_eq!(item.trigger_config["expression"], "0 8 * * *");
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].first_integer, Some(102));
        assert!(
            queries[0]
                .sql
                .ends_with("FROM kinds WHERE kinds.id = ? LIMIT 1")
        );
    }

    #[tokio::test]
    async fn absent_source_does_not_issue_a_lookup() {
        let mysql = KindQueryCapture::default();
        let mut r = row(1, 1);
        r.json.0["_internal"] = json!({"is_rental":true});
        let page = rentals(&mysql, vec![r], 0, 20).await.unwrap();
        assert_eq!(page.items[0].source_subscription_id, 0);
        assert!(mysql.queries().is_empty());
    }
}
