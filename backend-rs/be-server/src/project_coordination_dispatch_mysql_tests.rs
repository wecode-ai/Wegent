//! Actual transaction/queue persistence; resource admission is covered separately.
use super::*;
use crate::project_coordination::mysql_tests::selects;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use wegent_project_coordination::project_group_access::authorize_on;

async fn issue(mysql: &MysqlService, id: &str) -> store::Node {
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,title,status,metadata,version,created_by_user_id) VALUES (?,'task','1001','Shared work','inbox',JSON_OBJECT(),1,7)",(id,)).await.unwrap();
    store::get(mysql, "task", id).await.unwrap().unwrap()
}

fn assignment(mut issue: store::Node, context: &Value) -> groups::GroupAssignment {
    let group = json!({"id":"101","name":"Team","version":1,"leader":{"kind":"agent","id":"leader"},"members":[]});
    issue.metadata.0["collaboration_group"] = json!({"id":"101","name":"Team"});
    issue.metadata.0["collaboration_group_assignment_key"] = json!("assignment-key");
    let admission = queue::Admission {
        owner: 7,
        assigner: 7,
        agent_id: String::new(),
        team_id: 0,
        environment: "local".into(),
        device_id: "project-runner".into(),
        context: json!({"project_coordination":context,"collaboration_group":group,"dispatch_role":"manager"}),
        runtime_selection: json!({"executor_kind":"collaboration_group_dispatch"}),
        config: json!({}),
        requires_approval: false,
        waiting_runtime: false,
    };
    groups::GroupAssignment {
        automation: Value::Null,
        issue,
        group,
        key: "assignment-key".into(),
        actor: 7,
        admission: Some(admission),
    }
}

async fn transact(
    mysql: &MysqlService,
    project: &store::Node,
    plan: &groups::GroupAssignment,
    context: &Value,
    command: &str,
    digest: &str,
) -> Result<CommandResult, FastApiError> {
    let scope = command_scope(&project.id, "101", command).unwrap();
    commit_command(mysql, project, plan, context, &scope, digest, command).await
}

async fn count(mysql: &MysqlService) -> i64 {
    let row: brz_mysql::MysqlRow = mysql
        .fetch_one("SELECT COUNT(*) AS count FROM loop_item_executions", ())
        .await
        .unwrap();
    row.get_required("count").unwrap()
}

async fn verify_profile_batch(mysql: &MysqlService, plan: &groups::GroupAssignment) {
    use wegent_project_coordination::project_profile::GroupProfiles;

    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,metadata,created_by_user_id,version)
        VALUES ('helper','chat_agent','1001','active',JSON_OBJECT('authorization_version',2),7,1)", ()).await.unwrap();
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role)
        VALUES ('Workspace',2001,'project_agent','helper','approved','Developer')", ()).await.unwrap();
    let mut group = plan.group.clone();
    let mut input = plan.admission.clone().unwrap();
    input.context["dispatch_role"] = json!("member");
    let mut costs = Vec::new();
    for count in [1, 2] {
        let before = selects(mysql).await;
        let batch = GroupProfiles::prepare(mysql, &plan.issue, &group, 7)
            .await
            .unwrap();
        assert_eq!(batch.members().len(), count);
        for member in batch.members() {
            let agent = member.agent();
            input.agent_id.clone_from(&agent.id);
            let request = batch.build(1, &input).await.unwrap();
            assert_eq!(request["cloudProjectId"], "1001");
        }
        costs.push(selects(mysql).await - before);
        group["members"] = json!([{"kind":"agent","id":"helper"},{"kind":"agent","id":"leader"}]);
    }
    assert_eq!(costs, [5, 5]);
    mysql.execute("UPDATE resource_members SET status='rejected'
        WHERE resource_type='Workspace' AND resource_id=2001 AND entity_type='project_agent' AND entity_id='helper'", ()).await.unwrap();
    let denied = GroupProfiles::prepare(mysql, &plan.issue, &group, 7)
        .await
        .err()
        .unwrap();
    assert!(denied.to_string().contains("authorization is revoked"));
}

async fn verify_team_batch(mysql: &MysqlService, issue: &store::Node) {
    use wegent_project_coordination::project_profile::GroupProfiles;

    mysql.execute("CREATE TABLE namespace (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE, is_active BOOL)", ()).await.unwrap();
    mysql
        .execute(
            "INSERT INTO kinds (id,user_id,name,kind,is_active,json) VALUES
        (2010,7,'Shared','Team',true,JSON_OBJECT()), (2011,7,'Scoped','Team',true,JSON_OBJECT())",
            (),
        )
        .await
        .unwrap();
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,metadata,created_by_user_id) VALUES
        ('agent-a','chat_agent','1001','active',JSON_OBJECT('wegent_team_id',2010,'authorization_version',1),7),
        ('agent-b','chat_agent','1001','active',JSON_OBJECT('wegent_team_id',2010,'visibility','private'),8),
        ('agent-c','chat_agent','1001','active',JSON_OBJECT('wegent_team_id',2011,'authorization_version',3),7)", ()).await.unwrap();
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) VALUES
        ('Team',2010,'workspace','2001','approved','Developer'), ('Team',2011,'project','1001','approved','Developer'),
        ('Team',2011,'workspace','2001','approved','Developer')", ()).await.unwrap();
    let mut group = json!({"leader":{"kind":"agent","id":2010},"members":[]});
    for count in [1, 2] {
        let before = selects(mysql).await;
        let batch = GroupProfiles::prepare(mysql, issue, &group, 7)
            .await
            .unwrap();
        assert_eq!(batch.members().len(), count);
        let first = batch.members().next().unwrap();
        assert_eq!(first.agent().id, "agent-a");
        assert_eq!(first.team().unwrap().id, 2010);
        assert!(first.aliases().contains("2010"));
        assert_eq!(selects(mysql).await - before, 6);
        group["members"] = json!([{"kind":"agent","id":2011},{"kind":"agent","id":"agent-a"}]);
    }
    // A workspace grant can never replace a revoked project-only grant.
    mysql
        .execute(
            "UPDATE resource_members SET status='pending' WHERE resource_type='Team'
        AND resource_id=2011 AND entity_type='project'",
            (),
        )
        .await
        .unwrap();
    let revoked = GroupProfiles::prepare(mysql, issue, &group, 7)
        .await
        .err()
        .unwrap();
    assert!(revoked.to_string().contains("authorization is revoked"));

    // With no workspace grant, only an unversioned binding created by the
    // Team owner can authorize this legacy Team. The selected alias stays put.
    group["members"] = json!([]);
    mysql
        .execute(
            "DELETE FROM resource_members WHERE resource_type='Team' AND resource_id=2010
        AND entity_type='workspace' AND entity_id='2001'",
            (),
        )
        .await
        .unwrap();
    let denied = GroupProfiles::prepare(mysql, issue, &group, 7)
        .await
        .err()
        .unwrap();
    assert!(denied.to_string().contains("authorization is revoked"));
    mysql
        .execute(
            "UPDATE loop_items SET created_by_user_id=7 WHERE id='agent-b'",
            (),
        )
        .await
        .unwrap();
    let before = selects(mysql).await;
    let authorized = GroupProfiles::prepare(mysql, issue, &group, 7)
        .await
        .unwrap();
    assert_eq!(authorized.members().next().unwrap().agent().id, "agent-a");
    assert_eq!(selects(mysql).await - before, 7);
}

pub(crate) async fn verify_dispatch_transactions(mysql: &MysqlService) {
    mysql
        .execute(
            "ALTER TABLE loop_items ADD CONSTRAINT fk_loop_items_assignee_team_id_kinds \
             FOREIGN KEY (assignee_team_id) REFERENCES kinds(id) ON DELETE SET NULL",
            (),
        )
        .await
        .unwrap();
    mysql
        .execute(crate::app_test_support::PROJECT_CHAT_MESSAGES_DDL, ())
        .await
        .unwrap();
    mysql.execute("CREATE TABLE loop_item_executions (id BIGINT AUTO_INCREMENT PRIMARY KEY,loop_item_id VARCHAR(64),cloud_project_id VARCHAR(64),executor_owner_user_id BIGINT,agent_id VARCHAR(64),team_id BIGINT,automation_run_id VARCHAR(64),execution_environment VARCHAR(30),execution_device_id VARCHAR(128),assigner_user_id BIGINT,status VARCHAR(30),priority_weight BIGINT,queued_at DATETIME(6),attempt_no BIGINT,previous_execution_id BIGINT,execution_scope VARCHAR(255),execution_note TEXT,approval_status VARCHAR(30),execution_payload TEXT,error_message TEXT,max_retries BIGINT,observed_state VARCHAR(30),sync_state VARCHAR(30),runtime_task_id VARCHAR(128),updated_at DATETIME(6),INDEX idx_exec_scope_status(execution_scope,status)) ENGINE=InnoDB",()).await.unwrap();
    mysql
        .execute(
            "ALTER TABLE kinds ADD COLUMN namespace VARCHAR(100) DEFAULT 'default',ADD COLUMN created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),ADD COLUMN updated_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)",
            (),
        )
        .await
        .unwrap();
    mysql.execute("INSERT INTO kinds (id,user_id,name,kind,is_active,json,namespace) VALUES (101,7,'Team','CollaborationGroup',true,JSON_OBJECT('status',JSON_OBJECT('version',1),'spec',JSON_OBJECT('leader',JSON_OBJECT('kind','agent','id','leader'),'members',JSON_ARRAY())),'projects/1001')",()).await.unwrap();
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) VALUES ('CollaborationGroup',101,'project','1001','approved','Developer'),('Workspace',2001,'project_agent','leader','approved','Developer'),('Device',41,'workspace','2001','approved','Developer'),('Device',41,'project','1001','approved','Developer')",()).await.unwrap();
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,metadata,created_by_user_id,version) VALUES ('leader','chat_agent','1001','active',JSON_OBJECT('authorization_version',2,'visibility','creator_admin'),7,1)",()).await.unwrap();
    for (id, name) in [(40, "device"), (41, "project-runner")] {
        mysql.execute("INSERT INTO kinds (id,user_id,name,kind,is_active,json,namespace) VALUES (?,7,?,'Device',true,?,'default')",(id,name,Json(json!({"spec":{"deviceType":"local","deviceId":name}})))).await.unwrap();
    }
    let enabled = persist_binding(
        mysql,
        None,
        7,
        "1001",
        "101",
        "device",
        &json!({"enabled":true,"expectedGeneration":null}),
    )
    .await
    .unwrap();
    let project = store::get(mysql, "project", "1001").await.unwrap().unwrap();
    let mut context = json!({"projectId":"1001","groupId":"101","userId":7,"deviceId":"device","generation":enabled["binding"]["generation"],"groupVersion":1,"inputDigest":"digest"});

    {
        use wegent_project_execution::binding::require_claimed_device_on;
        let mut query = mysql;
        let record = require_execution_binding_on(
            &mut query,
            &project.id,
            7,
            &json!({"project_coordination":context}),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(record, 40);
        require_claimed_device_on(&mut query, &project, 7, &context, record)
            .await
            .unwrap();
        assert!(
            require_claimed_device_on(&mut query, &project, 7, &context, 41)
                .await
                .is_err()
        );
        mysql
            .execute("UPDATE kinds SET is_active=false WHERE id=40", ())
            .await
            .unwrap();
        assert!(
            require_claimed_device_on(&mut query, &project, 7, &context, record)
                .await
                .is_err()
        );
        mysql
            .execute("UPDATE kinds SET is_active=true WHERE id=40", ())
            .await
            .unwrap();
    }
    let resource_plan = assignment(issue(mysql, "ISSUE-RESOURCES").await, &context);
    verify_profile_batch(mysql, &resource_plan).await;
    verify_team_batch(mysql, &resource_plan.issue).await;
    mysql
        .with_transaction(async |tx| {
            let mut query = &mut *tx;
            let group =
                groups::authorize_snapshot_on(&mut query, &project.id, &resource_plan.group, 7)
                    .await;
            assert!(group.is_ok(), "Group authorization baseline: {group:?}");
            let binding = require_execution_binding_on(
                &mut query,
                &project.id,
                7,
                &json!({"project_coordination":context}),
            )
            .await;
            assert!(
                binding.is_ok(),
                "Binding authorization baseline: {binding:?}"
            );
            let mut plan = resource_plan.admission.as_ref().unwrap().clone();
            let device = queue::prepare_on(&mut query, &resource_plan.issue, &mut plan).await;
            assert!(device.is_ok(), "Runner authorization baseline: {device:?}");
            Ok(())
        })
        .await
        .unwrap();
    // The group definition stays unchanged when its leader loses project access.
    mysql
        .with_transaction(async |tx| {
            let mut query = &mut *tx;
            authorize_on(&mut query, &project.id, "101", 7).await.unwrap();
            tx.execute("UPDATE loop_items SET status='inactive' WHERE id='leader' AND cloud_project_id='1001'", ()).await?;
            let mut query = &mut *tx;
            assert!(authorize_on(&mut query, &project.id, "101", 7).await.is_err());
            tx.execute("UPDATE loop_items SET status='active' WHERE id='leader' AND cloud_project_id='1001'", ()).await?;

            // A workspace Developer can participate through inheritance, but a Viewer cannot.
            let mut query = &mut *tx;
            query.execute(
                "UPDATE kinds SET json=JSON_SET(json, '$.spec.members', \
                 JSON_ARRAY(JSON_OBJECT('kind','human','id',8))) WHERE id=101",
                (),
            ).await?;
            authorize_on(&mut query, &project.id, "101", 7).await.unwrap();
            query.execute("UPDATE kinds SET json=JSON_SET(json, '$.spec.members[0].id', 9) WHERE id=101", ()).await?;
            let error = authorize_on(&mut query, &project.id, "101", 7).await.unwrap_err();
            assert_eq!(error.to_string(), "Collaboration group participant cannot execute");
            query.execute("UPDATE kinds SET json=JSON_SET(json, '$.spec.members', JSON_ARRAY()) WHERE id=101", ()).await?;
            Ok(())
        })
        .await
        .unwrap();

    for statement in [
        "UPDATE resource_members SET status='rejected' WHERE resource_type='CollaborationGroup' AND resource_id=101",
        "UPDATE resource_members SET status='rejected' WHERE resource_type='Device' AND resource_id=41 AND entity_type='project'",
        "UPDATE kinds SET is_active=false WHERE id=40",
    ] {
        mysql.execute(statement, ()).await.unwrap();
        assert_eq!(
            transact(
                mysql,
                &project,
                &resource_plan,
                &context,
                "resources",
                "digest"
            )
            .await
            .unwrap_err()
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            store::get(mysql, "task", "ISSUE-RESOURCES")
                .await
                .unwrap()
                .unwrap()
                .version,
            1
        );
        assert_eq!(count(mysql).await, 0);
        mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_type IN ('CollaborationGroup','Device')",()).await.unwrap();
        mysql
            .execute("UPDATE kinds SET is_active=true WHERE id=40", ())
            .await
            .unwrap();
    }

    let changed_group = assignment(issue(mysql, "ISSUE-GROUP").await, &context);
    mysql
        .execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.status.version',2) WHERE id=101",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        transact(
            mysql,
            &project,
            &changed_group,
            &context,
            "group-changed",
            "digest"
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        store::get(mysql, "task", "ISSUE-GROUP")
            .await
            .unwrap()
            .unwrap()
            .version,
        1
    );
    assert_eq!(count(mysql).await, 0);
    mysql
        .execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.status.version',1) WHERE id=101",
            (),
        )
        .await
        .unwrap();

    let changed_issue = assignment(issue(mysql, "ISSUE-EDIT").await, &context);
    mysql.execute("UPDATE loop_items SET description='Concurrent human edit',version=2 WHERE id='ISSUE-EDIT'",()).await.unwrap();
    assert_eq!(
        transact(
            mysql,
            &project,
            &changed_issue,
            &context,
            "issue-changed",
            "digest"
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::CONFLICT
    );
    let current = store::get(mysql, "task", "ISSUE-EDIT")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.description, "Concurrent human edit");
    assert_eq!(current.status, "inbox");
    assert_eq!(count(mysql).await, 0);

    let rollback = assignment(issue(mysql, "ISSUE-ROLLBACK").await, &context);
    mysql.execute("ALTER TABLE loop_item_executions ADD CONSTRAINT reject_command CHECK(execution_scope <> 'coordination:1001:101:rollback')",()).await.unwrap();
    assert_eq!(
        transact(mysql, &project, &rollback, &context, "rollback", "digest")
            .await
            .unwrap_err()
            .status(),
        StatusCode::INTERNAL_SERVER_ERROR
    );
    mysql
        .execute(
            "ALTER TABLE loop_item_executions DROP CHECK reject_command",
            (),
        )
        .await
        .unwrap();
    let current = store::get(mysql, "task", "ISSUE-ROLLBACK")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.version, 1);
    assert_eq!(current.status, "inbox");
    assert!(current.metadata.0["collaboration_group"].is_null());
    assert_eq!(count(mysql).await, 0);

    let mut plan = assignment(issue(mysql, "ISSUE-ACCEPT").await, &context);
    plan.admission.as_mut().unwrap().requires_approval = true;
    let (a, b) = tokio::join!(
        transact(mysql, &project, &plan, &context, "accept", "digest"),
        transact(mysql, &project, &plan, &context, "accept", "digest")
    );
    let first = a.unwrap();
    let racing_result = b.unwrap();
    assert_ne!(first.newly_admitted, racing_result.newly_admitted);
    assert_eq!(first.response, racing_result.response);
    assert_eq!(first.response["execution"]["status"], "pending_approval");
    assert_eq!(count(mysql).await, 1);
    let row = store::get(mysql, "task", "ISSUE-ACCEPT")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.version, 2);
    assert_eq!(row.metadata.0["read_revisions"]["7"], 2);
    assert_eq!(row.metadata.0["collaboration_group"]["id"], "101");
    let stored_assignee: brz_mysql::MysqlRow = mysql
        .fetch_one(
            "SELECT assignee_team_id IS NULL AS team_cleared FROM loop_items WHERE id='ISSUE-ACCEPT'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        stored_assignee.get_required::<i64>("team_cleared").unwrap(),
        1
    );
    let receipt: brz_mysql::MysqlRow = mysql
        .fetch_one(
            "SELECT automation_run_id,assigner_user_id,executor_owner_user_id,execution_payload
             FROM loop_item_executions",
            (),
        )
        .await
        .unwrap();
    let payload: Value =
        serde_json::from_str(&receipt.get_required::<String>("execution_payload").unwrap())
            .unwrap();
    assert_eq!(payload["dispatch_request"]["kind"], "collaboration_group");
    assert_eq!(payload["origin_context"]["project_coordination"], context);
    assert_eq!(
        receipt.get_required::<String>("automation_run_id").unwrap(),
        ""
    );
    assert_eq!(receipt.get_required::<i64>("assigner_user_id").unwrap(), 7);
    assert_eq!(
        receipt
            .get_required::<i64>("executor_owner_user_id")
            .unwrap(),
        7
    );
    assert_eq!(
        transact(mysql, &project, &plan, &context, "accept", "changed-input")
            .await
            .unwrap_err()
            .status(),
        StatusCode::CONFLICT
    );

    persist_binding(
        mysql,
        None,
        7,
        "1001",
        "101",
        "device",
        &json!({"enabled":false,"expectedGeneration":enabled["binding"]["generation"]}),
    )
    .await
    .unwrap();
    let replay = transact(mysql, &project, &plan, &context, "accept", "digest")
        .await
        .unwrap();
    assert!(!replay.newly_admitted);
    assert_eq!(replay.response, first.response);
    let next = assignment(issue(mysql, "ISSUE-AFTER-STOP").await, &context);
    assert_eq!(
        transact(mysql, &project, &next, &context, "old-generation", "digest")
            .await
            .unwrap_err()
            .status(),
        StatusCode::CONFLICT
    );
    context["generation"] = json!("unissued-generation");
    assert_eq!(
        transact(
            mysql,
            &project,
            &next,
            &context,
            "forged-generation",
            "digest"
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(count(mysql).await, 1);
}
