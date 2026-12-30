// SPDX-License-Identifier: Apache-2.0

use super::super::{mentions::Staged, reply};
use super::*;
use wegent_project_coordination::project_chat_message::MESSAGE_COLUMNS;
use wegent_runtime_execution::{
    device_reconcile::apply_snapshot, runtime_projection::reload_execution,
};

async fn has_progress(tx: &mut impl MysqlTransaction, run: &Execution) -> MysqlResult<bool> {
    let mut args = Vec::new();
    let query =
        wegent_project_coordination::project_execution::progress::output_probe(run, &mut args)
            .unwrap();
    let result: Option<(i64,)> = tx.fetch_optional(query, args).await?;
    Ok(result == Some((run.id,)))
}

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS"]
async fn manager_questions_resume_once_for_a_matching_reply() -> anyhow::Result<()> {
    crate::migrations::mysql_tests::isolated(async |mysql| {
        crate::migrations::mysql_tests::seed_collaboration(mysql).await?;
        let origin = json!({"dispatch_protocol_version":2,"dispatch_role":"manager","dispatch_id":"d","manager_agent_id":"lead"});
        let intent = json!({"origin_context":origin,"runtime_selection":{"executor_kind":"collaboration_group_dispatch"}});
        let key = coordination_key("issue_coordination",&["1001","root","d"]);
        mysql.execute("INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,runtime_device_id,runtime_task_id,execution_payload,error_message)
            VALUES ('root','1001','lead',7,'running','device','task',?,'')",(intent.to_string(),)).await?;
        mysql.execute("INSERT INTO project_chat_messages(message_id,project_id,task_id,sender_type,sender_id,sender_name,message_type,content,metadata,status,runtime_activity_key)
            VALUES (?,'','','','','','coordination','',JSON_OBJECT('project_id','1001','issue_id','root'),'active','root-key'),
            ('q','1001','root','agent','lead','Manager','text','Question',?,'completed','question-key')",
            (key.as_str(),Json(json!({"wait_for_reply":true})))).await?;
        mysql.with_transaction(async |tx| {
            let runs = CommentExecution::for_issue(tx,"1001","root").await?;
            let dispatch = &runs[0];
            let task = "task-manager-initial";
            let who = Identity::decode(&json!({"device_id":"device","task_id":task,"dispatch_id":"d",
                "message_id":"id","turn_id":format!("{task}-initial"),"wait_for_reply":true})).unwrap();
            let mut audience = Staged::default();
            audience.recipients.insert(7);
            audience.recipient_names.insert(7,"Owner".into());
            let mut bound:MessageRow = tx.fetch_optional(format!("SELECT {MESSAGE_COLUMNS} FROM project_chat_messages WHERE message_id='q'"),()).await?.unwrap();
            bound.runtime_task_id = task.into();
            let run = &dispatch.execution;
            assert!(!has_progress(tx,run).await?);
            reply::ask(tx,dispatch,(&who,None),"q","q",bound.id,&audience).await.unwrap();
            assert!(reply::ask(tx,dispatch,(&who,None),"q","q",bound.id,&audience).await.is_err());
            let mut trigger = bound.clone();
            trigger.reply_to_message_id = "q".into();
            assert!(has_progress(tx,run).await?);
            for (thread,id,user) in [("q",bound.id,7),("q",bound.id+1,8),("different",bound.id+2,7)] {
                trigger.thread_root_message_id = thread.into();
                trigger.id = id;
                assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,user).await?, ReplyRoute::Discussion));
            }
            let mut ordinary = bound.clone();
            ordinary.metadata = None;
            ordinary.message_id = "different".into();
            trigger.reply_to_message_id = ordinary.message_id.clone();
            assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&ordinary,&trigger,7).await?,ReplyRoute::Ordinary));
            trigger.reply_to_message_id = "q".into();
            trigger.thread_root_message_id = "q".into();
            trigger.id += 1;
            let route = ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,7).await?;
            let ReplyRoute::Manager(answer) = &route else { panic!("expected manager answer") };
            let mut continuation = origin.clone();
            continuation["manager_question_root_id"] = json!(answer.root);
            continuation["collaboration_dispatch_execution_id"] = json!(run.id);
            continuation["comment_trigger_message_id"] = json!("reply");
            continuation["comment_continue_task_id"] = json!(task);
            let first = seed_attempt(tx, continuation, task).await?;
            route.enqueued(tx,trigger.id,first).await?;
            verify_decision_echo(tx,dispatch,task,first).await?;
            assert!(has_progress(tx,run).await?);
            let (Json(root),):(Json<Value>,) = tx.fetch_optional("SELECT metadata FROM project_chat_messages WHERE message_id=?",(key.as_str(),)).await?.unwrap();
            assert!(root["pending_reply"].is_null());
            assert_eq!(root["manager_reply_execution_id"],first);
            let answer = &root["manager_answer"];
            assert_eq!(answer["execution_id"], first);
            assert_eq!(answer["comment_id"], trigger.id);
            assert_eq!(answer["question"]["execution_id"], run.id);
            assert_eq!(answer["question"]["question_id"], bound.id);
            assert_eq!(answer["question"]["thread"], "q");
            assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,7).await?,ReplyRoute::Discussion));
            trigger.id += 1;
            assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,7).await?,ReplyRoute::Discussion));
            verify_retry(tx, first, run, &key).await?;
            trigger.id -= 1;
            assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,7).await?,ReplyRoute::Discussion));
            trigger.id += 1;
            assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,8).await?,ReplyRoute::Discussion));
            assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,7).await?,ReplyRoute::Manager(_)));
            verify_resumed_question(tx,dispatch,&key,task,&audience).await?;
            Ok(())
        }).await?;
        Ok(())
    }).await
}

async fn seed_attempt(
    tx: &mut impl MysqlTransaction,
    origin: Value,
    task: &str,
) -> MysqlResult<i64> {
    let intent = json!({"schema_version":2,"origin_context":origin,"runtime_selection":{}});
    let id = tx
        .execute(
            "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,
        executor_owner_user_id,assigner_user_id,status,runtime_device_id,runtime_task_id,
        execution_payload,error_message,max_retries,execution_scope,attempt_no)
        VALUES ('root','1001','lead',7,7,'running','device',?,?,'',1,'comment:reply',1)",
            (task, intent.to_string()),
        )
        .await?
        .last_insert_id as i64;
    tx.execute(
        "INSERT INTO project_chat_messages(message_id,project_id,task_id,sender_type,
        sender_id,sender_name,message_type,content,metadata,status,runtime_activity_key,
        trigger_message_id,runtime_task_id)
        VALUES ('answer-card','1001','root','agent','lead','Manager','agent_chunk','',?,
        'streaming','card-key','reply',?)",
        (Json(json!({"execution_id":id})), task),
    )
    .await?;
    Ok(id)
}

async fn verify_retry(
    tx: &mut brz_mysql::MysqlTransactionService,
    first: i64,
    run: &Execution,
    key: &str,
) -> MysqlResult<()> {
    let activity = &crate::socketio::runtime_projection::ProjectActivities;
    let row = reload_execution(tx, first).await?.unwrap();
    let effects = apply_snapshot(tx, activity, &row, "failed", false, None)
        .await?
        .unwrap();
    let retry = effects.matched.unwrap();
    assert!(retry.id > first);
    assert_eq!(retry.status_or_empty(), "queued");
    assert_eq!(retry.runtime_task_id, row.runtime_task_id);
    assert_eq!(effects.messages[0].status, "pending");
    let (Json(root),): (Json<Value>,) = tx
        .fetch_one(
            "SELECT metadata FROM project_chat_messages WHERE message_id=?",
            (key,),
        )
        .await?;
    assert_eq!(root["manager_reply_execution_id"], retry.id);
    assert_eq!(root["manager_answer"]["execution_id"], retry.id);
    assert_eq!(root["manager_answer"]["question"]["recipients"], json!([7]));
    row.restore_manager_question(tx).await?;
    assert!(has_progress(tx, run).await?);
    tx.execute(
        "UPDATE loop_item_executions SET status='running',runtime_device_id='device' WHERE id=?",
        (retry.id,),
    )
    .await?;
    let attempt = reload_execution(tx, retry.id).await?.unwrap();
    let effects = apply_snapshot(tx, activity, &attempt, "failed", false, None)
        .await?
        .unwrap();
    assert_eq!(effects.matched.unwrap().status_or_empty(), "failed");
    let (Json(root),): (Json<Value>,) = tx
        .fetch_one(
            "SELECT metadata FROM project_chat_messages WHERE message_id=?",
            (key,),
        )
        .await?;
    assert!(root["manager_answer"].is_null() && root["manager_reply_execution_id"].is_null());
    assert_eq!(root["pending_reply"]["recipient_names"]["7"], "Owner");
    assert!(has_progress(tx, run).await?);
    Ok(())
}

async fn verify_resumed_question(
    tx: &mut impl MysqlTransaction,
    dispatch: &CommentExecution,
    key: &str,
    task: &str,
    audience: &Staged,
) -> MysqlResult<()> {
    // Model a new batch on the same manager session after the previous discussion.
    tx.execute(
        "UPDATE project_chat_messages SET metadata=JSON_SET(
         JSON_REMOVE(metadata,'$.pending_reply'),'$.last_batch','batch') WHERE message_id=?",
        (key,),
    )
    .await?;
    tx.execute(
        "INSERT INTO project_chat_messages(message_id,project_id,task_id,agent_id,runtime_task_id,
         message_type,content,metadata,status,runtime_activity_key) VALUES
         ('batch','1001','root','lead','','text','',JSON_OBJECT('activity_type','manager_assignment',
         'dispatch_id','d','coordination_round_id','2'),'completed','batch-key'),
         (?,'1001','root','lead',?,'agent_chunk','',JSON_OBJECT('activity_type','manager_execution'),
         'streaming','resume-key')",
        (manager_resume_id("d","2"),task),
    ).await?;
    let question = |round| {
        Identity::decode(&json!({
            "device_id":"device","task_id":task,"dispatch_id":"d","message_id":"next",
            "turn_id":manager_round_turn("d",round),"wait_for_reply":true
        }))
        .unwrap()
    };
    let old = question("1");
    let stale = reply::ask(tx, dispatch, (&old, None), "old", "old", 10, audience).await;
    assert!(
        matches!(&stale, Err(WriteError::Request(err)) if err.status().as_u16() == 409),
        "{stale:?}"
    );
    let current = question("2");
    let (root_id,): (i64,) = tx
        .fetch_one(
            "SELECT id FROM project_chat_messages WHERE message_id=?",
            (key,),
        )
        .await?;
    let verified = |round: &str, waiting| super::super::authority::VerifiedAnswer {
        root: root_id,
        waiting,
        resumed_round: Some(round.to_owned()),
    };
    for (who, round, waiting) in [(&old, "1", false), (&current, "2", true)] {
        let result = reply::ask(
            tx,
            dispatch,
            (who, Some(verified(round, waiting))),
            "blocked",
            "blocked",
            11,
            audience,
        )
        .await;
        assert!(matches!(result,Err(WriteError::Request(err)) if err.status().as_u16()==409));
    }
    reply::ask(tx, dispatch, (&current, None), "next", "next", 11, audience)
        .await
        .unwrap();
    let (Json(root),): (Json<Value>,) = tx
        .fetch_one(
            "SELECT metadata FROM project_chat_messages WHERE message_id=?",
            (key,),
        )
        .await?;
    assert_eq!(root["pending_reply"]["thread"], "next");
    tx.execute("UPDATE project_chat_messages SET metadata=JSON_REMOVE(metadata,'$.pending_reply') WHERE id=?",(root_id,)).await?;
    reply::ask(
        tx,
        dispatch,
        (&current, Some(verified("2", false))),
        "follow",
        "follow",
        12,
        audience,
    )
    .await
    .unwrap();
    let (Json(follow_up),): (Json<Value>,) = tx
        .fetch_one(
            "SELECT metadata FROM project_chat_messages WHERE id=?",
            (root_id,),
        )
        .await?;
    assert_eq!(follow_up["pending_reply"]["thread"], "follow");
    assert_eq!(
        root["pending_reply"]["turn_id"],
        manager_round_turn("d", "2")
    );
    Ok(())
}

async fn verify_decision_echo(
    tx: &mut impl MysqlTransaction,
    dispatch: &CommentExecution,
    task: &str,
    execution: i64,
) -> MysqlResult<()> {
    use super::super::{CommentBody, author::Author, publication::Publication};
    use crate::project_activity_comments::automation::ReplyContext;
    use wegent_project_coordination::project_group_access::manager_reply_decision_id;
    let id = manager_reply_decision_id("1001", "root", "d", execution, "final_decision");
    let row = tx.execute(
        "INSERT INTO project_chat_messages(message_id,project_id,task_id,sender_type,sender_id,
         sender_name,agent_id,message_type,content,metadata,status,runtime_activity_key,runtime_task_id)
         VALUES (?,'1001','root','agent','lead','Manager','lead','text','QA passed',
         JSON_OBJECT('activity_type','manager_status_comment','dispatch_id','d'),'completed','status-key',?)",
        (id,task),
    ).await?.last_insert_id as i64;
    let identity = Identity::decode(
        &json!({"device_id":"device","task_id":task,"dispatch_id":"d",
        "message_id":"output","trigger_comment_id":"reply","execution_trigger_comment_id":"reply"}),
    )
    .unwrap();
    let author = Author {
        id: "lead".into(),
        name: "Manager".into(),
        activity: None,
        execution: None,
    };
    let body = CommentBody::prepare("QA passed", false).unwrap();
    let publication = Publication {
        dispatch,
        identity: &identity,
        author: &author,
        scope: "project_chat_messages.project_id='1001' AND project_chat_messages.task_id='root'",
        body: &body,
        mentions: &[],
        target: Some("reply"),
    };
    let reply = ReplyContext {
        message_id: "reply".into(),
        ..Default::default()
    };
    let runs = CommentExecution::for_issue(tx, "1001", "root").await?;
    let (_, verified) = publication.mirror(tx, &runs).await.unwrap();
    assert_eq!(verified, Some(execution));
    let key = publication.key("output");
    for other in [None, Some(execution + 1)] {
        assert_eq!(
            publication.previous(tx, &key, &reply, other).await.unwrap(),
            None
        );
    }
    // Both delivery and replay must resolve to the original decision row.
    for _ in 0..2 {
        assert_eq!(
            publication
                .previous(tx, &key, &reply, verified)
                .await
                .unwrap(),
            Some(row)
        );
    }
    Ok(())
}
