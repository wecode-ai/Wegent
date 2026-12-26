// SPDX-License-Identifier: Apache-2.0

use super::super::{mentions::Staged, reply};
use super::*;
use wegent_project_coordination::project_chat_message::MESSAGE_COLUMNS;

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
        mysql.execute("INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,status,runtime_device_id,runtime_task_id,execution_payload,error_message)
            VALUES ('root','1001','lead','running','device','task',?,'')",(intent.to_string(),)).await?;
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
            trigger.thread_root_message_id = "q".into();
            trigger.id += 1;
            let route = ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,7).await?;
            assert!(matches!(route,ReplyRoute::Manager(_)));
            route.enqueued(tx,trigger.id,900).await?;
            assert!(has_progress(tx,run).await?);
            let (Json(root),):(Json<Value>,) = tx.fetch_optional("SELECT metadata FROM project_chat_messages WHERE message_id=?",(key.as_str(),)).await?.unwrap();
            assert!(root["pending_reply"].is_null());
            assert_eq!(root["manager_reply_execution_id"],900);
            assert_eq!(root["manager_answer"],json!({"question_id":bound.id,"dispatch_execution_id":run.id,"thread":"q","execution_id":900,"comment_id":trigger.id}));
            trigger.id += 1;
            assert!(matches!(ReplyRoute::resolve(tx,run,&origin,&bound,&trigger,7).await?,ReplyRoute::Discussion));
            Ok(())
        }).await?;
        Ok(())
    }).await
}
