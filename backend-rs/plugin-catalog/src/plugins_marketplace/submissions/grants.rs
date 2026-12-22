// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError, MysqlTransaction, StatusCode, db_error, invalid};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    entity_type: String,
    entity_id: String,
    #[serde(default)]
    display_name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Access {
    targets: Vec<Target>,
    allow_copy: bool,
}

pub(super) async fn validate<T: MysqlTransaction>(
    tx: &mut T,
    owner: i64,
    raw: &[Target],
    copy: bool,
) -> Result<Access, FastApiError> {
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    for mut t in raw.iter().cloned() {
        if t.entity_id.is_empty() || t.entity_id.chars().count() > 100 {
            return Err(invalid("Invalid plugin share target"));
        }
        match t.entity_type.as_str() {
            "user" | "namespace" => {
                let user = t.entity_type == "user";
                let bad = || {
                    invalid(if user {
                        "Invalid plugin share user"
                    } else {
                        "Invalid plugin share department"
                    })
                };
                let id = t
                    .entity_id
                    .parse::<i64>()
                    .ok()
                    .filter(|i| *i > 0)
                    .ok_or_else(bad)?;
                if user && id == owner {
                    continue;
                }
                t.entity_id = id.to_string();
                if user {
                    let row: Option<(String,)> = tx
                        .fetch_optional(
                            "SELECT user_name FROM users WHERE id=? AND is_active=true",
                            (id,),
                        )
                        .await
                        .map_err(db_error)?;
                    t.display_name = row.ok_or_else(bad)?.0;
                } else {
                    let row: Option<(String, i64)> = tx
                        .fetch_optional(
                            "SELECT COALESCE(NULLIF(display_name,''),name),owner_user_id \
                         FROM namespace WHERE id=? AND is_active=true",
                            (id,),
                        )
                        .await
                        .map_err(db_error)?;
                    let (name, creator) = row.ok_or_else(bad)?;
                    if creator != owner {
                        let member: Option<(i64,)> = tx.fetch_optional(
                            "SELECT id FROM resource_members WHERE resource_type IN ('Namespace','NAMESPACE') \
                             AND resource_id=? AND entity_type='user' AND entity_id=? \
                             AND status IN ('approved','APPROVED') LIMIT 1",
                            (id,owner.to_string()),
                        ).await.map_err(db_error)?;
                        if member.is_none() {
                            return Err(FastApiError::detail(
                                StatusCode::FORBIDDEN,
                                "Department is not accessible",
                            ));
                        }
                    }
                    t.display_name = name;
                }
            }
            _ => return Err(invalid("Invalid plugin share target")),
        }
        if seen.insert((t.entity_type.clone(), t.entity_id.clone())) {
            targets.push(t);
        }
    }
    Ok(Access {
        allow_copy: copy && !targets.is_empty(),
        targets,
    })
}

// Revalidate after package scanning, before replacing any grants in the publishing transaction.
pub(super) async fn apply<T: MysqlTransaction>(
    tx: &mut T,
    plugin: i64,
    owner: i64,
    pending: &serde_json::Value,
) -> Result<(), FastApiError> {
    let access: Access = serde_json::from_value(pending.clone())
        .map_err(|_| invalid("Invalid pending plugin access"))?;
    if access.targets.is_empty() {
        tx.execute("UPDATE plugins SET allow_copy=false WHERE id=?", (plugin,))
            .await
            .map_err(db_error)?;
        return Ok(());
    }
    let access = validate(tx, owner, &access.targets, access.allow_copy).await?;
    tx.execute(
        "DELETE FROM resource_members WHERE resource_type IN ('Plugin','PLUGIN') AND resource_id=?",
        (plugin,),
    )
    .await
    .map_err(db_error)?;
    for t in access.targets {
        let uid = if t.entity_type == "user" {
            t.entity_id
                .parse::<i64>()
                .map_err(|_| invalid("Invalid plugin share user"))?
        } else {
            0
        };
        tx.execute(
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, \
             entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, \
             reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) \
             VALUES ('Plugin', ?, ?, ?, ?, ?, 'Reporter', 'approved', ?, 0, ?, NOW(), 0, UTC_TIMESTAMP(), NOW(), NOW())",
            (plugin,t.entity_type,t.entity_id,t.display_name,uid,owner,owner),
        ).await.map_err(db_error)?;
    }
    tx.execute(
        "UPDATE plugins SET visibility='personal',allow_copy=?,updated_at=NOW() WHERE id=?",
        (access.allow_copy, plugin),
    )
    .await
    .map_err(db_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::private_install::{check_access, reclaim};
    use super::*;
    use crate::transaction_outcome::{Completion, run};
    use serde_json::json;

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL"]
    async fn personal_share_revalidates_before_replacing_grants() {
        let addr: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
            .unwrap()
            .parse()
            .unwrap();
        assert!(addr.ip().is_loopback());
        let db = brz_mysql::MysqlService::connect(&format!(
            "mysql://root@{addr}/mysql?ssl-mode=disabled"
        ))
        .await
        .unwrap();
        run(&db, verify, FastApiError::internal).await.unwrap();
    }

    async fn verify(
        tx: &mut brz_mysql::MysqlTransactionService,
    ) -> Result<Completion<()>, FastApiError> {
        for sql in [
            "CREATE TEMPORARY TABLE plugin_releases(id BIGINT PRIMARY KEY,plugin_id BIGINT,created_by_user_id BIGINT,status TEXT,scan_report_json JSON,storage_key VARCHAR(250))",
            "CREATE TEMPORARY TABLE plugin_submissions(release_id BIGINT PRIMARY KEY,plugin_id BIGINT,submitter_user_id BIGINT,purpose TEXT,status TEXT,submitted_at DATETIME)",
            "INSERT INTO plugin_submissions VALUES(20,9,1,'restricted_share','uploading',NOW())",
            "CREATE TEMPORARY TABLE users(id BIGINT,user_name TEXT,is_active BOOL)",
            "CREATE TEMPORARY TABLE namespace(id BIGINT,name TEXT,display_name TEXT,owner_user_id BIGINT,is_active BOOL)",
            "CREATE TEMPORARY TABLE plugins(id BIGINT,allow_copy BOOL,visibility TEXT,updated_at DATETIME)",
            "CREATE TEMPORARY TABLE resource_members(id BIGINT AUTO_INCREMENT PRIMARY KEY,resource_type TEXT,resource_id BIGINT,entity_type TEXT,entity_id TEXT,entity_display_name TEXT,user_id BIGINT,`role` TEXT,status TEXT,invited_by_user_id BIGINT,share_link_id BIGINT,reviewed_by_user_id BIGINT,reviewed_at DATETIME,copied_resource_id BIGINT,requested_at DATETIME,created_at DATETIME,updated_at DATETIME)",
            "INSERT INTO users VALUES(2,'recipient',true)",
            "INSERT INTO namespace VALUES(10,'group','',1,true),(11,'private','',3,true)",
            "INSERT INTO plugins VALUES(9,false,'personal',NOW())",
        ] {
            tx.execute(sql, ()).await.unwrap();
        }
        check_access(tx, 9, 1).await?;
        tx.execute("INSERT INTO plugin_releases VALUES (20,9,1,'processing',JSON_OBJECT('pendingAccess',JSON_OBJECT('allowCopy',true)),'plugins/staging/20/fixture.zip')",()).await.unwrap();
        assert!(check_access(tx, 9, 1).await.is_err());
        assert!(!reclaim(tx, 9, 20, 1).await?);
        tx.execute("UPDATE plugin_submissions SET status='rejected'", ())
            .await
            .unwrap();
        assert!(!reclaim(tx, 9, 20, 2).await?);
        assert!(reclaim(tx, 9, 20, 1).await?);
        check_access(tx, 9, 1).await?;
        tx.execute("INSERT INTO plugin_releases VALUES (21,9,1,'processing',JSON_OBJECT('pendingAccess',JSON_OBJECT()),'plugins/staging/21/upload.zip')",()).await.unwrap();
        tx.execute("INSERT INTO plugin_submissions VALUES(21,9,1,'restricted_share','uploading',NOW()-INTERVAL 1 DAY)",()).await.unwrap();
        assert!(check_access(tx, 9, 2).await.is_err());
        assert_eq!(
            check_access(tx, 9, 1).await?,
            ["plugins/staging/21/upload.zip"]
        );
        assert!(check_access(tx, 9, 1).await?.is_empty());
        let raw: Vec<Target> = serde_json::from_value(json!([
          {"entityType":"user","entityId":"1"},
          {"entityType":"user","entityId":"2","displayName":"spoof"},
          {"entityType":"user","entityId":"2"},
          {"entityType":"namespace","entityId":"10"},
        ]))
        .unwrap();
        let single = json!(validate(tx, 1, &raw[1..2], false).await?);
        apply(tx, 9, 1, &single).await?;
        assert!(check_access(tx, 9, 1).await.is_err());
        let result: (String, bool) = tx.fetch_one("SELECT m.entity_display_name,p.allow_copy FROM plugins p JOIN resource_members m ON m.resource_id=p.id WHERE p.id=9",()).await.unwrap();
        assert_eq!(result, ("recipient".into(), false));
        let pending = json!(validate(tx, 1, &raw, true).await?);
        assert_eq!(pending["targets"].as_array().unwrap().len(), 2);
        assert_eq!(pending["targets"][0]["displayName"], "recipient");
        apply(tx, 9, 1, &pending).await?;
        let forbidden =
            json!({"targets":[{"entityType":"namespace","entityId":"11"}],"allowCopy":false});
        assert!(apply(tx, 9, 1, &forbidden).await.is_err());
        tx.execute("UPDATE users SET is_active=false", ())
            .await
            .unwrap();
        assert!(apply(tx, 9, 1, &pending).await.is_err());
        let grants: Vec<(String, i64)> = tx
            .fetch_all(
                "SELECT entity_id,user_id FROM resource_members WHERE resource_id=9 ORDER BY id",
                (),
            )
            .await
            .unwrap();
        assert_eq!(grants, vec![("2".into(), 2), ("10".into(), 0)]);
        let (copy,): (bool,) = tx
            .fetch_one("SELECT allow_copy FROM plugins WHERE id=9", ())
            .await
            .unwrap();
        assert!(copy);
        Ok(Completion::Rollback(()))
    }
}
