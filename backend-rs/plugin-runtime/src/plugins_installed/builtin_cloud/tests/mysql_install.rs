// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) async fn ensure_installed_contract(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
    name: &str,
) {
    use crate::plugins_installed::{
        marketplace_install::builtin::ensure_builtin_plugin_installed,
        test_support::authenticated_user,
    };
    let state = fixture_plugin_state(mysql, redis);
    mysql
        .execute(
            "INSERT INTO users (id,user_name,is_active,role) VALUES \
             (16601,'install-16601',true,'user'), (16602,'install-16602',true,'user')",
            (),
        )
        .await
        .unwrap();
    let ensure = async |user: i64, key: &str| {
        let account = authenticated_user(mysql, &format!("install-{user}")).await;
        assert_eq!(account.id, user);
        let _response = ensure_builtin_plugin_installed(
            &state,
            account,
            key.into(),
            None,
            None,
            None,
            None,
            None,
            b"{}",
        )
        .await
        .unwrap();
        let rows:Vec<InstalledKindRow>=mysql.fetch_all(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE user_id=? AND namespace='default' AND kind='InstalledPlugin' AND is_active=TRUE"),(user,)).await.unwrap();
        assert_eq!(rows.len(), 1);
        let row = rows.into_iter().next().unwrap();
        assert!(row.is_active);
        (row.id, row.json.0.to_value())
    };
    let (id, first) = ensure(16601, name).await;
    assert_eq!(first["spec"]["pluginId"], 9001);
    assert_eq!(first["spec"]["releaseId"], 9001);
    assert_eq!(first["spec"]["source"]["providerKey"], "wegent-market");
    // Newer aliases with a missing release must lose to the valid installation.
    let mut stale = first.clone();
    stale["spec"]["releaseId"] = json!(88888);
    let alias = stale.to_string();
    stale["spec"]["pluginId"] = json!(99999);
    let orphan = stale.to_string();
    mysql
        .execute(
            "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active) VALUES \
        (16601,'InstalledPlugin','alias-a','default',?,TRUE), \
        (16601,'InstalledPlugin','alias-b','default',?,TRUE)",
            (alias.as_str(), orphan.as_str()),
        )
        .await
        .unwrap();
    let (repeat, second) = ensure(16601, name).await;
    assert_eq!(id, repeat);
    assert_eq!(second["spec"]["revision"], 2);

    let inactive:Vec<brz_mysql::MysqlRow>=mysql.fetch_all(
        "SELECT id FROM kinds WHERE user_id=16601 AND namespace='default' AND kind='InstalledPlugin' \
        AND is_active=FALSE AND JSON_EXTRACT(json,'$.spec.installState')='uninstalled' \
        AND JSON_EXTRACT(json,'$.spec.revision')=2",()).await.unwrap();
    assert_eq!(inactive.len(), 2);

    // Exercise the binary copy and public-to-workspace conversion on a
    // previously published Kind without loading an external archive.
    mysql.execute("CREATE TABLE skill_binaries (kind_id BIGINT PRIMARY KEY,binary_data MEDIUMBLOB NOT NULL,file_size INT,file_hash VARCHAR(64),type VARCHAR(32),file_name VARCHAR(255),created_at DATETIME)",()).await.unwrap();
    let key = "legacy-copy";
    let payload = json!({"spec":{"name":key,"visibility":"public","displayName":"Legacy","components":{},"manifest":{"name":key},"packageRef":{"checksum":format!("sha256:{:x}",Sha256::digest(b"fixture"))}}});
    let catalog=mysql.execute("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active) VALUES (0,'PluginMarketplaceItem',?,'default',?,true)",(legacy::kind_name(key),payload.to_string())).await.unwrap().last_insert_id as i64;
    mysql.execute("INSERT INTO skill_binaries (kind_id,binary_data,file_name) VALUES (?,'fixture','legacy.zip')",(catalog,)).await.unwrap();
    let (id, installed) = ensure(16602, key).await;
    assert_eq!(
        installed["spec"]["source"]["providerKey"],
        "wegent-marketplace"
    );
    assert_eq!(
        installed["spec"]["packageRef"]["storageKey"],
        format!("skill-binaries/{id}")
    );
    assert_eq!(ensure(16602, key).await.0, id);
    let copied:Option<brz_mysql::MysqlRow>=mysql.fetch_optional("SELECT 1 FROM skill_binaries JOIN kinds ON kinds.id=? WHERE skill_binaries.kind_id=? AND binary_data='fixture' AND JSON_EXTRACT(kinds.json,'$.spec.visibility')='workspace'",(catalog,id)).await.unwrap();
    assert!(copied.is_some());
}
