// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Credential and response contracts at the production hybrid gateway boundary.
use super::http_e2e::{request_path, token};
use brz_mysql::MysqlService;
use serde_json::json;
use sha2::{Digest, Sha256};

const DEVICE_KEY: &str = "wg-runtime-contract-test-owner";
const OTHER_KEY: &str = "wg-runtime-contract-test-other";
const EXPIRED_KEY: &str = "wg-runtime-contract-test-expired";
const EVENTS: &str = "/api/v1/stand-in-issue-events";
const OWNER: &str = "/api/devices/runtime-owner";
const PROFILE: &str = "/api/users/me";
const TASKS: &str = "/api/tasks";
const OWNED_TASK_ID: i64 = 7411;
const SHARES: &str = "/api/v1/assistant-shares/owner-sync";
const SHARED_DIRECT: &str = "/api/v1/assistant-shares/7/assistant/fixture/snapshot/direct";
const SHARED_COPY: &str = "/api/v1/assistant-shares/7/assistant/fixture/snapshot/copy";
const SHARE_RECEIPT: &str = "/api/v1/assistant-shares/7/assistant/fixture/copied";
const PROJECT: &str = "/api/v1/cloud-projects/1001";
const COORDINATORS: &str = "/api/v1/me/project-coordinator-bindings";
const COORDINATOR: &str = "/api/v1/cloud-projects/1001/coordinator-bindings/101";
const COMMAND: &str = "/api/v1/cloud-projects/1001/coordinator-bindings/101/commands/fixture";
const GIT_INBOX: &str = "/api/v1/git-connections/subscriptions";
const RECEIPT: &str = "/api/v1/loop-items/issue-1/assignments/102/receipt";
const CONNECTOR: &str = "/api/connector-runtime/token";
const TURNS: &str = "/api/wework-transcripts/fixture/turns";
const CLOUD_CONTEXT: &str =
    "/api/v1/runtime-tasks/cloud-context?device_id=contract-device&task_id=unbound";
const BOUND_CONTEXT: &str =
    "/api/v1/runtime-tasks/cloud-context?device_id=contract-device&task_id=bound";
const PERSONAL: &str = "/api/v1/personal-issues/contract-personal-issue";
const CLAIM: &str = "/api/v1/personal-issues/contract-personal-issue/assistant-binding";
const REPLY: &str = "/api/v1/personal-issues/contract-personal-issue/assistant-replies";

pub async fn verify(base: &str, mysql: &MysqlService) {
    seed(mysql).await;
    let session = token(7, 300);
    verify_repository_and_archive_routes(base, &session).await;
    let (status, grant) = request_path(base, "POST", CONNECTOR, Some(DEVICE_KEY), None).await;
    assert_eq!(status, 200, "Device must be able to mint a connector token");
    let connector_token = grant["access_token"].as_str().unwrap();
    verify_stateless_model_auth(base, &session).await;

    // Match the status after authentication and route dispatch. Missing context
    // and unsupported methods are observable responses in their own right.
    for (method, path, session_status, device_status, denied_status) in [
        ("GET", EVENTS, 200, 200, 401),
        ("GET", OWNER, 401, 200, 401),
        ("GET", PROFILE, 200, 200, 401),
        ("GET", "/api/devices", 200, 200, 401),
        ("GET", TASKS, 200, 200, 401),
        ("GET", "/api/tasks/9999999", 404, 404, 401),
        ("GET", "/api/quota/claude/quota", 200, 200, 401),
        ("GET", SHARES, 200, 200, 401),
        ("PUT", SHARES, 200, 200, 401),
        ("GET", PROJECT, 200, 200, 401),
        ("GET", COORDINATORS, 200, 200, 401),
        ("GET", COORDINATOR, 200, 200, 401),
        ("PUT", COORDINATOR, 200, 200, 401),
        ("GET", COMMAND, 200, 200, 401),
        ("PUT", COMMAND, 400, 400, 401),
        ("GET", GIT_INBOX, 200, 200, 401),
        ("POST", RECEIPT, 200, 200, 401),
        ("POST", CONNECTOR, 200, 200, 401),
        ("POST", TURNS, 405, 405, 405),
        ("GET", CLOUD_CONTEXT, 404, 404, 401),
        ("GET", BOUND_CONTEXT, 200, 200, 401),
        ("GET", PERSONAL, 200, 200, 401),
    ] {
        for (credential, key, expected) in [
            ("session", session.as_str(), session_status),
            ("device", DEVICE_KEY, device_status),
            ("expired device", EXPIRED_KEY, denied_status),
            ("connector scope", connector_token, denied_status),
        ] {
            let body = match path {
                SHARES if method == "PUT" => Some(json!({
                    "root":{"kind":"assistant","definition":{"id":"fixture","name":"Fixture","prompt":"Check ingress"}},
                    "expected_revision":0
                })),
                RECEIPT => Some(json!({"kind":"human_read"})),
                COORDINATOR if method == "PUT" => {
                    Some(json!({"enabled":false,"expectedGeneration":null}))
                }
                COMMAND if method == "PUT" => Some(json!({})),
                _ => None,
            };
            let (status, body) = request_path(base, method, path, Some(key), body).await;
            assert_eq!(
                status, expected,
                "{method} {path} as {credential}: {}",
                body["detail"]
            );
            if path == TASKS && expected == 200 {
                assert_eq!(body["total"], 1);
                assert_eq!(body["items"][0]["id"], OWNED_TASK_ID);
            }
            if path == CLOUD_CONTEXT && expected == 404 {
                assert_eq!(body, json!({"detail":"Cloud context not found"}));
            }
            if path == EVENTS && expected == 200 {
                assert_eq!(body["events"].as_array().unwrap().len(), 1);
                assert_eq!(body["events"][0]["payload"]["itemId"], "issue-1");
            }
            if path == OWNER && expected == 200 {
                assert_eq!(body["id"], 7);
            }
            if path == PROFILE && credential == "device" {
                assert_eq!(body, json!({"id":7,"user_name":"assignment-e2e-7"}));
            }
            if path == PROFILE && credential == "session" {
                assert_eq!(body["id"], 7);
                assert_eq!(body["user_name"], "assignment-e2e-7");
                assert!(body.get("preferences").is_some());
                assert!(body.get("git_info").is_some());
            }
            if path == BOUND_CONTEXT && expected == 200 {
                assert_eq!(body["cloud_project_id"], "1001");
                assert_eq!(body["task_user_id"], 7);
            }
        }
    }

    let recovery = "/api/v1/runtime-tasks/cloud-selection?device_id=contract-device&task_id=bound";
    let (status, selected) = request_path(base, "GET", recovery, Some(DEVICE_KEY), None).await;
    assert_eq!(status, 200);
    assert_eq!(selected["current"]["id"], "contract-binding");
    assert_eq!(
        request_path(base, "GET", recovery, Some(OTHER_KEY), None).await,
        (200, json!({"current":null}))
    );
    assert_eq!(
        request_path(base, "GET", recovery, Some(connector_token), None)
            .await
            .0,
        401
    );
    assert_eq!(
        request_path(base, "GET", PROFILE, Some(OTHER_KEY), None).await,
        (200, json!({"id":8,"user_name":"assignment-e2e-8"}))
    );
    let (status, page) = request_path(base, "GET", EVENTS, Some(OTHER_KEY), None).await;
    assert_eq!(status, 200);
    assert!(page["events"].as_array().unwrap().is_empty());
    assert_eq!(
        request_path(base, "GET", PERSONAL, Some(OTHER_KEY), None)
            .await
            .0,
        404
    );
    assert_eq!(
        request_path(base, "GET", BOUND_CONTEXT, Some(OTHER_KEY), None)
            .await
            .0,
        404
    );
    assert_eq!(
        request_path(
            base,
            "PUT",
            COORDINATOR,
            Some(OTHER_KEY),
            Some(json!({"enabled":false,"expectedGeneration":null}))
        )
        .await
        .0,
        403
    );
    verify_share_recipient(base, mysql).await;
    verify_personal_assignment(base, mysql, connector_token).await;
}

async fn verify_stateless_model_auth(base: &str, session: &str) {
    let inference = wegent_identity::wework_auth_tokens::create_token(
        super::http_e2e::SIGNING_KEY,
        "HS256",
        json!({"sub":"assignment-e2e-7","scope":"model:inference","model_kind_id":1}),
    )
    .unwrap();
    // A scoped credential must fail before JSON body extraction.
    let path = "/api/model-runtime/responses";
    let rejected = request_path(base, "POST", path, Some(&inference), None).await;
    assert_eq!(rejected.0, 401);
    // An absent private model exercises the real account and Model lookup
    // without dispatching to Chat Shell. Only its owner may reach the lookup.
    for (label, credential, status, detail) in [
        ("session", session, 404, "Cloud model not found"),
        ("device", DEVICE_KEY, 404, "Cloud model not found"),
        ("other owner", OTHER_KEY, 403, "Cloud model access denied"),
        ("expired", EXPIRED_KEY, 401, "Invalid or expired API key"),
        (
            "inference",
            inference.as_str(),
            401,
            "Could not validate credentials",
        ),
        (
            "delegated",
            "wgma_contract",
            401,
            "Could not validate credentials",
        ),
    ] {
        let body = json!({
            "model": "missing-private", "input": "test", "stream": false,
            "model_ref": {"name":"missing-private","type":"user","namespace":"default","resource_user_id":7}
        });
        let result = request_path(base, "POST", path, Some(credential), Some(body)).await;
        assert_eq!(result, (status, json!({"detail":detail})), "{label}");
    }
}

async fn verify_share_recipient(base: &str, mysql: &MysqlService) {
    let recipient_session = token(8, 300);
    for path in [SHARED_DIRECT, SHARED_COPY] {
        for (key, expected) in [
            (recipient_session.as_str(), 200),
            (OTHER_KEY, 200),
            (DEVICE_KEY, 404),
            (EXPIRED_KEY, 401),
        ] {
            let (status, snapshot) = request_path(base, "GET", path, Some(key), None).await;
            assert_eq!(status, expected, "GET {path}");
            if status == 200 {
                assert_eq!(snapshot["owner_user_id"], 7);
                assert_eq!(snapshot["root"]["revision"], 1);
            }
        }
    }
    for (key, status, accepted) in [
        (OTHER_KEY, 200, true),
        (OTHER_KEY, 200, true),
        (DEVICE_KEY, 200, false),
        (EXPIRED_KEY, 401, false),
    ] {
        let (actual, receipt) = request_path(
            base,
            "POST",
            SHARE_RECEIPT,
            Some(key),
            Some(json!({"revision":1})),
        )
        .await;
        assert_eq!(actual, status, "POST {SHARE_RECEIPT}");
        if actual == 200 {
            assert_eq!(receipt, json!({"accepted":accepted}));
        }
    }
    let (count,): (i64,) = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM resource_members WHERE resource_type='PersonalAssistantCopyReceipt' AND resource_id=7402",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        count, 1,
        "Copy retries must preserve a single recipient receipt"
    );
}

fn comment_poll(after: Option<i64>) -> serde_json::Value {
    json!({"comments":{"sources":[{"kind":"issue","id":"contract-personal-issue","after":after}],"limit":10}})
}

async fn comment_baseline(base: &str, connector_token: &str) -> i64 {
    let expired_session = token(7, -300);
    for key in [
        None,
        Some("wg-invalid"),
        Some(expired_session.as_str()),
        Some(EXPIRED_KEY),
        Some(connector_token),
    ] {
        let (status, _) = request_path(base, "POST", EVENTS, key, Some(comment_poll(None))).await;
        assert_eq!(status, 401);
    }
    let (status, baseline) = request_path(
        base,
        "POST",
        EVENTS,
        Some(DEVICE_KEY),
        Some(comment_poll(None)),
    )
    .await;
    assert_eq!(status, 200);
    let source = &baseline["comments"]["sources"][0];
    assert_eq!(source["events"], json!([]));
    assert_eq!(source["cursor"], 0);
    assert_eq!(source["issueStatus"], "pending");

    source["cursor"].as_i64().unwrap()
}

async fn verify_comment_delivery(base: &str, cursor: i64) {
    let session = token(7, 300);
    let mut poll = comment_poll(Some(cursor));
    poll["after"] = json!(0);
    for key in [session.as_str(), DEVICE_KEY, OTHER_KEY] {
        let (status, page) =
            request_path(base, "POST", EVENTS, Some(key), Some(poll.clone())).await;
        assert_eq!(status, 200);
        let source = &page["comments"]["sources"][0];
        if key == OTHER_KEY {
            assert_eq!(page["events"], json!([]));
            assert_eq!(source["error"], "source_removed");
            assert_eq!(source["events"], json!([]));
            assert_eq!(source["cursor"], cursor);
        } else {
            assert_eq!(page["events"][0]["payload"]["itemId"], "issue-1");
            assert_eq!(source["events"].as_array().unwrap().len(), 1);
            assert_eq!(source["events"][0]["body"], "Verified");
            assert_eq!(source["cursor"], cursor + 1);
        }
    }
}

async fn verify_personal_assignment(base: &str, mysql: &MysqlService, connector_token: &str) {
    let cursor = comment_baseline(base, connector_token).await;
    let address = json!({
        "assignment_id":"current", "device_id":"contract-device", "task_id":"contract-task"
    });
    let claim = json!({"assignment":address,"role_id":"fixture","role_name":"Fixture"});
    let reply = json!({"assignment":address,"message_id":"result","body":"Verified"});
    for (path, body) in [(CLAIM, &claim), (REPLY, &reply)] {
        for key in [EXPIRED_KEY, OTHER_KEY] {
            let (status, _) = request_path(base, "POST", path, Some(key), Some(body.clone())).await;
            assert_eq!(
                status,
                if key == EXPIRED_KEY { 401 } else { 403 },
                "POST {path}"
            );
        }
        let (status, value) =
            request_path(base, "POST", path, Some(DEVICE_KEY), Some(body.clone())).await;
        assert_eq!(status, 200, "Assigned device POST {path}");
        if path == CLAIM {
            assert_eq!(value, json!({"claimed":true}));
        } else {
            let (retry, repeat) =
                request_path(base, "POST", path, Some(DEVICE_KEY), Some(body.clone())).await;
            assert_eq!((retry, repeat), (200, value));
        }
    }
    let (count,): (i64,) = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM project_chat_messages WHERE task_id='contract-personal-issue'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(count, 1, "Retry must publish one reply");

    verify_comment_delivery(base, cursor).await;

    mysql
        .execute(
            "UPDATE loop_items SET assignee_user_id=8 WHERE id='contract-personal-issue'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        request_path(base, "GET", PERSONAL, Some(DEVICE_KEY), None)
            .await
            .0,
        404
    );
    assert_eq!(
        request_path(base, "GET", PERSONAL, Some(&token(7, 300)), None)
            .await
            .0,
        200,
        "The creator's interactive read access survives reassignment"
    );
    assert_eq!(
        request_path(base, "POST", CLAIM, Some(DEVICE_KEY), Some(claim))
            .await
            .0,
        404
    );
    assert_eq!(
        request_path(base, "POST", REPLY, Some(DEVICE_KEY), Some(reply))
            .await
            .0,
        404
    );
}

async fn seed(mysql: &MysqlService) {
    for sql in [
        "CREATE TABLE api_keys (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL,
         key_hash VARCHAR(64) NOT NULL UNIQUE, key_prefix VARCHAR(24) NOT NULL DEFAULT 'fixture',
         name VARCHAR(64) NOT NULL DEFAULT 'contract', key_type VARCHAR(16) NOT NULL DEFAULT 'personal',
         description VARCHAR(64) NOT NULL DEFAULT '', is_active TINYINT NOT NULL DEFAULT 1,
         expires_at DATETIME NOT NULL, last_used_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
         created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)",
        wegent_backend_test_support::PROJECT_CHAT_MESSAGES_DDL,
        "CREATE TABLE loop_item_executions (id BIGINT PRIMARY KEY,execution_scope VARCHAR(255) NOT NULL,assigner_user_id BIGINT NOT NULL,loop_item_id VARCHAR(64) NOT NULL,status VARCHAR(30) NOT NULL,execution_payload TEXT NOT NULL,
         agent_id VARCHAR(64),team_id BIGINT,approval_status VARCHAR(30),approved_at DATETIME,approved_by_user_id BIGINT,
         attempt_no BIGINT,completed_at DATETIME,error_message TEXT,execution_note TEXT,heartbeat_at DATETIME,
         last_event_seq BIGINT,lease_expires_at DATETIME,observed_state VARCHAR(30),queued_at DATETIME,
         rejected_reason TEXT,runtime_device_id VARCHAR(128),runtime_task_id VARCHAR(128),started_at DATETIME,
         sync_state VARCHAR(30),updated_at DATETIME,INDEX(execution_scope))",
        "ALTER TABLE resource_members MODIFY id BIGINT NOT NULL AUTO_INCREMENT,
         ADD UNIQUE KEY grant_target (resource_type,resource_id,entity_type,entity_id)",
        "INSERT INTO kinds (id,user_id,name,kind,namespace,is_active,json,created_at,updated_at) VALUES
         (7401,7,'contract-device','Device','default',true,JSON_OBJECT('spec',JSON_OBJECT('deviceType','remote','deviceId','contract-device')),NOW(),NOW()),
         (7402,7,'fixture','PersonalAssistantPublication','assistant',true,JSON_OBJECT('definition',JSON_OBJECT('kind','assistant','definition',JSON_OBJECT('id','fixture','name','Fixture','prompt','Check ingress')),'revision',1),NOW(),NOW())",
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,role,status,updated_at) VALUES
         ('PersonalAssistantShare',7402,'user','8',8,'Viewer','approved',NOW()),
         ('PersonalAssistantShareCopy',7402,'user','8',8,'Viewer','approved',NOW()),
         ('PersonalAssistantShareDirect',7402,'user','8',8,'Viewer','approved',NOW())",
        "INSERT INTO loop_items (id,resource_type,cloud_project_id,task_user_id,device_id,task_id,description,linked_by_user_id,linked_at,metadata,created_at,updated_at) VALUES
         ('contract-binding','execution','1001',7,'contract-device','bound','',7,NOW(),JSON_OBJECT(),NOW(),NOW())",
        "INSERT INTO loop_items (id,resource_type,created_by_user_id,assignee_user_id,title,description,status,priority,metadata,created_at,updated_at) VALUES
         ('contract-personal-issue','task',7,7,'Runtime contract','','pending','medium',JSON_OBJECT('assignment_id','current'),NOW(),NOW())",
        "INSERT INTO loop_items (id,resource_type,parent_id,user_id,sort_order,description,metadata,created_at,updated_at) VALUES
         ('contract-wakeup','stand_in_issue_event','stand-in-inbox:7',7,1,'',JSON_OBJECT('itemId','issue-1'),NOW(),NOW())",
    ] {
        mysql.execute(sql, ()).await.unwrap();
    }
    mysql
        .execute(wegent_backend_test_support::TASKS_DDL, ())
        .await
        .unwrap();
    for (id, user) in [(OWNED_TASK_ID, 7), (7412, 8)] {
        mysql
            .execute(
                "INSERT INTO tasks (id,user_id,kind,name,namespace,json,created_at,updated_at)
                 VALUES (?,?,'Task',CONCAT('task-',?), 'default',JSON_OBJECT(),NOW(),NOW())",
                (id, user, id),
            )
            .await
            .unwrap();
    }
    for (user, key, expiry) in [
        (7, DEVICE_KEY, "2999-01-01 00:00:00"),
        (8, OTHER_KEY, "2999-01-01 00:00:00"),
        (7, EXPIRED_KEY, "2000-01-01 00:00:00"),
    ] {
        let hash = format!("{:x}", Sha256::digest(key.as_bytes()));
        mysql
            .execute(
                "INSERT INTO api_keys (user_id,key_hash,expires_at) VALUES (?,?,?)",
                (user, hash, expiry),
            )
            .await
            .unwrap();
    }
}

async fn verify_repository_and_archive_routes(base: &str, session: &str) {
    let refresh = "/api/git/repositories/refresh";
    assert_eq!(request_path(base, "POST", refresh, None, None).await.0, 401);
    let (status, body) = request_path(base, "POST", refresh, Some(session), None).await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({"success":true, "message":"Repository cache cleared successfully", "cleared_domains":[]})
    );

    let missing = json!({"deviceId":"absent-device","localTaskId":"task"});
    for (operation, payload, expected) in [
        ("archive", missing.clone(), 404),
        ("archive-project", json!({}), 400),
        ("delete", json!({"deviceId":"absent-device"}), 422),
        ("delete-bulk", json!({"items":[missing]}), 404),
        ("list", json!({"projectId":0}), 422),
    ] {
        let path = format!("/api/runtime-work/archived-conversations/{operation}");
        let denied = request_path(base, "POST", &path, None, Some(payload.clone())).await;
        assert_eq!(denied.0, 401, "{operation}");
        let (status, body) = request_path(base, "POST", &path, Some(session), Some(payload)).await;
        assert_eq!(status, expected, "{operation}: {body}");
    }
}
