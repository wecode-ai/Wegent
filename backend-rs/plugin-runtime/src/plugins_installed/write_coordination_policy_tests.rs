// SPDX-License-Identifier: Apache-2.0
//! A stalled policy transaction must preserve the bootstrap fence.
use super::*;
use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value};
use brz_mysql::{MysqlRouteKey, MysqlRouting, MysqlService};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

struct PolicyMysql {
    calls: AtomicUsize,
    stall_at: usize,
}

fn active_policy_row(revision: usize) -> Row {
    vec![
        ("id", Value::I64(42)),
        (
            "json",
            Value::Text(serde_json::json!({"spec":{"revision":revision}}).to_string()),
        ),
        ("is_active", Value::I8(1)),
    ]
}

#[tokio::test]
async fn policy_bootstrap_retains_the_original_installation_scope() {
    let redis = LeaseRedis::default();
    let mut lease = PluginWriteLease::acquire_names(Some(&redis), 23, vec!["example".into()])
        .await
        .unwrap()
        .for_installations(vec![41]);
    let inserted = AtomicBool::new(false);
    let fixture = MysqlRows::start_results(move |sql| {
        if sql.starts_with("INSERT ") {
            inserted.store(true, Ordering::Relaxed);
            return (vec![], vec![]);
        }
        let row = active_policy_row(0);
        let rows = inserted
            .load(Ordering::Relaxed)
            .then(|| row.clone())
            .into_iter()
            .collect();
        (row, rows)
    })
    .await;
    let policy = fixture
        .mysql
        .with_transaction(async |tx| lease.ensure_policy_on(tx).await)
        .await
        .unwrap();
    assert_eq!(
        policy,
        PluginWriteRevision {
            id: 42,
            revision: 0
        }
    );
    let insert = fixture
        .requests()
        .into_iter()
        .find(|query| query.sql.starts_with("INSERT "))
        .unwrap();
    assert_eq!(insert.args, 1);
    assert_eq!(insert.first_integer, Some(23));
    assert_eq!(lease.installation_ids(), Some([41].as_slice()));
    assert!(lease.owns_installation(41));
    assert!(!lease.owns_installation(42));
    let keys = redis
        .owners
        .lock()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(keys.len(), 2);
    assert!(keys.contains(&"wegent:plugin-write:23:example".to_owned()));
    assert!(keys.contains(&"wegent:plugin-write:23:@account-policy".to_owned()));
    lease.release().await;
    assert!(redis.owners.lock().unwrap().is_empty());
}

#[tokio::test]
async fn active_policy_uses_one_initial_read_and_detects_a_concurrent_change() {
    let revision = AtomicUsize::new(0);
    let fixture = MysqlRows::start(move |sql| {
        if sql.starts_with("UPDATE ") {
            revision.store(1, Ordering::Relaxed);
            return vec![];
        }
        let revision = revision.load(Ordering::Relaxed);
        active_policy_row(revision)
    })
    .await;
    let redis = LeaseRedis::default();
    let mut lease = PluginWriteLease::acquire(Some(&redis), 23).await.unwrap();
    let error = fixture
        .mysql
        .with_transaction(async |tx| {
            let policy = lease.ensure_policy_on(tx).await?;
            assert_eq!(fixture.queries().len(), 1);
            assert_eq!(
                policy,
                PluginWriteRevision {
                    id: 42,
                    revision: 0
                }
            );
            lease.validate_policy_revision(tx, policy).await
        })
        .await
        .unwrap_err();
    assert_eq!(
        plugin_write_error_code(&error),
        Some("plugin_write_conflict")
    );
    lease.release().await;
}

impl Mysql for PolicyMysql {
    type Transaction = RevisionTransaction;
    fn with_route<R: MysqlRouting + 'static>(&self, _: R) -> MysqlService {
        unreachable!()
    }
    fn route<K: MysqlRouteKey>(&self, _: K) -> Self {
        unreachable!()
    }
    async fn execute<S: AsRef<str> + Send, A: MysqlArgs + Send>(
        &self,
        _: S,
        _: A,
    ) -> MysqlResult<MysqlExecution> {
        unreachable!()
    }
    async fn fetch_optional<S: AsRef<str> + Send, A: MysqlArgs + Send, T: FromMysqlRow + Send>(
        &self,
        _: S,
        _: A,
    ) -> MysqlResult<Option<T>> {
        unreachable!()
    }
    async fn fetch_one<S: AsRef<str> + Send, A: MysqlArgs + Send, T: FromMysqlRow + Send>(
        &self,
        _: S,
        _: A,
    ) -> MysqlResult<T> {
        unreachable!()
    }
    async fn fetch_all<S: AsRef<str> + Send, A: MysqlArgs + Send, T: FromMysqlRow + Send>(
        &self,
        _: S,
        _: A,
    ) -> MysqlResult<Vec<T>> {
        unreachable!()
    }
    fn fetch<
        'a,
        S: AsRef<str> + Send + 'a,
        A: MysqlArgs + Send + 'a,
        T: FromMysqlRow + Send + 'a,
    >(
        &'a self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a {
        futures_util::stream::empty()
    }
    async fn with_transaction<T, F>(&self, operation: F) -> MysqlResult<T>
    where
        T: Send,
        F: for<'a> AsyncFnOnce(&'a mut Self::Transaction) -> MysqlResult<T> + Send,
    {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        let result = operation(&mut RevisionTransaction::default()).await;
        if call == self.stall_at {
            std::future::pending::<()>().await;
        }
        result
    }
}

#[tokio::test(start_paused = true)]
async fn policy_readiness_wait_is_inside_the_operation_deadline() {
    let redis = LeaseRedis::default();
    let lease = PluginWriteLease::acquire_names(Some(&redis), 23, vec!["example".into()])
        .await
        .unwrap();
    let mysql = PolicyMysql {
        calls: AtomicUsize::new(0),
        stall_at: 0,
    };
    let start = tokio::time::Instant::now();
    let error = tokio::time::timeout(
        OPERATION_BUDGET + Duration::from_secs(1),
        lease.ensure_policy(&mysql),
    )
    .await
    .expect("policy readiness must honor its own operation deadline")
    .unwrap_err();
    assert_eq!(plugin_write_error_code(&error), Some("plugin_write_busy"));
    assert_eq!(start.elapsed(), OPERATION_BUDGET);
    assert!(
        !redis
            .owners
            .lock()
            .unwrap()
            .contains_key("wegent:plugin-write:23:@account-policy")
    );
}

#[tokio::test(start_paused = true)]
async fn uncertain_policy_commit_retains_the_bootstrap_lease_until_expiry() {
    let redis = LeaseRedis::default();
    let lease = PluginWriteLease::acquire_names(Some(&redis), 23, vec!["example".into()])
        .await
        .unwrap();
    let mysql = PolicyMysql {
        calls: AtomicUsize::new(0),
        stall_at: 1,
    };
    let start = tokio::time::Instant::now();
    let error = lease.ensure_policy(&mysql).await.unwrap_err();
    assert_eq!(plugin_write_error_code(&error), Some("plugin_write_busy"));
    assert_eq!(start.elapsed(), ACQUIRE_WAIT);
    assert!(
        redis
            .owners
            .lock()
            .unwrap()
            .contains_key("wegent:plugin-write:23:@account-policy")
    );
    let error = PluginWriteLease::acquire(Some(&redis), 23)
        .await
        .err()
        .unwrap();
    assert_eq!(plugin_write_error_code(&error), Some("plugin_write_busy"));
}

#[tokio::test(start_paused = true)]
async fn native_cold_policy_verification_stops_at_the_admission_deadline() {
    let redis = LeaseRedis {
        policy_get_delay: Duration::from_secs(2),
        ..LeaseRedis::default()
    };
    let lease = PluginWriteLease::acquire_names(Some(&redis), 23, vec!["example".into()])
        .await
        .unwrap();
    let mysql = PolicyMysql {
        calls: AtomicUsize::new(0),
        stall_at: usize::MAX,
    };
    let start = Instant::now();
    let admission = NativeWriteAdmission {
        deadline: start + Duration::from_millis(200),
        is_cancelled: &|| false,
        guard: None,
    };
    let mut timing = NativeAdmissionTiming::default();
    let result = lease
        .ensure_native_policy(&mysql, admission, &mut timing)
        .await;
    assert!(matches!(result, Err(NativeAdmissionError::Deadline)));
    assert_eq!(start.elapsed(), Duration::from_millis(200));
    assert_eq!(timing.policy_verify_redis_ms, Some(200));
    assert_eq!(
        mysql.calls.load(Ordering::SeqCst),
        1,
        "only the policy lookup ran"
    );
    assert!(
        !redis
            .owners
            .lock()
            .unwrap()
            .contains_key("wegent:plugin-write:23:@account-policy"),
        "an admission timeout must release a confirmed bootstrap lease"
    );
    lease.release().await;
    assert!(redis.owners.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn native_cold_policy_retains_the_bootstrap_fence_if_commit_times_out() {
    let redis = LeaseRedis::default();
    let lease = PluginWriteLease::acquire_names(Some(&redis), 23, vec!["example".into()])
        .await
        .unwrap();
    let mysql = PolicyMysql {
        calls: AtomicUsize::new(0),
        stall_at: 1,
    };
    let start = Instant::now();
    let admission = NativeWriteAdmission {
        deadline: start + Duration::from_millis(200),
        is_cancelled: &|| false,
        guard: None,
    };
    let result = lease
        .ensure_native_policy(&mysql, admission, &mut NativeAdmissionTiming::default())
        .await;
    assert!(matches!(result, Err(NativeAdmissionError::PolicyTimedOut)));
    assert_eq!(start.elapsed(), ACQUIRE_WAIT);
    assert_eq!(mysql.calls.load(Ordering::SeqCst), 2);
    lease.release().await;
    let owners = redis.owners.lock().unwrap();
    assert_eq!(owners.len(), 1);
    assert!(owners.contains_key("wegent:plugin-write:23:@account-policy"));
}

#[tokio::test(start_paused = true)]
async fn merged_leases_check_both_owners_until_the_first_deadline() {
    let redis = LeaseRedis::default();
    let first = PluginWriteLease::acquire_names(Some(&redis), 23, vec!["first".into()])
        .await
        .unwrap();
    let deadline = first.deadline;
    tokio::time::advance(Duration::from_secs(5)).await;
    let mut second = PluginWriteLease::acquire_names(Some(&redis), 23, vec!["second".into()])
        .await
        .unwrap();
    second.include(first);
    assert_eq!(second.deadline, deadline);
    let reads = || redis.commands.lock().unwrap().len();
    let before = reads();
    second
        .within_budget(second.verify_owned())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reads(), before + 2);

    redis
        .owners
        .lock()
        .unwrap()
        .insert("wegent:plugin-write:23:first".into(), "successor".into());
    assert_eq!(
        plugin_write_error_code(&second.verify_owned().await.unwrap_err()),
        Some("plugin_write_lease_lost"),
    );
    assert_eq!(reads(), before + 4);
    second
        .within_budget(std::future::pending::<()>())
        .await
        .unwrap_err();
    assert_eq!(Instant::now(), deadline);
    assert!(second.verify_owned().await.is_err());
    assert_eq!(reads(), before + 4);
    second.release().await;
    assert_eq!(
        redis
            .owners
            .lock()
            .unwrap()
            .get("wegent:plugin-write:23:first")
            .map(String::as_str),
        Some("successor"),
    );
}

#[tokio::test]
async fn installation_reads_stay_batched_and_refresh_revisions_after_policy() {
    for count in [1_i64, 13] {
        let redis = LeaseRedis::default();
        let reads = AtomicUsize::new(0);
        let fixture = MysqlRows::start_results(move |_| {
            let phase = reads.fetch_add(1, Ordering::Relaxed);
            let mut rows: Vec<Row> = (1..=count)
                .map(|id| {
                    let name = Value::Text(format!("plugin-{}", count - id));
                    if phase == 0 {
                        vec![("kinds_id", Value::I64(id)), ("kinds_name", name)]
                    } else {
                        vec![
                            ("id", Value::I64(id)),
                            ("name", name),
                            (
                                "write_revision",
                                Value::Bytes((id + phase as i64).to_string().into_bytes()),
                            ),
                        ]
                    }
                })
                .collect();
            if phase == 1 {
                rows.reverse();
            }
            (rows[0].clone(), rows)
        })
        .await;
        let ids: Vec<_> = (1..=count).collect();
        fixture
            .mysql
            .with_transaction(async |tx| {
                let lease =
                    PluginWriteLease::acquire_installed_on(tx, Some(&redis), 23, &ids).await?;
                let revisions = lease.read_plugin_revisions(tx).await?;
                assert_eq!(revisions.len(), ids.len());
                for row in revisions {
                    assert_eq!(row.name, format!("plugin-{}", count - row.id));
                    assert_eq!(row.revision, row.id + 2);
                }
                lease.release().await;
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(fixture.queries().len(), 3);
        assert!(redis.owners.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn installation_identity_or_revision_conflict_releases_all_keys() {
    for (name, revision) in [("renamed", "0"), ("second", "-1")] {
        let redis = LeaseRedis::default();
        let initial = AtomicBool::new(true);
        let fixture = MysqlRows::start_results(move |_| {
            let rows = if initial.swap(false, Ordering::Relaxed) {
                vec![
                    vec![
                        ("kinds_id", Value::I64(1)),
                        ("kinds_name", Value::Text("first".into())),
                    ],
                    vec![
                        ("kinds_id", Value::I64(2)),
                        ("kinds_name", Value::Text("second".into())),
                    ],
                ]
            } else {
                vec![
                    vec![
                        ("id", Value::I64(1)),
                        ("name", Value::Text("first".into())),
                        ("write_revision", Value::Text("0".into())),
                    ],
                    vec![
                        ("id", Value::I64(2)),
                        ("name", Value::Text(name.into())),
                        ("write_revision", Value::Text(revision.into())),
                    ],
                ]
            };
            (rows[0].clone(), rows)
        })
        .await;
        let error = fixture
            .mysql
            .with_transaction(async |tx| {
                PluginWriteLease::acquire_installed_on(tx, Some(&redis), 23, &[1, 2])
                    .await
                    .map(|_| ())
            })
            .await
            .unwrap_err();
        assert_eq!(
            plugin_write_error_code(&error),
            Some("plugin_write_conflict")
        );
        assert!(redis.owners.lock().unwrap().is_empty());
    }
}
