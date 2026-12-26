// SPDX-License-Identifier: Apache-2.0

//! Viewer-specific authorship and privacy for stored Issue comments.

use brz_mysql::MysqlExecutor;
use brz_mysql::MysqlResult;
use serde_json::{Value, json};
use wegent_identity::auth::UserRow;
use wegent_project_coordination::project_chat_message::{
    MessageRow, message_view, private_execution_message, shared_metadata,
};

use super::read_repository::{PageIdentities, author_names, page_identities};

pub(super) struct CommentViews<'a> {
    viewer: i64,
    viewer_name: &'a str,
}

impl<'a> CommentViews<'a> {
    pub(super) fn new(viewer: &'a UserRow) -> Self {
        Self {
            viewer: i64::from(viewer.id),
            viewer_name: &viewer.user_name,
        }
    }

    pub(super) async fn convert_page(
        &self,
        query: &mut impl MysqlExecutor,
        project: &str,
        task: &str,
        rows: &[MessageRow],
    ) -> MysqlResult<Vec<Value>> {
        let identities = page_identities(query, project, task, rows).await?;
        let mut ids = std::collections::BTreeSet::new();
        let mut views = Vec::with_capacity(rows.len());
        for row in rows {
            let (view, actor) = self.convert(&identities, row);
            if let Some(id) = actor.filter(|id| *id != self.viewer) {
                ids.insert(id);
            }
            views.push((view, actor));
        }
        let names = author_names(query, ids).await?;
        Ok(views
            .into_iter()
            .map(|(mut view, actor)| {
                if let Some(id) = actor {
                    let name = if id == self.viewer {
                        Some(self.viewer_name)
                    } else {
                        names.get(&id).map(String::as_str)
                    };
                    view["actorUserId"] = json!(id.to_string());
                    view["actorDisplayName"] = json!(name.filter(|n| !n.is_empty()));
                }
                view
            })
            .collect())
    }

    fn convert(&self, identities: &PageIdentities, row: &MessageRow) -> (Value, Option<i64>) {
        let meta = row.metadata();
        let mut view = message_view(row);
        let agent = identities.agents.get(&row.agent_id);
        let trigger = identities.triggers.get(&row.trigger_message_id).copied();
        let (actor, owner) = if row.sender_type == "user" {
            let id = row.sender_id.parse().ok();
            (id, id)
        } else if let Some(id) = stand_in(&meta) {
            (Some(id), Some(id))
        } else {
            // Triggering users own attribution. A known agent controls runtime
            // access even if its creator is missing.
            (
                trigger.or_else(|| agent.and_then(|a| a.creator)),
                agent.map_or(trigger, |a| a.creator),
            )
        };
        let actor = actor.filter(|_| view["generationSource"] != "system");
        if owner == Some(self.viewer) {
            row.restore_private_sender(self.viewer, &mut view);
            if !view["traceRef"].is_null() {
                view["traceState"] = json!("available");
            }
        } else {
            let shared_runtime = row.sender_type == "agent"
                && meta.get("stand_in").is_none()
                && agent.is_some_and(|agent| {
                    agent
                        .metadata
                        .as_ref()
                        .is_none_or(|value| value.0["visibility"] != "private")
                });
            view["metadata"] = json!(shared_metadata(&meta, shared_runtime));
            if private_execution_message(&row.message_type, &meta) {
                view["content"] = json!("");
                if row.message_type == "text" {
                    view["type"] = json!("agent_chunk");
                }
            }
            if !shared_runtime {
                view["runtimeAddress"] = Value::Null;
                view["traceState"] = json!(if view["traceRef"].is_null() {
                    "history-unavailable"
                } else {
                    "restricted"
                });
            }
        }
        (view, actor)
    }
}

// The author prefers the triggering user. Runtime access is checked separately
// against the agent owner, even when both lookups refer to the same agent.
fn stand_in(meta: &Value) -> Option<i64> {
    meta["stand_in"]["user_id"].as_i64().filter(|id| *id > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    fn fixture() -> (UserRow, MessageRow) {
        let viewer = UserRow {
            id: 1,
            user_name: "viewer".into(),
            users_password_hash: String::new(),
            email: None,
            git_info: brz_mysql::Json(brz_json::OpaqueJson::from_serializable(())),
            is_active: 1,
            role: "user".into(),
            auth_source: "password".into(),
            preferences: String::new(),
            created_at: Default::default(),
            updated_at: Default::default(),
        };

        let comment = MessageRow {
            id: 1,
            message_id: "comment".into(),
            client_message_id: String::new(),
            project_id: "10".into(),
            task_id: "issue".into(),
            sender_type: "user".into(),
            sender_id: "2".into(),
            sender_name: "author".into(),
            message_type: "text".into(),
            content: "comment body".into(),
            metadata: None,
            trigger_message_id: String::new(),
            reply_to_message_id: String::new(),
            thread_root_message_id: String::new(),
            agent_id: String::new(),
            runtime_device_id: String::new(),
            runtime_task_id: String::new(),
            status: "sent".into(),
            created_at: Default::default(),
            updated_at: Default::default(),
        };
        (viewer, comment)
    }

    #[tokio::test]
    #[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS"]
    async fn attribution_does_not_grant_private_agent_runtime_access() -> anyhow::Result<()> {
        crate::migrations::mysql_tests::isolated(async |mut mysql| {
            mysql.execute("CREATE TABLE users(id INT PRIMARY KEY, user_name VARCHAR(32))", ()).await?;
            mysql.execute("INSERT INTO users VALUES (2,'creator')", ()).await?;
            mysql.execute("CREATE TABLE project_chat_messages(project_id VARCHAR(30), task_id VARCHAR(30), sender_type VARCHAR(20), message_id VARCHAR(30), sender_id VARCHAR(30))", ()).await?;
            mysql.execute("INSERT INTO project_chat_messages VALUES ('10','issue','user','first','1'),('10','other','user','second','1')", ()).await?;
            mysql.execute("CREATE TABLE loop_items(id VARCHAR(30), cloud_project_id VARCHAR(30), resource_type VARCHAR(30), created_by_user_id BIGINT, metadata JSON)", ()).await?;
            mysql.execute("INSERT INTO loop_items VALUES ('42','10','chat_agent',2,JSON_OBJECT('visibility','private'))", ()).await?;
            let (viewer, mut comment) = fixture();
            comment.sender_type = "agent".into();
            comment.agent_id = "42".into();
            comment.runtime_task_id = "job".into();
            comment.runtime_device_id = "device".into();
            comment.trigger_message_id = "first".into();
            let mut other = comment.clone();
            other.trigger_message_id = "second".into();
            let page = CommentViews::new(&viewer).convert_page(&mut mysql, "10","issue", &[comment,other]).await?;
            assert_eq!(page[0]["actorDisplayName"], "viewer");
            assert_eq!(page[0]["traceState"], "restricted");
            assert_eq!(page[1]["actorDisplayName"], "creator");
            Ok(())
        }).await
    }

    #[tokio::test]
    async fn page_batches_unique_authors_triggers_and_agents_and_reuses_viewer() {
        let (viewer, mut comment) = fixture();
        let views = CommentViews::new(&viewer);
        let capture = KindQueryCapture::default();
        let mut query = &capture;
        let mut rows = vec![comment.clone(), comment.clone()];
        comment.sender_id = "1".into();
        rows.push(comment.clone());
        comment.sender_type = "agent".into();
        comment.agent_id = "42".into();
        comment.trigger_message_id = "missing".into();
        rows.extend([comment.clone(), comment]);
        let page = views
            .convert_page(&mut query, "10", "issue", &rows)
            .await
            .unwrap();
        assert_eq!(page[0]["actorUserId"], "2");
        assert_eq!(page[0]["actorDisplayName"], Value::Null);
        assert_eq!(page[2]["actorDisplayName"], "viewer");
        let queries = capture.queries();
        assert_eq!(queries.len(), 3);
        assert!(queries[0].sql.contains("task_id = 'issue'"));
        assert!(queries[1].sql.contains("cloud_project_id = '10'"));
        assert!(queries[2].sql.ends_with("FROM users WHERE id IN (2)"));
    }
}
