// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_mysql::{MysqlArgs, MysqlExecution, MysqlResult};

#[derive(Default)]
struct RecordingTransaction {
    statements: Vec<String>,
}

fn collapse(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl MysqlTransaction for RecordingTransaction {
    async fn execute<S, A>(&mut self, sql: S, arguments: A) -> MysqlResult<MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
    {
        assert_eq!(
            sql.as_ref().matches('?').count(),
            arguments.len(),
            "SQL bind count"
        );
        self.statements.push(collapse(sql.as_ref()));
        Ok(MysqlExecution {
            rows_affected: 0,
            last_insert_id: 0,
        })
    }

    async fn fetch_optional<S, A, T>(&mut self, sql: S, _: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.statements.push(collapse(sql.as_ref()));
        Ok(None)
    }

    async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        panic!("unexpected fetch_one")
    }

    async fn fetch_all<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        Ok(Vec::new())
    }

    fn fetch<'transaction, S, A, T>(
        &'transaction mut self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'transaction
    where
        S: AsRef<str> + Send + 'transaction,
        A: MysqlArgs + Send + 'transaction,
        T: FromMysqlRow + Send + 'transaction,
    {
        futures_util::stream::once(async { panic!("unexpected streaming query") })
    }
}

#[tokio::test]
async fn item_update_writes_metadata_and_version() {
    let item = TaskNodeRow {
        id: "WEWORK116DFF-88".to_string(),
        cloud_project_id: "5049883596412196850".to_string(),
        assignee_user_id: Some(86),
        status: Some("inbox".to_string()),
        version: 1,
        metadata: None,
    };
    let mut metadata = Map::new();
    metadata.insert("content_revision".into(), json!(2));
    let mut transaction = RecordingTransaction::default();
    update_item(
        &mut transaction,
        &item,
        "WEWORK116DFF-88",
        &metadata,
        false,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        transaction.statements,
        vec![collapse(
            r#"UPDATE loop_items SET metadata='{\"content_revision\": 2}', version=2, updated_at=now() WHERE loop_items.id = 'WEWORK116DFF-88'"#
        ),]
    );
}

/// The collaborator and member reads return different one-column aliases
/// (`loop_items_user_id`, `resource_members_user_id`); each row struct must
/// decode its own alias rather than a shared `id` column.
#[tokio::test]
async fn change_recipients_decodes_each_user_id_alias() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};

    fn change_schema() -> Row {
        vec![
            ("loop_items_cloud_project_id", SqlValue::Text(String::new())),
            ("loop_items_version", SqlValue::I64(0)),
            ("loop_items_created_by_user_id", SqlValue::I32(0)),
        ]
    }
    fn change_row() -> Row {
        vec![
            (
                "loop_items_cloud_project_id",
                SqlValue::Text("5049883596412196850".to_string()),
            ),
            ("loop_items_version", SqlValue::I64(2)),
            ("loop_items_created_by_user_id", SqlValue::I64(159)),
        ]
    }
    fn collaborator_schema() -> Row {
        vec![("loop_items_user_id", SqlValue::I64(0))]
    }
    fn collaborator_row() -> Row {
        vec![("loop_items_user_id", SqlValue::I64(86))]
    }
    fn member_schema() -> Row {
        vec![("resource_members_user_id", SqlValue::I64(0))]
    }
    fn member_row(user_id: i64) -> Row {
        vec![("resource_members_user_id", SqlValue::I64(user_id))]
    }

    let fixture = MysqlRows::start_results(|sql| {
        if sql.contains("FROM resource_members") {
            (member_schema(), vec![member_row(6177), member_row(8)])
        } else if sql.contains("resource_type IN ('collaborator')") {
            (collaborator_schema(), vec![collaborator_row()])
        } else {
            (change_schema(), vec![change_row()])
        }
    })
    .await;

    let recipients = change_recipients_on(&mut &fixture.mysql, "WEWORK116DFF-88", 0)
        .await
        .unwrap()
        .expect("the Issue row exists");
    assert_eq!(recipients.project_id, "5049883596412196850");
    assert_eq!(recipients.version, 2);
    assert_eq!(recipients.users, vec![6177, 8, 86, 159]);
}

/// The Source iterates the recipient set before discarding the actor 0:
/// insertions 0, 159, 86, 6177, 8 iterate as 0, 6177, 8, 86, 159, so the
/// recorded publish order after `.discard(0)` is 6177, 8, 86, 159.
#[test]
fn publication_recipient_order_matches_the_recorded_python_set() {
    // A collision after resize uses CPython's linear probe before perturbation.
    assert_eq!(
        python_set_iteration(&[2230, 2230, 52, 151, 2230, 225, 2300, 52, 6177, 64, 8, 86]),
        vec![64, 225, 6177, 8, 52, 2230, 151, 86, 2300]
    );
    assert_eq!(
        python_set_iteration(&[0, 159, 86, 6177, 8]),
        vec![0, 6177, 8, 86, 159]
    );
}
