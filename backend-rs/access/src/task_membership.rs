//! Approved, non-copied task membership queries.

use wegent_backend_persistence::request_sql::{RequestSql, RouteKey, fetch_optional_as};
use wegent_backend_persistence::sql_support::StatementArg;

pub const fn member_access_statement() -> &'static str {
    "SELECT 1 \nFROM resource_members \n\
             WHERE resource_members.resource_type = 'Task' AND resource_members.resource_id = ? \
             AND resource_members.entity_type = 'user' AND resource_members.entity_id = ? \
             AND resource_members.status = 'approved' AND resource_members.copied_resource_id = 0 \n\
             LIMIT 1"
}

/// `is_member`'s approved member-row check (only reached when the requesting
/// user is not the task owner).
///
/// Only row presence matters here, so the query selects a positional scalar
/// instead of coupling the probe to SQLAlchemy's labeled projection name.
pub async fn is_approved_member<M>(
    mysql: &M,
    task_id: i64,
    user_id: i64,
) -> brz_mysql::MysqlResult<bool>
where
    M: brz_mysql::Mysql,
{
    let row: Option<i64> = mysql
        .fetch_optional(member_access_statement(), (task_id, user_id.to_string()))
        .await?;
    Ok(approved_member_row_exists(row))
}

fn approved_member_row_exists(row: Option<i64>) -> bool {
    row.is_some()
}

/// Probe the indexed membership on the caller's transaction. A locking read
/// orders the message insert against an update that revokes the same grant.
pub async fn is_approved_member_on(
    sql: &mut dyn RequestSql,
    task_id: i64,
    user_id: i64,
    lock: bool,
) -> brz_mysql::MysqlResult<bool> {
    let statement = if lock {
        format!("{} FOR SHARE", member_access_statement())
    } else {
        member_access_statement().to_owned()
    };
    let row: Option<i64> = fetch_optional_as(
        sql,
        RouteKey::None,
        &statement,
        vec![
            StatementArg::Int(task_id),
            StatementArg::Str(user_id.to_string()),
        ],
    )
    .await?;
    Ok(approved_member_row_exists(row))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value};
    #[tokio::test]
    async fn approved_member_probe_uses_a_positional_presence_scalar() {
        let mysql = wegent_backend_test_support::KindQueryCapture::default();

        let is_member = is_approved_member(&mysql, 42, 7).await.unwrap();

        assert!(!is_member);
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].args, 2);
        assert_eq!(queries[0].first_integer, Some(42));
        assert!(queries[0].sql.starts_with("SELECT 1 FROM resource_members"));
    }

    #[test]
    fn approved_member_probe_accepts_a_present_row() {
        assert!(approved_member_row_exists(Some(1)));
        assert!(!approved_member_row_exists(None));
    }

    #[tokio::test]
    async fn write_admission_requires_a_current_approved_row() {
        for approved in [false, true] {
            let mysql = MysqlRows::start_results(move |_| {
                let columns = vec![("1", Value::I64(1))];
                let rows = if approved {
                    vec![columns.clone()]
                } else {
                    Vec::new()
                };
                (columns, rows)
            })
            .await;
            let allowed = is_approved_member_on(&mut &mysql.mysql, 42, 7, true)
                .await
                .unwrap();
            assert_eq!(allowed, approved);
            assert!(mysql.queries()[0].ends_with("LIMIT 1 FOR SHARE"));
        }
    }
}
