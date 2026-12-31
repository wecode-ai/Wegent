//! Scan active subscriptions by primary key. A page is a hint, not permission
//! to mutate a subscription after an earlier dispatch may have committed.
use super::model::{self, Subscription};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::Value;

const BATCH_SIZE: usize = 100;

/// Both projection and revalidation use one scan's clock and policy.
#[derive(Clone, Copy)]
pub(super) struct Filter {
    pub(super) now: NaiveDateTime,
    pub(super) min_minutes: i64,
}

#[derive(FromMysqlRow)]
struct Projection {
    #[mysql(rename = "kinds_id")]
    id: i64,
    enabled: Option<Json<Value>>,
    expires_at: Option<Json<Value>>,
    trigger_type: Option<Json<Value>>,
    next_execution_time: Option<Json<Value>>,
    trigger: Option<Json<Value>>,
    wiki_ref: Option<Json<Value>>,
}

pub(super) enum Candidate {
    Invalid,
    Reload(i64),
}

pub(super) enum Action {
    Invalid,
    Expire(Subscription),
    Dispatch(Subscription),
    Rejected(i64, String),
}

fn page_sql(cursor: i64) -> String {
    format!(
        r#"SELECT kinds.id AS kinds_id,
        JSON_EXTRACT(kinds.json, '$.\"_internal\".\"enabled\"') AS enabled,
        JSON_EXTRACT(kinds.json, '$.\"_internal\".\"expires_at\"') AS expires_at,
        JSON_EXTRACT(kinds.json, '$.\"_internal\".\"trigger_type\"') AS trigger_type,
        JSON_EXTRACT(kinds.json, '$.\"_internal\".\"next_execution_time\"') AS next_execution_time,
        JSON_EXTRACT(kinds.json, '$.\"spec\".\"trigger\"') AS `trigger`,
        JSON_EXTRACT(kinds.json, '$.\"spec\".\"codeWikiRef\"') AS wiki_ref
        FROM kinds WHERE kinds.kind = 'Subscription' AND kinds.is_active IS true
        AND kinds.id > {cursor} ORDER BY kinds.id LIMIT {BATCH_SIZE}"#
    )
}

#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Skip,
    Invalid,
    Expire,
    Dispatch,
}

fn decide(doc: &Value, filter: Filter) -> Decision {
    let internal = &doc["_internal"];
    classify(
        internal.get("enabled"),
        &internal["expires_at"],
        &internal["trigger_type"],
        &internal["next_execution_time"],
        &doc["spec"]["trigger"],
        &doc["spec"]["codeWikiRef"],
        filter,
    )
}

fn classify(
    flag: Option<&Value>,
    expiry: &Value,
    kind: &Value,
    next: &Value,
    trigger: &Value,
    wiki: &Value,
    filter: Filter,
) -> Decision {
    if wiki["id"].as_i64().is_some_and(|id| id > 0) || flag.is_some_and(|v| !enabled(v)) {
        return Decision::Skip;
    }
    if model::datetime(expiry).is_some_and(|expiry| expiry <= filter.now) {
        return Decision::Expire;
    }
    if !matches!(kind.as_str(), Some("cron" | "interval" | "one_time")) {
        return Decision::Skip;
    }
    if !model::valid_trigger(trigger, filter.min_minutes) {
        return Decision::Invalid;
    }
    // Python compares against a naive UTC clock. A timezone-aware next
    // execution is not comparable and is skipped by the scheduler.
    if next
        .as_str()
        .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
    {
        return Decision::Skip;
    }
    if model::datetime(next).is_some_and(|time| time <= filter.now) {
        Decision::Dispatch
    } else {
        Decision::Skip
    }
}

fn enabled(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(m) => !m.is_empty(),
    }
}

impl Projection {
    fn candidate(self, filter: Filter) -> Option<Candidate> {
        fn field(v: &Option<Json<Value>>) -> &Value {
            v.as_ref().map(|v| &v.0).unwrap_or(&Value::Null)
        }
        // A missing path and JSON null are both provisional on a page.
        // The full row distinguishes them before a write.
        let flag = self.enabled.as_ref().map(|v| &v.0).filter(|v| !v.is_null());
        match classify(
            flag,
            field(&self.expires_at),
            field(&self.trigger_type),
            field(&self.next_execution_time),
            field(&self.trigger),
            field(&self.wiki_ref),
            filter,
        ) {
            Decision::Skip => None,
            Decision::Invalid => Some(Candidate::Invalid),
            Decision::Expire | Decision::Dispatch => Some(Candidate::Reload(self.id)),
        }
    }
}

pub(super) async fn load(
    mysql: &mut impl MysqlTransaction,
    cursor: i64,
    filter: Filter,
) -> MysqlResult<Option<(i64, Vec<Candidate>)>> {
    let rows: Vec<Projection> = mysql.fetch_all(page_sql(cursor), ()).await?;
    let Some(last) = rows.last() else {
        return Ok(None);
    };
    let last_id = last.id;
    Ok(Some((
        last_id,
        rows.into_iter()
            .filter_map(|row| row.candidate(filter))
            .collect(),
    )))
}

fn invalid_dispatch(doc: &Value) -> Option<&'static str> {
    for path in [
        "/metadata/name",
        "/spec/displayName",
        "/spec/teamRef/name",
        "/spec/trigger/type",
        "/spec/promptTemplate",
    ] {
        if !doc.pointer(path).is_some_and(Value::is_string) {
            return Some(path);
        }
    }
    if doc["_internal"]["is_rental"] != true
        && doc["spec"]["promptTemplate"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
    {
        return Some("Prompt template resolved to empty string");
    }
    None
}

pub(super) async fn resolve(
    mysql: &mut impl MysqlTransaction,
    candidate: Candidate,
    filter: Filter,
) -> MysqlResult<Option<Action>> {
    let Candidate::Reload(id) = candidate else {
        return Ok(Some(Action::Invalid));
    };
    let statement = model::subscription_statement(true).replacen('?', &id.to_string(), 1);
    let Some(row): Option<Subscription> = mysql.fetch_optional(statement, ()).await? else {
        return Ok(None);
    };
    Ok(match decide(&row.json.0, filter) {
        Decision::Skip => None,
        Decision::Invalid => Some(Action::Invalid),
        Decision::Expire => Some(Action::Expire(row)),
        Decision::Dispatch => Some(match invalid_dispatch(&row.json.0) {
            Some(reason) => Action::Rejected(id, reason.into()),
            None => Action::Dispatch(row),
        }),
    })
}

/// A rental may have been edited while resolving its unavailable source.
/// Recheck on the writer before replacing the document to skip this slot.
pub(super) async fn lock_unchanged(
    mysql: &mut impl MysqlTransaction,
    snapshot: &Subscription,
) -> MysqlResult<bool> {
    let statement =
        model::subscription_statement(true).replace('?', &snapshot.id.to_string()) + " FOR UPDATE";
    let current: Option<Subscription> = mysql.fetch_optional(statement, ()).await?;
    Ok(current.is_some_and(|row| {
        row.user_id == snapshot.user_id
            && row.namespace == snapshot.namespace
            && row.name == snapshot.name
            && row.json.0 == snapshot.json.0
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn due() -> Value {
        json!({"metadata":{"name":"job"},"spec":{"displayName":"Demo","promptTemplate":"Go","teamRef":{"name":"team"},"trigger":{"type":"one_time"}},"_internal":{"trigger_type":"one_time","next_execution_time":"2025-01-01T00:00:00"}})
    }
    #[test]
    fn page_uses_the_last_seen_key_and_only_schedule_fields() {
        let sql = page_sql(55);
        assert!(sql.ends_with("kinds.id > 55 ORDER BY kinds.id LIMIT 100"));
        assert_eq!(sql.matches("JSON_EXTRACT").count(), 6);
        assert!(!sql.contains("AS kinds_json"));
    }
    #[test]
    fn due_rows_are_rechecked_before_any_mutation() {
        let filter = Filter {
            now: "2025-01-01T00:00:00".parse().unwrap(),
            min_minutes: 15,
        };
        let mut row = due();
        assert_eq!(decide(&row, filter), Decision::Dispatch);
        row["_internal"]["enabled"] = json!(false);
        assert_eq!(decide(&row, filter), Decision::Skip);
        row["_internal"]["enabled"] = json!(true);
        row["_internal"]["expires_at"] = json!("2025-01-01T00:00:00Z");
        assert_eq!(decide(&row, filter), Decision::Expire);
        row["spec"]["codeWikiRef"] = json!({"id":12});
        assert_eq!(decide(&row, filter), Decision::Skip);
    }
    #[test]
    fn invalid_subscriptions_do_not_create_executions() {
        let mut row = due();
        assert!(invalid_dispatch(&row).is_none());
        row["spec"]["promptTemplate"] = json!(" ");
        assert_eq!(
            invalid_dispatch(&row),
            Some("Prompt template resolved to empty string")
        );
        row["spec"].as_object_mut().unwrap().remove("teamRef");
        assert_eq!(invalid_dispatch(&row), Some("/spec/teamRef/name"));
    }
}
