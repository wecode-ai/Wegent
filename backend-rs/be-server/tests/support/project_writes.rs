// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Exercise both native board entry points with the Python upstream unreachable.
use crate::http_e2e::{request_path, token};
use brz_mysql::MysqlService;
use serde_json::json;

pub async fn verify(base: &str, mysql: &MysqlService) {
    let project = "/api/v1/cloud-projects/1001";
    let tasks = format!("{project}/loop-items");
    let editor = token(7, 300);
    let viewer = token(8, 300);
    mysql.execute("UPDATE loop_items SET project_key='TEST', next_item_number=1, name='Board' WHERE id='1001'",()).await.unwrap();
    let input =
        json!({"title":"Native Issue","request_id":"native-request-1","notify_assignee":false});
    let (status, body) =
        request_path(base, "POST", &tasks, Some(&viewer), Some(input.clone())).await;
    assert_eq!(status, 403, "{body}");
    for (suffix, expected) in [
        ("automations", 200),
        ("runtime-default", 200),
        ("delivery-files", 200),
        ("task-attachments", 200),
        ("archived-loop-items", 200),
        ("archived-loop-items?cursor=-1", 422),
    ] {
        let (status, body) = request_path(
            base,
            "GET",
            &format!("{project}/{suffix}"),
            Some(&editor),
            None,
        )
        .await;
        assert_eq!(status, expected, "{suffix}: {body}");
    }
    let (status, body) = request_path(
        base,
        "POST",
        &tasks,
        Some(&editor),
        Some(json!({"title":"Denied","assignee_agent_id":"missing"})),
    )
    .await;
    assert_eq!(status, 422, "{body}");
    for (payload, expected) in [
        (json!({"title":"Stale","automation_rule_id":"unknown"}), 409),
        (
            json!({"title":"Unknown parent","parent_id":"not-found"}),
            422,
        ),
        (
            json!({"title":"Invalid policy","runner_selection":{"execution_policy":{"mode":"fixed"}}}),
            422,
        ),
    ] {
        let (status, body) = request_path(base, "POST", &tasks, Some(&editor), Some(payload)).await;
        assert_eq!(status, expected, "{body}");
    }
    let (status, created) =
        request_path(base, "POST", &tasks, Some(&editor), Some(input.clone())).await;
    assert_eq!(status, 201, "{created}");
    assert_eq!(created["id"], "TEST-1");
    let (status, repeated) = request_path(
        base,
        "POST",
        "/api/v1/loop-items",
        Some(&editor),
        Some(json!({"project_id":"1001","issue":input})),
    )
    .await;
    assert_eq!(status, 201, "{repeated}");
    assert_eq!(repeated["id"], created["id"]);
    let (next,): (i64,) = mysql
        .fetch_one(
            "SELECT next_item_number FROM loop_items WHERE id='1001'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        next, 2,
        "a failed assignment must roll back and a retry must reuse the issue"
    );
    verify_local_write_rollback(base, mysql, &tasks, &editor).await;
}

// The fixture's single writer connection retains session variables across rollbacks.
// Fail after both the sequence update and the Issue insert, before any delivery.
async fn verify_local_write_rollback(base: &str, mysql: &MysqlService, path: &str, editor: &str) {
    mysql
        .execute(
            "CREATE TRIGGER fail_issue_write AFTER INSERT ON loop_items FOR EACH ROW
         BEGIN
           IF NEW.resource_type = 'task' THEN
             IF NEW.title = 'lock-timeout' AND @timeout_seen IS NULL THEN
               SET @timeout_seen = 1;
               SIGNAL SQLSTATE 'HY000' SET MYSQL_ERRNO = 1205;
             ELSEIF NEW.title = 'two-deadlocks' AND COALESCE(@deadlocks, 0) < 2 THEN
               SET @deadlocks = COALESCE(@deadlocks, 0) + 1;
               SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213;
             ELSEIF NEW.title = 'one-deadlock' AND @recovered IS NULL THEN
               SET @recovered = 1;
               SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213;
             END IF;
           END IF;
         END",
            (),
        )
        .await
        .unwrap();
    for (request_id, expected) in [
        ("lock-timeout", 500),
        ("two-deadlocks", 500),
        ("one-deadlock", 201),
        ("one-deadlock", 201),
    ] {
        let input = json!({"title":request_id,"request_id":request_id,"notify_assignee":false});
        let (status, body) = request_path(base, "POST", path, Some(editor), Some(input)).await;
        assert_eq!(status, expected, "{request_id}: {body}");
        if expected == 201 {
            assert_eq!(body["id"], "TEST-2");
        }
    }
    let (next,): (i64,) = mysql
        .fetch_one(
            "SELECT p.next_item_number FROM loop_items p
             JOIN loop_items i ON i.cloud_project_id=p.id
             WHERE p.id='1001' AND i.id='TEST-2'
               AND JSON_UNQUOTE(JSON_EXTRACT(i.metadata, '$.creation_request_id')) = ?",
            ("one-deadlock",),
        )
        .await
        .expect("TEST-2 must retain the recovered request ID");
    assert_eq!(next, 3);
}
