// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{MysqlError, MysqlService};
use serde_json::json;

use super::{enqueue_on, mark_delivered_on, read_event_on, read_inbox_on};

pub(crate) async fn verify(mut mysql: &MysqlService) -> anyhow::Result<()> {
    let user = 7201_i64;
    mysql.execute(
        "INSERT INTO users(id,user_name,password_hash,`role`,auth_source,preferences) VALUES (7201,'assistant-message-owner','','user','password','{}')",
        (),
    ).await?;
    let payload = json!({
        "userId":user,
        "roleId":null,
        "deviceId":"device-a",
        "runtimeDeviceId":"device-a",
        "conversationScope":null,
        "clientMessageId":"meeting-1",
        "content":"Meeting notes are ready",
        "source":{"provider":"meeting"},
        "createdAt":1
    });
    let target = "@primary:";
    let first = mysql
        .with_transaction(async |tx| {
            enqueue_on(tx, user, target, "meeting-1", payload.clone()).await
        })
        .await?;
    assert!(first.created);
    assert_eq!(first.sequence, 1);
    let duplicate = mysql
        .with_transaction(async |tx| {
            enqueue_on(tx, user, target, "meeting-1", payload.clone()).await
        })
        .await?;
    assert!(!duplicate.created);
    assert_eq!(duplicate.sequence, first.sequence);
    assert_eq!(
        read_event_on(&mut mysql, user, target, "meeting-1")
            .await?
            .unwrap()
            .sequence,
        first.sequence
    );
    let second = mysql
        .with_transaction(async |tx| {
            enqueue_on(
                tx,
                user,
                target,
                "meeting-2",
                json!({
                    "userId":user,
                    "clientMessageId":"meeting-2",
                    "runtimeDeviceId":"device-a",
                    "content":"Second meeting",
                    "createdAt":2
                }),
            )
            .await
        })
        .await?;
    assert_eq!(second.sequence, 2);

    let page = read_inbox_on(&mut mysql, user, 0, Some("device-a")).await?;
    assert_eq!(page["events"].as_array().unwrap().len(), 2);
    assert_eq!(page["events"][0]["status"], "pending");
    assert_eq!(page["cursor"], 2);
    assert!(
        read_inbox_on(&mut mysql, user, 0, Some("device-b")).await?["events"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    assert!(mark_delivered_on(&mut mysql, user, 1, Some("device-a")).await?);
    assert!(mark_delivered_on(&mut mysql, user, 1, Some("device-a")).await?);
    let updated = read_inbox_on(&mut mysql, user, 0, Some("device-a")).await?;
    assert_eq!(updated["events"][0]["status"], "delivered");
    assert_eq!(updated["events"][1]["status"], "pending");
    assert!(!mark_delivered_on(&mut mysql, user, 99, Some("device-a")).await?);

    let rolled_back: brz_mysql::MysqlResult<()> = mysql
        .with_transaction(async |tx| {
            enqueue_on(
                tx,
                user,
                target,
                "meeting-rollback",
                json!({"userId":user,"clientMessageId":"meeting-rollback"}),
            )
            .await?;
            Err(MysqlError::InvalidQuery {
                reason: "deliberate rollback".into(),
            })
        })
        .await;
    assert!(rolled_back.is_err());
    let after_rollback = read_inbox_on(&mut mysql, user, 0, None).await?;
    assert_eq!(after_rollback["events"].as_array().unwrap().len(), 2);
    for number in 0..101 {
        let client_id = format!("device-b-{number}");
        mysql
            .with_transaction(async |tx| {
                enqueue_on(
                    tx,
                    user,
                    target,
                    &client_id,
                    json!({
                        "userId":user,"clientMessageId":client_id,"runtimeDeviceId":"device-b",
                        "deviceId":"device-b-alias","content":"Paging fixture","createdAt":3
                    }),
                )
                .await
            })
            .await?;
    }
    let a = read_inbox_on(&mut mysql, user, 2, Some("device-a")).await?;
    assert!(a["events"].as_array().unwrap().is_empty());
    let b = read_inbox_on(&mut mysql, user, 0, Some("device-b")).await?;
    assert_eq!(b["events"].as_array().unwrap().len(), 100);
    assert_eq!(b["has_more"], true);
    let tail = read_inbox_on(
        &mut mysql,
        user,
        b["cursor"].as_i64().unwrap(),
        Some("device-b-alias"),
    )
    .await?;
    assert_eq!(tail["events"].as_array().unwrap().len(), 1);
    assert_eq!(tail["has_more"], false);
    let sequence = tail["events"][0]["sequence"].as_i64().unwrap();
    assert!(!mark_delivered_on(&mut mysql, user, sequence, Some("device-a")).await?);
    assert!(mark_delivered_on(&mut mysql, user, sequence, Some("device-b")).await?);
    Ok(())
}
