// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::MysqlService;

pub(super) async fn verify_explicit_device_grants(mysql: &MysqlService) {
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

pub(super) async fn seed_pull_schema(mysql: &MysqlService) {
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

pub(super) async fn seed_candidates(mysql: &MysqlService) {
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

pub(super) async fn seed_cleanup_intents(mysql: &MysqlService) {
    mysql.execute(
        "INSERT INTO loop_items (id, resource_type, loop_item_id, status, version, task_user_id, device_id, metadata, due_at, updated_at)
         VALUES ('cleanup-1','workspace_cleanup','issue-4','pending',2,7,'runner',JSON_OBJECT('runtime_task_ids',JSON_ARRAY('task-4')),UTC_TIMESTAMP(6) - INTERVAL 1 HOUR,'2020-01-01'),
                ('cleanup-2','workspace_cleanup','issue-4','cancelled',3,7,'runner',JSON_OBJECT(),NULL,'2020-01-02'),
                ('cleanup-3','workspace_cleanup','issue-4','pending',4,7,'runner',JSON_OBJECT(),UTC_TIMESTAMP(6) + INTERVAL 1 HOUR,'2020-01-03'),
                ('cleanup-4','workspace_cleanup','issue-4','cancelled',5,7,'other-runner',JSON_OBJECT(),NULL,'2020-01-04')",
        (),
    ).await.unwrap();
}
