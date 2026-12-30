//! Real transactions and presence checks for automatic registration retention.
use super::*;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::time::{SystemTime, UNIX_EPOCH};

async fn verify(mysql: &MysqlService, redis: &RedisService, user: i64) {
    mysql
        .execute("CREATE TABLE users(id BIGINT PRIMARY KEY)", ())
        .await
        .unwrap();
    mysql
        .execute("INSERT INTO users VALUES (?)", (user,))
        .await
        .unwrap();
    mysql.execute("CREATE TABLE kinds(id BIGINT PRIMARY KEY,user_id BIGINT,kind TEXT,name TEXT,namespace TEXT,json JSON,is_active BOOL,created_at DATETIME,updated_at DATETIME)",()).await.unwrap();
    mysql.execute("CREATE TABLE subtasks(id BIGINT PRIMARY KEY,user_id BIGINT,executor_name TEXT,status TEXT)",()).await.unwrap();
    mysql.execute("CREATE TABLE loop_item_executions(id BIGINT PRIMARY KEY,executor_owner_user_id BIGINT,runtime_device_id TEXT,runtime_instance_id TEXT,status TEXT,lease_expires_at DATETIME)",()).await.unwrap();
    let now = Utc::now();
    for id in 1..=9_i64 {
        let name = format!("retention-{user}-{id}");
        let status = match id {
            3 => json!({"lastSeenAt": now.to_rfc3339()}),
            4 => json!({}),
            _ => json!({"lastSeenAt": (now-TimeDelta::days(8)).to_rfc3339()}),
        };
        let document = json!({"spec":{"deviceType":if id == 9 {"cloud"} else {"app"},"runtimeInstanceId":"fixture","cloudConfig":{"sandboxId":"managed-fixture"}},"status":status});
        mysql
            .execute(
                "INSERT INTO kinds VALUES (?,?,'Device',?,'default',?,true,NOW(),NOW())",
                (id, user, name, Json(document)),
            )
            .await
            .unwrap();
    }
    let online = online_key(user, "app-record-2");
    let malformed = online_key(user, "app-record-7");
    let legacy = online_key(user, &format!("retention-{user}-8"));
    redis
        .set(&online, "{\"socket_id\":\"fixture\"}")
        .await
        .unwrap();
    redis.set(&malformed, "not-json").await.unwrap();
    redis
        .set(
            &legacy,
            "{\"socket_id\":\"fixture\",\"runtime_instance_id\":\"fixture\"}",
        )
        .await
        .unwrap();
    mysql
        .execute(
            "INSERT INTO subtasks VALUES (1,?,'device-app-record-5','RUNNING')",
            (user,),
        )
        .await
        .unwrap();
    mysql
        .execute(
            "INSERT INTO loop_item_executions VALUES (1,?,'app-record-6','fixture','queued',NULL)",
            (user,),
        )
        .await
        .unwrap();
    let tables = vec!["subtasks".to_owned()];
    for id in 1..=9_i64 {
        let removed = mysql
            .with_transaction(async |tx| prune_record(tx, redis, user, id, &tables, now).await)
            .await
            .unwrap();
        assert_eq!(
            removed,
            id == 1,
            "Only the expired idle registration may be removed: {id}"
        );
    }
    let active: Vec<(i64,)> = mysql
        .fetch_all("SELECT id FROM kinds WHERE is_active=true ORDER BY id", ())
        .await
        .unwrap();
    assert_eq!(active, (2..=9).map(|id| (id,)).collect::<Vec<_>>());
    let unknown: (Json<Value>,) = mysql
        .fetch_one("SELECT json FROM kinds WHERE id=4", ())
        .await
        .unwrap();
    assert!(
        unknown.0.0["status"]["offlineSince"]
            .as_str()
            .and_then(crate::device_presence::parse_observed_time)
            .is_some(),
        "Unknown presence must start a retention clock: {}",
        unknown.0.0
    );
    // Rechecking an unknown registration starts its retention clock, never deletes it immediately.
    assert!(
        !mysql
            .with_transaction(async |tx| prune_record(tx, redis, user, 4, &tables, now).await)
            .await
            .unwrap()
    );
    for key in [&online, &malformed, &legacy] {
        redis.del(key).await.unwrap();
    }
    assert!(
        mysql
            .fetch_optional::<_, _, (i64,)>("SELECT id FROM subtasks WHERE id=1", ())
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        mysql
            .fetch_optional::<_, _, (i64,)>("SELECT id FROM loop_item_executions WHERE id=1", ())
            .await
            .unwrap()
            .is_some()
    );
}

async fn verify_lease_expiry_rules(mysql: &MysqlService, redis: &RedisService, user: i64) {
    mysql
        .execute("CREATE TABLE users(id BIGINT PRIMARY KEY)", ())
        .await
        .unwrap();
    mysql
        .execute("INSERT INTO users VALUES (?)", (user,))
        .await
        .unwrap();
    mysql.execute("CREATE TABLE kinds(id BIGINT PRIMARY KEY,user_id BIGINT,kind TEXT,name TEXT,namespace TEXT,json JSON,is_active BOOL,created_at DATETIME,updated_at DATETIME)",()).await.unwrap();
    mysql.execute("CREATE TABLE subtasks(id BIGINT PRIMARY KEY,user_id BIGINT,executor_name TEXT,status TEXT)",()).await.unwrap();
    mysql.execute("CREATE TABLE loop_item_executions(id BIGINT PRIMARY KEY,executor_owner_user_id BIGINT,runtime_device_id TEXT,runtime_instance_id TEXT,status TEXT,lease_expires_at DATETIME)",()).await.unwrap();

    let now = Utc::now();
    let now_naive = now.naive_utc();
    let expired = now_naive - TimeDelta::hours(1);
    let live = now_naive + TimeDelta::hours(1);
    let tables = vec!["subtasks".to_owned()];

    let insert_device = async |id: i64| {
        let name = format!("lease-device-{user}-{id}");
        let document = json!({
            "spec": {"deviceType": "app", "runtimeInstanceId": format!("runtime-{id}")},
            "status": {"lastSeenAt": (now - TimeDelta::days(8)).to_rfc3339()},
        });
        mysql
            .execute(
                "INSERT INTO kinds VALUES (?,?,'Device',?,'default',?,true,NOW(),NOW())",
                (id, user, name, Json(document)),
            )
            .await
            .unwrap();
    };

    let mut exec_id = 1_i64;
    // Capacity statuses: live leases block deletion; expired leases do not.
    for (idx, status) in ["claimed", "running", "cancel_requested"]
        .into_iter()
        .enumerate()
    {
        let device_id = idx as i64 + 1;
        insert_device(device_id).await;
        let route = format!("app-record-{device_id}");
        let instance = format!("runtime-{device_id}");
        let expired_id = exec_id;
        exec_id += 1;
        let live_id = exec_id;
        exec_id += 1;
        mysql
            .execute(
                "INSERT INTO loop_item_executions VALUES (?,?,?,?,?,?)",
                (
                    expired_id,
                    user,
                    route.as_str(),
                    instance.as_str(),
                    status,
                    expired,
                ),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "INSERT INTO loop_item_executions VALUES (?,?,?,?,?,?)",
                (
                    live_id,
                    user,
                    route.as_str(),
                    instance.as_str(),
                    status,
                    live,
                ),
            )
            .await
            .unwrap();

        let blocked = mysql
            .with_transaction(async |tx| {
                delete_record_in(
                    tx,
                    redis,
                    user,
                    device_id,
                    Removal::OfflineOnly,
                    &tables,
                    now_naive,
                )
                .await
            })
            .await
            .unwrap();
        assert_eq!(
            blocked,
            RecordDeletion::Conflict,
            "live {status} lease must block"
        );

        mysql
            .execute(
                "UPDATE loop_item_executions SET status='completed' WHERE id=?",
                (live_id,),
            )
            .await
            .unwrap();

        let deleted = mysql
            .with_transaction(async |tx| {
                delete_record_in(
                    tx,
                    redis,
                    user,
                    device_id,
                    Removal::OfflineOnly,
                    &tables,
                    now_naive,
                )
                .await
            })
            .await
            .unwrap();
        assert_eq!(
            deleted,
            RecordDeletion::Deleted,
            "expired {status} lease must not block"
        );

        let preserved: (String,) = mysql
            .fetch_one(
                "SELECT status FROM loop_item_executions WHERE id=?",
                (expired_id,),
            )
            .await
            .unwrap();
        assert_eq!(preserved.0, status);
    }

    // Unset lease timestamps (NULL and epoch sentinels) must still block deletion.
    for (idx, lease_sql) in ["NULL", "'1970-01-01 00:00:00'", "'1970-01-01 00:00:01'"]
        .into_iter()
        .enumerate()
    {
        let device_id = idx as i64 + 10;
        insert_device(device_id).await;
        let route = format!("app-record-{device_id}");
        let instance = format!("runtime-{device_id}");
        let row_id = exec_id;
        exec_id += 1;
        mysql
            .execute(
                format!(
                    "INSERT INTO loop_item_executions VALUES (?,?,?,?, 'running', {lease_sql})"
                ),
                (row_id, user, route.as_str(), instance.as_str()),
            )
            .await
            .unwrap();

        let blocked = mysql
            .with_transaction(async |tx| {
                delete_record_in(
                    tx,
                    redis,
                    user,
                    device_id,
                    Removal::OfflineOnly,
                    &tables,
                    now_naive,
                )
                .await
            })
            .await
            .unwrap();
        assert_eq!(
            blocked,
            RecordDeletion::Conflict,
            "unset lease ({lease_sql}) must still block"
        );
    }

    // Non-capacity active statuses block deletion regardless of lease_expires_at.
    for (idx, status) in ["waiting_runtime", "pending_approval", "queued"]
        .into_iter()
        .enumerate()
    {
        let device_id = idx as i64 + 20;
        insert_device(device_id).await;
        let route = format!("app-record-{device_id}");
        let instance = format!("runtime-{device_id}");
        let row_id = exec_id;
        exec_id += 1;
        mysql
            .execute(
                "INSERT INTO loop_item_executions VALUES (?,?,?,?,?,?)",
                (
                    row_id,
                    user,
                    route.as_str(),
                    instance.as_str(),
                    status,
                    expired,
                ),
            )
            .await
            .unwrap();

        let blocked = mysql
            .with_transaction(async |tx| {
                delete_record_in(
                    tx,
                    redis,
                    user,
                    device_id,
                    Removal::OfflineOnly,
                    &tables,
                    now_naive,
                )
                .await
            })
            .await
            .unwrap();
        assert_eq!(
            blocked,
            RecordDeletion::Conflict,
            "non-capacity active {status} must still block"
        );
    }

    // Automatic retention also ignores expired capacity leases.
    let retention_device = 30_i64;
    insert_device(retention_device).await;
    mysql
        .execute(
            "INSERT INTO loop_item_executions VALUES (?,?,?,?,?,?)",
            (
                exec_id,
                user,
                format!("app-record-{retention_device}"),
                format!("runtime-{retention_device}"),
                "running",
                expired,
            ),
        )
        .await
        .unwrap();
    let pruned = mysql
        .with_transaction(async |tx| {
            prune_record(tx, redis, user, retention_device, &tables, now).await
        })
        .await
        .unwrap();
    assert!(pruned, "expired running lease must not block retention");

    // Legacy device record with empty runtimeInstanceId uses the no-instance query branch.
    let legacy_device = 31_i64;
    let legacy_doc = json!({
        "spec": {"deviceType": "app", "runtimeInstanceId": ""},
        "status": {"lastSeenAt": (now - TimeDelta::days(8)).to_rfc3339()},
    });
    mysql
        .execute(
            "INSERT INTO kinds VALUES (?,?,'Device',?,'default',?,true,NOW(),NOW())",
            (
                legacy_device,
                user,
                format!("lease-device-{user}-{legacy_device}"),
                Json(legacy_doc),
            ),
        )
        .await
        .unwrap();
    mysql
        .execute(
            "INSERT INTO loop_item_executions VALUES (?,?,?,?,?,?)",
            (
                exec_id + 1,
                user,
                format!("app-record-{legacy_device}"),
                "any-instance",
                "running",
                expired,
            ),
        )
        .await
        .unwrap();
    let legacy_deleted = mysql
        .with_transaction(async |tx| {
            delete_record_in(
                tx,
                redis,
                user,
                legacy_device,
                Removal::OfflineOnly,
                &tables,
                now_naive,
            )
            .await
        })
        .await
        .unwrap();
    assert_eq!(
        legacy_deleted,
        RecordDeletion::Deleted,
        "expired lease must not block legacy device without runtimeInstanceId"
    );
}

async fn with_disposable_db<F, Fut>(prefix: &str, test: F)
where
    F: FnOnce(MysqlService, RedisService, i64) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send,
{
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    let redis_address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback() && redis_address.ip().is_loopback());
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let user = (nonce % 1_000_000_000) as i64 + 1_000_000_000;
    let database = format!("{prefix}_{nonce}");
    let url = |name| format!("mysql://root@{address}/{name}?ssl-mode=disabled");
    let admin = MysqlService::connect(&url("mysql")).await.unwrap();
    admin
        .execute(format!("CREATE DATABASE {database}"), ())
        .await
        .unwrap();
    let mysql = MysqlService::connect(&url(&database)).await.unwrap();
    let redis = RedisService::single(redis_address.to_string())
        .await
        .unwrap();
    let test_mysql = mysql.clone();
    let result = tokio::spawn(async move { test(test_mysql, redis, user).await }).await;
    mysql.close().await;
    admin
        .execute(format!("DROP DATABASE {database}"), ())
        .await
        .unwrap();
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL and Redis; invoked by Backend Rust CI"]
async fn retention_preserves_online_busy_unknown_and_recent_registrations() {
    with_disposable_db("retention", |mysql, redis, user| async move {
        verify(&mysql, &redis, user).await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL and Redis; invoked by Backend Rust CI"]
async fn offline_deletion_and_retention_ignore_only_expired_execution_leases() {
    with_disposable_db("device_leases", |mysql, redis, user| async move {
        verify_lease_expiry_rules(&mysql, &redis, user).await;
    })
    .await;
}
