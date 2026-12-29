// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use brz_mysql::MysqlService;

pub(super) async fn connect(address: &str) -> (MysqlService, MysqlService, String) {
    static NEXT_DATABASE: AtomicUsize = AtomicUsize::new(0);
    let url = |database: &str| format!("mysql://root@{address}/{database}?ssl-mode=disabled");
    let admin = MysqlService::connect(&url("mysql")).await.unwrap();
    let name = format!(
        "connector_refresh_{}_{}_{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        NEXT_DATABASE.fetch_add(1, Ordering::Relaxed),
    );
    admin
        .execute(format!("CREATE DATABASE {name}"), ())
        .await
        .unwrap();
    let mysql = MysqlService::connect(&url(&name)).await.unwrap();
    mysql
        .execute(
            "CREATE TABLE kinds (
                id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                user_id BIGINT NOT NULL,
                kind VARCHAR(64) NOT NULL,
                name VARCHAR(128) NOT NULL,
                namespace VARCHAR(64) NOT NULL,
                json JSON NOT NULL,
                is_active TINYINT NOT NULL DEFAULT 1,
                created_at DATETIME NOT NULL,
                updated_at DATETIME NOT NULL,
                KEY idx_kinds_name_kind_ns_active (name, kind, namespace, is_active)
            )",
            (),
        )
        .await
        .unwrap();
    (admin, mysql, name)
}

pub(super) async fn disconnect(admin: MysqlService, mysql: MysqlService, name: &str) {
    mysql.close().await;
    admin
        .execute(format!("DROP DATABASE {name}"), ())
        .await
        .unwrap();
    admin.close().await;
}
