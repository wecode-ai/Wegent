// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared database doubles, query capture and isolation helpers for Backend tests.
mod database_name;
pub mod mysql_pool_server;
mod mysql_read_stubs;

pub mod mysql_rows;
pub mod redis_lease;
mod redis_stubs;

pub use database_name::unique_database_name;

pub const LOOP_ITEMS_NULLABLE_SQL: &str = include_str!("../fixtures/loop_items_nullable.sql");
pub const TASKS_DDL: &str = include_str!("../fixtures/tasks.sql");

use brz_mysql::{
    FromMysqlRow, Mysql, MysqlArgs, MysqlExecution, MysqlResult, MysqlRouteKey, MysqlRouting,
    MysqlService, MysqlTransactionService,
};

/// One captured statement: the SQL, its parameter count, and the first
/// parameter's integer value, so tests can assert integer-vs-string binding.
#[derive(Clone, Debug)]
pub struct Query {
    pub sql: String,
    pub args: usize,
    pub first_integer: Option<i64>,
}

/// Capture queries that carry no routing key (plain shared-table reads like
/// the `kinds` lookup). Records the SQL, parameter count, and the first
/// parameter's route value so tests can assert integer-vs-string binding.
#[derive(Clone, Default)]
pub struct KindQueryCapture {
    queries: std::sync::Arc<std::sync::Mutex<Vec<Query>>>,
    writes: std::sync::Arc<std::sync::Mutex<Vec<Query>>>,
    /// Whether `execute` records the write instead of rejecting it.
    allow_writes: bool,
    fail_reads: bool,
}

impl KindQueryCapture {
    /// Capture `execute` writes instead of rejecting them. The default capture
    /// still panics on an unexpected write so a read-only test cannot silently
    /// accept one.
    pub fn writing() -> Self {
        Self {
            allow_writes: true,
            ..Self::default()
        }
    }

    pub fn failing_reads() -> Self {
        Self {
            fail_reads: true,
            ..Self::default()
        }
    }

    pub fn queries(&self) -> Vec<Query> {
        self.queries.lock().unwrap().clone()
    }

    /// The captured `execute` writes, in call order.
    pub fn writes(&self) -> Vec<Query> {
        self.writes.lock().unwrap().clone()
    }

    fn capture(&self, sql: &str, args: impl MysqlArgs) -> Query {
        Query {
            sql: normalize_sql(sql),
            args: args.len(),
            first_integer: args
                .first_route_value()
                .and_then(|value| value.as_i64().ok()),
        }
    }
}

/// Collapse SQL whitespace so captured statements compare independent of the
/// exact rendering line breaks.
fn normalize_sql(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Mysql for KindQueryCapture {
    type Transaction = MysqlTransactionService;

    fn with_route<R: MysqlRouting + 'static>(&self, _: R) -> MysqlService {
        panic!("plain queries must reuse the configured service")
    }

    fn route<K: MysqlRouteKey>(&self, _key: K) -> Self {
        // Routed statements are captured exactly like plain ones; the physical
        // table name is already rendered into the statement under test.
        self.clone()
    }

    async fn fetch_optional<S, A, T>(&self, sql: S, args: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.queries
            .lock()
            .unwrap()
            .push(self.capture(sql.as_ref(), args));
        if self.fail_reads {
            return Err(brz_mysql::MysqlError::InvalidQuery {
                reason: "test reader unavailable".to_string(),
            });
        }
        Ok(None)
    }

    async fn fetch_all<S, A, T>(&self, sql: S, args: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.queries
            .lock()
            .unwrap()
            .push(self.capture(sql.as_ref(), args));
        Ok(Vec::new())
    }

    async fn execute<S, A>(&self, sql: S, args: A) -> MysqlResult<MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
    {
        if !self.allow_writes {
            panic!("unexpected write");
        }
        self.writes
            .lock()
            .unwrap()
            .push(self.capture(sql.as_ref(), args));
        Ok(MysqlExecution {
            rows_affected: 0,
            last_insert_id: 0,
        })
    }

    async fn fetch_one<S, A, T>(&self, _: S, _: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        panic!("unexpected fetch_one")
    }

    fn fetch<'a, S, A, T>(
        &'a self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a
    where
        S: AsRef<str> + Send + 'a,
        A: MysqlArgs + Send + 'a,
        T: FromMysqlRow + Send + 'a,
    {
        futures_util::stream::once(async { panic!("unexpected streaming query") })
    }

    async fn with_transaction<T, F>(&self, _: F) -> MysqlResult<T>
    where
        T: Send,
        F: for<'a> AsyncFnOnce(&'a mut Self::Transaction) -> MysqlResult<T> + Send,
    {
        panic!("unexpected transaction")
    }
}

/// Exercise the HTTP byte serializer before comparing JSON values.
pub fn serialized(value: impl serde::Serialize) -> serde_json::Result<serde_json::Value> {
    serde_json::from_slice(&serde_json::to_vec(&value)?)
}

pub fn assert_fixture(name: &str, actual: impl serde::Serialize) {
    compare_fixture(name, actual, read_fixture(name));
}

fn read_fixture<T: serde::de::DeserializeOwned>(name: &str) -> T {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/typed_responses")
        .join(format!("{name}.json"));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

/// Each case starts from a fresh baseline. Replace whole fields, including
/// explicit nulls, so missing keys still fail the full response comparison.
pub fn assert_fixture_variants(name: &str, actual: impl serde::Serialize) {
    use serde_json::{Map, Value};

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Variants {
        baseline: Value,
        cases: Vec<Map<String, Value>>,
    }

    let Variants { baseline, cases } = read_fixture(name);
    let mut expected = Vec::with_capacity(cases.len());
    for changes in cases {
        let mut row = baseline.clone();
        for (path, value) in changes {
            let (parent, field) = path.rsplit_once('/').expect("expected a field path");
            row.pointer_mut(parent)
                .and_then(Value::as_object_mut)
                .unwrap_or_else(|| panic!("invalid fixture path: {name} {path}"))
                .insert(field.to_owned(), value);
        }
        expected.push(row);
    }
    compare_fixture(name, actual, Value::Array(expected));
}

fn compare_fixture(name: &str, actual: impl serde::Serialize, expected: serde_json::Value) {
    let actual = serialized(actual).expect("response serializes");
    if let (Some(actual), Some(expected)) = (actual.as_array(), expected.as_array()) {
        assert_eq!(
            actual.len(),
            expected.len(),
            "JSON contract length changed: {name}"
        );
        for (index, (actual, expected)) in actual.iter().zip(expected).enumerate() {
            assert_eq!(actual, expected, "JSON contract changed: {name}[{index}]");
        }
        return;
    }
    // Whole-object equality distinguishes absent keys from explicit null.
    assert_eq!(actual, expected, "JSON contract changed: {name}");
}

pub mod object_store;
pub const PROJECT_CHAT_MESSAGES_DDL: &str = "CREATE TABLE project_chat_messages(id BIGINT AUTO_INCREMENT PRIMARY KEY,message_id VARCHAR(64) NOT NULL UNIQUE,client_message_id VARCHAR(64) NOT NULL DEFAULT '',project_id VARCHAR(64) NOT NULL DEFAULT '',task_id VARCHAR(64) NOT NULL DEFAULT '',sender_type VARCHAR(32) NOT NULL DEFAULT 'agent',sender_id VARCHAR(64) NOT NULL DEFAULT '',sender_name VARCHAR(255) NOT NULL DEFAULT '',message_type VARCHAR(32) NOT NULL DEFAULT 'run',content TEXT NOT NULL,metadata JSON NOT NULL,trigger_message_id VARCHAR(64) NOT NULL DEFAULT '',reply_to_message_id VARCHAR(64) NOT NULL DEFAULT '',thread_root_message_id VARCHAR(64) NOT NULL DEFAULT '',agent_id VARCHAR(64) NOT NULL DEFAULT '',runtime_device_id VARCHAR(64) NOT NULL DEFAULT '',runtime_task_id VARCHAR(64) NOT NULL DEFAULT '',runtime_activity_key VARCHAR(64) NULL UNIQUE,deleted_at DATETIME(6) NOT NULL DEFAULT '1970-01-01 00:00:00',status VARCHAR(32) NOT NULL,created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB";
