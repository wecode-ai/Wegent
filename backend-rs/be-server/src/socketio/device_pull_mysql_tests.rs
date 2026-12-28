// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::AppState;
use crate::device_identity::device_identity_ids;
use brz_mysql::{MysqlRow, MysqlService};

pub(crate) async fn verify_candidate_selection(mysql: MysqlService) {
    seed_pull_schema(&mysql).await;
    verify_explicit_device_grants(&mysql).await;
    let mut app = crate::app_test_support::app(mysql.clone());
    let endpoint: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
        .expect("set disposable Redis fixture address")
        .parse()
        .unwrap();
    assert!(endpoint.ip().is_loopback());
    std::sync::Arc::get_mut(&mut app).unwrap().redis = Some(
        brz_redis::RedisService::single(endpoint.to_string())
            .await
            .unwrap(),
    );
    crate::background_jobs::robot::refresh_ready_for_test(&app)
        .await
        .unwrap();
    let command = PullCommand {
        owner_user_id: 7,
        runtime_device_id: "runner",
        execution_target_id: "runner",
        runtime_instance_id: "runtime",
        environment: "local",
        runner_catalog: None,
        dispatch_protocol_version: 2,
    };
    assert_eq!(
        pull_execution(
            app.resource_lookup(),
            &app.auth,
            app.erp.as_ref(),
            app.issue_im_recipient.as_deref(),
            &command
        )
        .await
        .unwrap(),
        json!({"success": true, "task": null, "workspace_cleanup_intents": []}),
    );
    verify_pull_leaves_pending_assignments_for_admission(&app, &command).await;
    seed_candidates(&mysql).await;
    mysql
        .execute(
            "UPDATE loop_items SET title='Parent Issue' WHERE id='issue-4'",
            (),
        )
        .await
        .unwrap();
    mysql
        .execute(
            "UPDATE loop_item_executions SET execution_payload=? WHERE id=4",
            (
                json!({"origin_context":{"workflow_task_title":"Collect runtime evidence"}})
                    .to_string(),
            ),
        )
        .await
        .unwrap();
    let runner = crate::device_identity::resolve_owned_device_alias(&mysql, 7, "runner")
        .await
        .unwrap()
        .unwrap();
    let online_key = crate::device_online_state::online_key(
        7,
        &identity_from_device(&runner).unwrap().runtime_device_id,
    );
    app.redis
        .as_ref()
        .unwrap()
        .set(online_key.as_str(), r#"{"socket_id":"fixture"}"#)
        .await
        .unwrap();
    crate::background_jobs::robot::refresh_ready_for_test(&app)
        .await
        .unwrap();
    let window = crate::background_jobs::robot::ready::window(
        app.redis.as_ref(),
        runner.id,
        command.environment,
        command.dispatch_protocol_version,
    )
    .await
    .unwrap();
    let indexed = claim::indexed_rows(&app.mysql, &window).await.unwrap();
    assert_eq!(
        indexed
            .iter()
            .map(|row| row.execution.id)
            .collect::<Vec<_>>(),
        vec![4, 5]
    );
    window.discard(app.redis.as_ref(), &[4]).await;
    crate::background_jobs::robot::refresh_ready_for_test(&app)
        .await
        .unwrap();
    let after_retry = crate::background_jobs::robot::ready::window(
        app.redis.as_ref(),
        runner.id,
        command.environment,
        command.dispatch_protocol_version,
    )
    .await
    .unwrap();
    assert_eq!(
        after_retry
            .executions()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        vec![5]
    );
    mysql
        .execute(
            "UPDATE loop_item_executions SET next_dispatch_at=UTC_TIMESTAMP(6) WHERE id=4",
            (),
        )
        .await
        .unwrap();
    crate::background_jobs::robot::refresh_ready_for_test(&app)
        .await
        .unwrap();
    let repaired = crate::background_jobs::robot::ready::window(
        app.redis.as_ref(),
        runner.id,
        command.environment,
        command.dispatch_protocol_version,
    )
    .await
    .unwrap();
    assert_eq!(
        repaired.executions().map(|(id, _)| id).collect::<Vec<_>>(),
        vec![4, 5]
    );
    verify_due_redispatch(&app, &repaired).await;
    app.redis
        .as_ref()
        .unwrap()
        .del(online_key.as_str())
        .await
        .unwrap();
    let queued = claim::queue_rows(&app, 7, &device_identity_ids(&runner), command.environment)
        .await
        .unwrap();
    assert_eq!(queued.len(), 6);
    let legacy = claim::select_claimable(
        app.resource_lookup(),
        &app.auth,
        app.issue_im_recipient.as_deref(),
        7,
        "runner",
        Some(&runner),
        queued,
        claim::CandidateSource::Queue,
    )
    .await
    .unwrap()
    .unwrap();
    let candidate = indexed.into_iter().next().unwrap().execution;
    assert_eq!(candidate.id, legacy.id);
    // The first Developer's scope is occupied. The next candidate is a
    // Viewer in the same project and still needs its own authorization.
    assert_eq!(candidate.id, 4);
    verify_offline_pool_failover(&app, &runner, &candidate).await;
    let prepared = claim::prepare_candidate(app.resource_lookup(), &candidate, &runner, "runner")
        .await
        .unwrap()
        .unwrap();

    mysql
        .execute("UPDATE users SET is_active=false WHERE id=7", ())
        .await
        .unwrap();
    assert!(
        !claim::reserve(
            app.resource_lookup(),
            app.issue_im_recipient.as_deref(),
            &command,
            &candidate,
            &prepared,
            "runner"
        )
        .await
        .unwrap()
    );
    mysql
        .execute("UPDATE users SET is_active=true WHERE id=7", ())
        .await
        .unwrap();

    mysql.execute(
        "UPDATE resource_members SET role='Viewer' WHERE resource_type='Workspace' AND entity_id='7'",
        (),
    ).await.unwrap();
    assert!(
        !claim::reserve(
            app.resource_lookup(),
            app.issue_im_recipient.as_deref(),
            &command,
            &candidate,
            &prepared,
            "runner"
        )
        .await
        .unwrap()
    );
    mysql.execute(
        "UPDATE resource_members SET role='Developer' WHERE resource_type='Workspace' AND entity_id='7'",
        (),
    ).await.unwrap();
    // A direct project Viewer role overrides the inherited Developer role.
    mysql.execute(
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) VALUES ('CloudProject',1001,'user','7','approved','Viewer')",
        (),
    ).await.unwrap();
    assert!(
        !claim::reserve(
            app.resource_lookup(),
            app.issue_im_recipient.as_deref(),
            &command,
            &candidate,
            &prepared,
            "runner"
        )
        .await
        .unwrap()
    );
    mysql.execute(
        "DELETE FROM resource_members WHERE resource_type='CloudProject' AND resource_id=1001 AND entity_type='user' AND entity_id='7'",
        (),
    ).await.unwrap();
    mysql
        .execute(
            "UPDATE resource_members SET status='revoked' WHERE resource_type='Device'",
            (),
        )
        .await
        .unwrap();
    assert!(
        !claim::reserve(
            app.resource_lookup(),
            app.issue_im_recipient.as_deref(),
            &command,
            &candidate,
            &prepared,
            "runner"
        )
        .await
        .unwrap()
    );

    let saved: MysqlRow = mysql
        .fetch_one(
            "SELECT status, version FROM loop_item_executions WHERE id=?",
            (candidate.id,),
        )
        .await
        .unwrap();
    assert_eq!(saved.get_required::<String>("status").unwrap(), "queued");
    assert_eq!(
        saved.get_required::<i64>("version").unwrap(),
        candidate.version
    );

    // The legacy Agent can still use its owner's workspace-granted runner.
    // A disabled runner must nevertheless be rejected during reservation.
    mysql.execute(
        "UPDATE resource_members SET status='approved' WHERE resource_type='Device' AND entity_type='workspace'",
        (),
    ).await.unwrap();
    mysql
        .execute("UPDATE kinds SET is_active=false WHERE id=2002", ())
        .await
        .unwrap();
    assert!(
        !claim::reserve(
            app.resource_lookup(),
            app.issue_im_recipient.as_deref(),
            &command,
            &candidate,
            &prepared,
            "runner"
        )
        .await
        .unwrap()
    );
    mysql
        .execute("UPDATE kinds SET is_active=true WHERE id=2002", ())
        .await
        .unwrap();
    assert!(
        claim::reserve(
            app.resource_lookup(),
            app.issue_im_recipient.as_deref(),
            &command,
            &candidate,
            &prepared,
            "runner"
        )
        .await
        .unwrap()
    );
    let reserved = unconfirmed_claim(&app.mysql, &command)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reserved.id, candidate.id);
    assert_eq!(reserved.runtime_task_id, prepared.runtime_task_id);
    let (title,): (String,) = mysql.fetch_one(
        "SELECT task_title FROM loop_items WHERE resource_type='execution' AND loop_item_id='issue-4' AND task_id=?",
        (reserved.runtime_task_id.as_str(),),
    ).await.unwrap();
    assert_eq!(title, "Collect runtime evidence");
    verify_cleanup_intents(&app).await;
    crate::background_jobs::robot::ready::verify_window(app.redis.as_ref().unwrap()).await;
    verify_group_device_claim(&mysql, &candidate).await;
}

async fn verify_group_device_claim(mysql: &MysqlService, candidate: &Execution) {
    for sql in [
        "CREATE TABLE namespace (id BIGINT PRIMARY KEY, name VARCHAR(64), level VARCHAR(32), owner_user_id INT, is_active BOOL)",
        "INSERT INTO namespace VALUES (9001,'design','group',7,true)",
        "INSERT INTO kinds (id,user_id,name,kind,namespace,is_active,json) VALUES
         (9002,7,'review','Team','design',true,JSON_OBJECT()),
         (9003,8,'design-runner','Device','design',true,JSON_OBJECT('spec',JSON_OBJECT('runtimeInstanceId','design-runtime')))",
        "INSERT INTO loop_items (id,resource_type,cloud_project_id,status,created_by_user_id,metadata)
         VALUES ('9004','chat_agent','1001','active',7,JSON_OBJECT('wegent_team_id','9002'))",
        "INSERT INTO resource_members (id,resource_type,resource_id,entity_type,entity_id,status,role,invited_by_user_id) VALUES
         (9005,'CollaborationAgent',9002,'project','1001','approved','Developer',7),
         (9006,'CollaborationAgentDevice',9003,'agent_grant','9005','approved','Developer',7)",
    ] {
        mysql.execute(sql, ()).await.unwrap();
    }
    let mut execution = candidate.clone();
    execution.execution_payload = json!({"runner_routing":{
        "execution_policy":{"mode":"fixed","environment_id":"9003"},
        "project_device_offer":"9006","model":{"source":"cloud"}
    }})
    .to_string();
    // A different member of this project cannot reuse the leader's route.
    assert!(
        claim::resolve_claim_runner_on(&mut &*mysql, &execution, 8, "design-runner")
            .await
            .unwrap()
            .is_none()
    );
    verify_project_device_isolation(mysql, candidate).await;
    execution.agent_id = "9004".into();
    let runner = claim::resolve_claim_runner_on(&mut &*mysql, &execution, 8, "design-runner")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(runner.id, 9003);
    assert!(
        claim::resolve_claim_runner_on(&mut &*mysql, &execution, 7, "design-runner")
            .await
            .unwrap()
            .is_none()
    );
    mysql
        .execute("UPDATE namespace SET owner_user_id=9 WHERE id=9001", ())
        .await
        .unwrap();
    for (owner, alias) in [(8, "design-runner"), (7, "runner")] {
        assert!(
            claim::resolve_claim_runner_on(&mut &*mysql, &execution, owner, alias)
                .await
                .unwrap()
                .is_none()
        );
    }
}

async fn verify_project_device_isolation(mysql: &MysqlService, candidate: &Execution) {
    // Same workspace, same Team and same device, but distinct project grants.
    mysql.execute(
        "INSERT INTO loop_items (id,resource_type,cloud_project_id,status,created_by_user_id,metadata)
         VALUES ('9007','chat_agent','1002','active',7,JSON_OBJECT('wegent_team_id','9002'))",
        (),
    ).await.unwrap();
    mysql.execute(
        "INSERT INTO resource_members (id,resource_type,resource_id,entity_type,entity_id,status,role,invited_by_user_id) VALUES
         (9008,'CollaborationAgent',9002,'project','1002','approved','Developer',7),
         (9009,'CollaborationAgentDevice',9003,'agent_grant','9008','approved','Developer',7)",
        (),
    ).await.unwrap();
    let runner = async |grant: &str| {
        let mut execution = candidate.clone();
        execution.cloud_project_id = "1002".into();
        execution.agent_id = "9007".into();
        execution.execution_payload = json!({"runner_routing":{
            "execution_policy":{"mode":"fixed","environment_id":"9003"},
            "project_device_offer":grant,"model":{"source":"cloud"}
        }})
        .to_string();
        claim::resolve_claim_runner_on(&mut &*mysql, &execution, 8, "design-runner")
            .await
            .unwrap()
            .map(|device| device.id)
    };
    assert_eq!(runner("9006").await, None);
    assert_eq!(runner("9009").await, Some(9003));
    mysql
        .execute("DELETE FROM resource_members WHERE id=9009", ())
        .await
        .unwrap();
    assert_eq!(runner("9009").await, None);
    assert_eq!(runner("9006").await, None);
}

async fn verify_due_redispatch(
    app: &AppState,
    original_window: &crate::background_jobs::robot::ready::Window,
) {
    let redis = app.redis.as_ref().unwrap();
    app.mysql.execute(
        "INSERT INTO kinds (id,user_id,name,kind,namespace,is_active,json) \
         VALUES (2003,7,'runner-two','Device','default',true,JSON_OBJECT('spec',JSON_OBJECT('runtimeInstanceId','runtime-two')))",
        (),
    ).await.unwrap();
    app.mysql.execute(
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) \
         VALUES ('Device',2003,'workspace','2001','approved','Developer'),('Device',2003,'project','1001','approved','Developer')",
        (),
    ).await.unwrap();
    let key = crate::device_online_state::online_key(7, "runner-two");
    redis
        .set(key.as_str(), r#"{"socket_id":"fixture-two"}"#)
        .await
        .unwrap();
    app.mysql.execute(
        "UPDATE loop_item_executions SET execution_device_id='', next_dispatch_at=UTC_TIMESTAMP(6) WHERE id=5",
        (),
    ).await.unwrap();
    crate::background_jobs::robot::refresh_ready_for_test(app)
        .await
        .unwrap();
    let new_window = crate::background_jobs::robot::ready::window(Some(redis), 2003, "local", 2)
        .await
        .unwrap();
    assert_eq!(
        claim::indexed_rows(&app.mysql, &new_window)
            .await
            .unwrap()
            .iter()
            .map(|row| row.execution.id)
            .collect::<Vec<_>>(),
        [5]
    );
    assert_eq!(
        claim::indexed_rows(&app.mysql, original_window)
            .await
            .unwrap()
            .iter()
            .map(|row| row.execution.id)
            .collect::<Vec<_>>(),
        [4]
    );
    redis.del(key.as_str()).await.unwrap();
    app.mysql
        .execute(
            "DELETE FROM resource_members WHERE resource_type='Device' AND resource_id=2003",
            (),
        )
        .await
        .unwrap();
    app.mysql
        .execute("DELETE FROM kinds WHERE id=2003", ())
        .await
        .unwrap();
}

async fn verify_offline_pool_failover(
    app: &AppState,
    runner: &crate::device_identity::DeviceKindRow,
    candidate: &Execution,
) {
    use crate::background_jobs::project::runner_failover;
    let mut execution = candidate.clone();
    execution.execution_device_id.clear();
    execution.execution_payload = json!({
        "runtime_selection": {"runner_routing": {"execution_policy":{"mode":"project_pool"}}},
    })
    .to_string();
    let bound = runner.id.to_string();
    assert!(
        runner_failover::permits_on(app.redis.as_ref(), &mut &app.mysql, &execution, &bound)
            .await
            .unwrap()
    );

    let identity = identity_from_device(runner).unwrap();
    let key = crate::device_online_state::online_key(7, &identity.runtime_device_id);
    let redis = app.redis.as_ref().unwrap();
    redis
        .set(key.as_str(), r#"{"socket_id":"fixture"}"#)
        .await
        .unwrap();
    assert!(
        !runner_failover::permits_on(app.redis.as_ref(), &mut &app.mysql, &execution, &bound)
            .await
            .unwrap()
    );
    redis.del(key.as_str()).await.unwrap();

    app.mysql
        .execute(
            "UPDATE loop_item_executions SET status='running' WHERE id=?",
            (candidate.id,),
        )
        .await
        .unwrap();
    assert!(
        !runner_failover::permits_on(app.redis.as_ref(), &mut &app.mysql, &execution, &bound)
            .await
            .unwrap()
    );
    app.mysql
        .execute(
            "UPDATE loop_item_executions SET status='queued' WHERE id=?",
            (candidate.id,),
        )
        .await
        .unwrap();

    execution.execution_payload = json!({
        "runtime_selection": {"runner_routing": {"execution_policy":{"mode":"fixed"}}},
    })
    .to_string();
    assert!(
        !runner_failover::permits_on(app.redis.as_ref(), &mut &app.mysql, &execution, &bound)
            .await
            .unwrap()
    );
}

async fn verify_explicit_device_grants(mysql: &MysqlService) {
    use crate::background_jobs::project::authority::execution_environment_ids_on;

    for scope in ["workspace", "project"] {
        mysql
            .execute(
                "UPDATE resource_members SET status='revoked'
             WHERE resource_type='Device' AND resource_id=2002 AND entity_type=?",
                (scope,),
            )
            .await
            .unwrap();
        let devices = execution_environment_ids_on(&mut &*mysql, "1001", "")
            .await
            .unwrap();
        assert!(
            devices.is_empty(),
            "{scope} revocation must deny the device"
        );
        mysql
            .execute(
                "UPDATE resource_members SET status='approved'
             WHERE resource_type='Device' AND resource_id=2002 AND entity_type=?",
                (scope,),
            )
            .await
            .unwrap();
    }
    let devices = execution_environment_ids_on(&mut &*mysql, "1001", "")
        .await
        .unwrap();
    assert_eq!(devices.into_iter().collect::<Vec<_>>(), [2002]);
}

async fn verify_pull_leaves_pending_assignments_for_admission(
    app: &AppState,
    command: &PullCommand<'_>,
) {
    app.mysql
        .execute(
            "INSERT INTO loop_item_executions
         (id,loop_item_id,cloud_project_id,executor_owner_user_id,assigner_user_id,
          execution_environment,execution_device_id,status,execution_payload,version)
         VALUES (8,'unrelated','1002',8,8,'local','another-runner','queued',
                 '{\"runtime_selection\":{\"assignment_request\":{}}}',1)",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        pull_execution(
            app.resource_lookup(),
            &app.auth,
            app.erp.as_ref(),
            app.issue_im_recipient.as_deref(),
            command
        )
        .await
        .unwrap(),
        json!({"success": true, "task": null, "workspace_cleanup_intents": []}),
    );
    let (status, version): (String, i64) = app
        .mysql
        .fetch_one(
            "SELECT status,version FROM loop_item_executions WHERE id=8",
            (),
        )
        .await
        .unwrap();
    assert_eq!((status.as_str(), version), ("queued", 1));
    app.mysql
        .execute("DELETE FROM loop_item_executions WHERE id=8", ())
        .await
        .unwrap();
}

async fn verify_cleanup_intents(app: &AppState) {
    app.mysql.execute(
        "INSERT INTO loop_items (id, resource_type, loop_item_id, status, version, task_user_id, device_id, metadata, due_at, updated_at)
         VALUES ('cleanup-1','workspace_cleanup','issue-4','pending',2,7,'runner',JSON_OBJECT('runtime_task_ids',JSON_ARRAY('task-4')),UTC_TIMESTAMP(6) - INTERVAL 1 HOUR,'2020-01-01'),
                ('cleanup-2','workspace_cleanup','issue-4','cancelled',3,7,'runner',JSON_OBJECT(),NULL,'2020-01-02'),
                ('cleanup-3','workspace_cleanup','issue-4','pending',4,7,'runner',JSON_OBJECT(),UTC_TIMESTAMP(6) + INTERVAL 1 HOUR,'2020-01-03'),
                ('cleanup-4','workspace_cleanup','issue-4','cancelled',5,7,'other-runner',JSON_OBJECT(),NULL,'2020-01-04')",
        (),
    ).await.unwrap();
    assert_eq!(
        pull_due(&app.mysql, 7, "runner").await.unwrap(),
        vec![
            json!({"intent_id":"cleanup-1", "issue_id":"issue-4", "issue_version":2, "action":"release", "runtime_task_ids":["task-4"]}),
            json!({"intent_id":"cleanup-2", "issue_id":"issue-4", "issue_version":3, "action":"retain", "runtime_task_ids":[]}),
        ],
    );
}

async fn seed_pull_schema(mysql: &MysqlService) {
    for sql in [
        "ALTER TABLE users ADD user_name TEXT, ADD password_hash TEXT, ADD email TEXT, ADD git_info TEXT, ADD role TEXT, ADD auth_source TEXT, ADD preferences TEXT, ADD created_at DATETIME, ADD updated_at DATETIME",
        "ALTER TABLE kinds ADD namespace VARCHAR(64) NOT NULL DEFAULT 'default', ADD created_at DATETIME, ADD updated_at DATETIME",
        "ALTER TABLE resource_members ADD entity_display_name TEXT, ADD user_id BIGINT, ADD invited_by_user_id BIGINT, ADD share_link_id BIGINT, ADD reviewed_by_user_id BIGINT, ADD reviewed_at DATETIME, ADD copied_resource_id BIGINT, ADD requested_at DATETIME, ADD created_at DATETIME, ADD updated_at DATETIME",
        "INSERT INTO kinds (id,user_id,name,kind,namespace,is_active,json) VALUES (2002,7,'runner','Device','default',true,JSON_OBJECT('spec',JSON_OBJECT('runtimeInstanceId','runtime')))",
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) VALUES ('Device',2002,'workspace','2001','approved','Developer'),('Device',2002,'project','1001','approved','Developer')",
        "INSERT INTO loop_items (id,resource_type,cloud_project_id,status,created_by_user_id,metadata) VALUES ('101','chat_agent','1001','active',7,JSON_OBJECT('device_id','runner'))",
    ] {
        mysql.execute(sql, ()).await.unwrap();
    }

    let columns: Vec<_> = crate::loop_tasks::loop_repository::EXECUTION_COLUMNS
        .split(',')
        .map(|column| {
            let name = column.trim().split_once(" AS ").unwrap().0;
            let name = name.strip_prefix("loop_item_executions.").unwrap();
            let data_type = match name {
                "id" => "BIGINT PRIMARY KEY",
                "executor_owner_user_id" | "assigner_user_id" | "team_id" | "version" => "BIGINT",
                "priority_weight" => "INTEGER NOT NULL DEFAULT 0",
                "status" => "VARCHAR(24)",
                "execution_environment" => "VARCHAR(16)",
                "queued_at" | "start_requested_at" | "completed_at" | "claimed_at"
                | "heartbeat_at" | "lease_expires_at" => "DATETIME",
                _ => "TEXT",
            };
            format!("{name} {data_type}")
        })
        .collect();
    mysql
        .execute(
            format!(
                "CREATE TABLE loop_item_executions ({}) ENGINE=InnoDB",
                columns.join(",")
            ),
            (),
        )
        .await
        .unwrap();
    mysql.execute(
        "ALTER TABLE loop_item_executions ADD COLUMN dispatch_device_id BIGINT NOT NULL DEFAULT 0,      ADD COLUMN next_dispatch_at DATETIME(6) NOT NULL DEFAULT '1970-01-01 00:00:00',      ADD INDEX idx_exec_dispatch_due (status, execution_environment, next_dispatch_at, id)",
        (),
    ).await.unwrap();
}

async fn seed_candidates(mysql: &MysqlService) {
    for (id, actor, project) in [
        (1, 9, "1001"),
        (2, 7, "1001"),
        (3, 9, "1001"),
        (4, 7, "1001"),
        (5, 8, "1001"),
        (6, 7, "1002"),
    ] {
        let issue = format!("issue-{id}");
        mysql.execute(
            "INSERT INTO loop_items (id,resource_type,cloud_project_id,metadata) VALUES (?,'task',?,JSON_OBJECT('runner_binding',JSON_OBJECT('environment_id',2002)))",
            (issue.as_str(), project),
        ).await.unwrap();
        mysql.execute(
            "INSERT INTO loop_item_executions (id,loop_item_id,cloud_project_id,executor_owner_user_id,assigner_user_id,agent_id,team_id,automation_run_id,execution_environment,execution_device_id,runtime_device_id,runtime_task_id,status,approval_status,execution_payload,error_message,execution_note,version,execution_scope,priority_weight) VALUES (?,?,?,7,?,'101',0,'','local','runner','','','queued','','{}','','',1,'',0)",
            (id, issue, project, actor),
        ).await.unwrap();
    }
    mysql
        .execute(
            "UPDATE loop_items SET metadata=JSON_OBJECT() WHERE id='issue-5'",
            (),
        )
        .await
        .unwrap();
    mysql
        .execute(
            "UPDATE loop_item_executions SET execution_scope='occupied' WHERE id=2",
            (),
        )
        .await
        .unwrap();
    mysql.execute("INSERT INTO loop_item_executions (id,execution_scope,status) VALUES (7,'occupied','running')", ()).await.unwrap();
}
