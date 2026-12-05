//! Mention notifications are hints; the persisted comment and live project grant authorize intake.
use super::stand_in::settings_error;
use super::*;
use crate::task_runtime::personal_stand_in::IssueIntakeTrigger;

#[cfg(test)]
#[path = "stand_in_issue_collection_tests.rs"]
mod collection_tests;

pub(super) struct IssueInbox {
    pub(super) connection: ConnectionConfig,
    pub(super) user: i64,
    pub(super) cursor: i64,
    source: Value,
}

impl RuntimeWorkRpcHandler {
    pub(super) fn issue_inbox_candidates(&self, settings: &[Value], user: i64) -> Vec<Value> {
        settings
            .iter()
            .filter(|settings| {
                settings["userId"] == user && settings["lifecycle"]["status"].is_null()
            })
            .flat_map(crate::task_runtime::personal_stand_in::stand_in_identities)
            .filter(|role| {
                let role_id = role["id"].as_str().unwrap_or_default();
                role["enabled"] == true
                    && role["collaboration"]["enabled"] == true
                    && super::personal_stand_in::role_has_automatic_collaboration(role)
                    && (self.stand_in_role_runs_here(role)
                        || (role_id != "@primary"
                            && self.has_local_cloud_stand_in_issue_task(Some(user), role_id, None)))
            })
            .collect()
    }

    pub(super) fn issue_inbox(
        &self,
        store: &LocalTaskStore,
        connection: ConnectionConfig,
        user: i64,
        candidates: &[Value],
        account: Option<&Value>,
    ) -> Result<Option<IssueInbox>, AppIpcError> {
        if !candidates.iter().any(|role| {
            account.is_none_or(|account| {
                self.cloud_account_authorizes_role(account, role)
                    || self
                        .cloud_account_allows_existing_issue_continuation(account, user, role, None)
            })
        }) {
            return Ok(None);
        }
        let source = json!({"providerId":"wework/issue-events","profile":user.to_string(),"kind":"issue_inbox","id":connection.backend_url});
        let cursor = store
            .stand_in_source(user, &source)
            .map_err(settings_error)?["cursor"]
            .as_i64()
            .unwrap_or(0);
        Ok(Some(IssueInbox {
            connection,
            user,
            cursor,
            source,
        }))
    }

    pub(super) async fn collect_issue_inbox(
        &self,
        store: &LocalTaskStore,
        inbox: &IssueInbox,
    ) -> Result<(), AppIpcError> {
        let page = Self::runtime_http_on(
            &inbox.connection,
            reqwest::Method::GET,
            &format!("/v1/stand-in-issue-events?after={}", inbox.cursor),
            None,
        )
        .await?;
        self.commit_issue_inbox_page(store, inbox, &page)
    }

    pub(super) fn commit_issue_inbox_page(
        &self,
        store: &LocalTaskStore,
        inbox: &IssueInbox,
        page: &Value,
    ) -> Result<(), AppIpcError> {
        let user = inbox.user;
        let cursor = inbox.cursor;
        if self
            .backend_connection_snapshot()?
            .as_ref()
            .is_none_or(|connection| {
                super::runtime_owner::connection_owner_key(connection)
                    != super::runtime_owner::connection_owner_key(&inbox.connection)
            })
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "The connected account changed",
            ));
        }
        let mut next = cursor;
        let events = page["events"].as_array().ok_or_else(|| {
            AppIpcError::new("cloud_response_invalid", "Issue inbox events are missing")
        })?;
        for event in events {
            let sequence = event["sequence"]
                .as_i64()
                .filter(|sequence| *sequence > next)
                .ok_or_else(|| {
                    AppIpcError::new(
                        "cloud_response_invalid",
                        "Issue event cursor did not advance",
                    )
                })?;
            let mut payload = event["payload"].clone();
            payload["recipientUserId"] = json!(user);
            let intent = json!({"backendUrl":inbox.connection.backend_url,"deviceId":self.device_id,"userId":user,"notification":payload});
            // The UI also forwards project assignments directly. Keep their reconciliation
            // grace period, while inbox-only events can run in the current collection tick.
            let intent_id =
                if payload["personalIssueId"].is_string() || payload["commentId"].is_string() {
                    store.queue_stand_in_inbox_dispatch(&intent)
                } else {
                    store.queue_stand_in_dispatch(&intent)
                }
                .map_err(settings_error)?;
            next = sequence;
            self.log_stand_in_decision(
                &json!({"userId":user,"projectId":payload["projectId"]}),
                &json!({"id":payload["itemId"],"human_task_binding":{"assignmentId":payload["assignmentId"]}}),
                "issue_event_queued",
                json!({"intentId":intent_id,"sequence":next,"after":cursor,"commentId":payload["commentId"]}),
            );
        }
        // Queue first: a crash before this checkpoint redelivers the same durable intent.
        store
            .save_stand_in_source(user, &inbox.source, &json!({"cursor":next}))
            .map_err(settings_error)?;
        if next != cursor {
            log_executor_event(
                "Stand-in Issue event cursor saved",
                &[
                    ("user_id", user.to_string()),
                    ("device_id", self.device_id.clone()),
                    ("after", cursor.to_string()),
                    ("cursor", next.to_string()),
                ],
            );
        }
        Ok(())
    }

    pub(super) async fn read_stand_in_issue_mention(
        &self,
        origin: &Value,
    ) -> Result<Value, AppIpcError> {
        let project = origin["cloudProjectId"].as_str().unwrap_or_default();
        let issue = origin["loopItemId"].as_str().unwrap_or_default();
        let comment = origin["triggerCommentId"].as_str().unwrap_or_default();
        self.verify_runtime_user(origin).await?;
        let mut path = url::Url::parse("http://local/").unwrap();
        path.set_path(&format!(
            "/v1/cloud-projects/{project}/loop-items/{issue}/activity-comments"
        ));
        path.query_pairs_mut().append_pair("message_id", comment);
        let response = self
            .runtime_request(
                reqwest::Method::GET,
                &format!("{}?{}", path.path(), path.query().unwrap_or_default()),
                None,
            )
            .await?;
        if matches!(response.status().as_u16(), 403 | 404) {
            return Err(AppIpcError::new(
                "source_removed",
                "Issue mention access was revoked",
            ));
        }
        if !response.status().is_success() {
            return Err(AppIpcError::new(
                "cloud_request_failed",
                format!("Issue mention returned {}", response.status()),
            ));
        }
        let result: Value = response
            .json()
            .await
            .map_err(|error| AppIpcError::new("cloud_response_invalid", error.to_string()))?;
        result
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| {
                row["id"] == comment
                    && row["mentions"].as_array().is_some_and(|mentions| {
                        mentions.iter().any(|mention| {
                            mention["type"] == "user"
                                && mention["id"].as_str()
                                    == origin["userId"]
                                        .as_i64()
                                        .map(|user| user.to_string())
                                        .as_deref()
                        })
                    })
            })
            .cloned()
            .ok_or_else(|| {
                AppIpcError::new(
                    "source_removed",
                    "The original Issue mention no longer exists",
                )
            })
    }

    pub(super) async fn process_stand_in_issue_mention(
        &self,
        payload: Value,
    ) -> Result<(), AppIpcError> {
        let project = payload["projectId"]
            .as_str()
            .ok_or_else(|| AppIpcError::new("bad_request", "Mention project is missing"))?;
        let issue_id = payload["itemId"]
            .as_str()
            .ok_or_else(|| AppIpcError::new("bad_request", "Mention Issue is missing"))?;
        let user = payload["recipientUserId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "Mention owner is missing"))?;
        let origin = json!({"cloudProjectId":project,"loopItemId":issue_id,"triggerCommentId":payload["commentId"],"userId":user});
        let comment = self.read_stand_in_issue_mention(&origin).await?;
        let exact = if comment["generation_source"]
            .as_str()
            .is_some_and(|source| source != "human")
            || comment["reply_to_comment_id"].is_string()
            || comment["stand_in_reply_to"].is_object()
        {
            self.read_exact_issue_comment_event(
                user,
                issue_id,
                payload["commentId"].as_str().unwrap_or_default(),
            )
            .await?
        } else {
            None
        };
        // Historic human comments retain their existing mention path. AI
        // comments require an authenticated event depth from the shared journal.
        if comment["generation_source"]
            .as_str()
            .is_some_and(|source| source != "human")
            && exact.is_none()
        {
            return Err(AppIpcError::new(
                "comment_event_unavailable",
                "Authenticated Issue comment event is unavailable for AI mention",
            ));
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if !settings["lifecycle"]["status"].is_null() {
            return Ok(());
        }
        let configs = self
            .cloud_issue_intake_configs(
                &[settings],
                user,
                project,
                issue_id,
                IssueIntakeTrigger::Mention,
            )
            .await?;
        let issue = self
            .runtime_http(
                reqwest::Method::GET,
                &format!("/v1/loop-items/{issue_id}"),
                None,
            )
            .await?;
        if issue["cloud_project_id"] != project {
            return Err(AppIpcError::new(
                "permission_denied",
                "Mention project does not match",
            ));
        }
        let gate = self.task_send_gate(&format!("stand-in-issue:{project}:{issue_id}"));
        let _guard = gate.lock().await;
        let existing = self
            .runtime_http(
                reqwest::Method::GET,
                &format!("/v1/loop-items/{issue_id}/tasks"),
                None,
            )
            .await?;
        let mut eligible = Vec::new();
        for config in super::personal_stand_in::matching_personal_roles(&configs, &issue) {
            if comment["stand_in_reply_to"]["role_id"]
                .as_str()
                .is_some_and(|role| config["id"] != role)
            {
                continue;
            }
            if config["enabled"] != true
                || config["handlingPolicy"]["automatic"] != true
                || !super::stand_in::issue_after_enable(
                    &json!({"created_at":comment["created_at"]}),
                    config,
                    &issue,
                )
            {
                continue;
            }
            if let Some(event) = &exact {
                let role = config["id"].as_str().unwrap_or_default();
                let directed_task = self.directed_reply_task(event, user, role);
                // An exact, verified publication target must not be redirected
                // to the canonical conversation of a different role.
                if event["replyToStandIn"]["taskId"].is_string() && directed_task.is_none() {
                    continue;
                }
                let task = directed_task.unwrap_or_else(|| self.stand_in_task_id(config, &issue));
                if !super::stand_in_issue_follow::passive::comment_can_wake(
                    event, user, role, &task, true,
                ) {
                    continue;
                }
                if self
                    .queue_legacy_directed_reply(&store, user, config, &issue, event)
                    .await?
                    .is_some()
                {
                    continue;
                }
            }
            let mut config = config.clone();
            config["triggerCommentId"] = payload["commentId"].clone();
            config["triggerMessage"] = comment["body"].clone();
            config["intakeRouted"] = json!(true);
            eligible.push(config);
        }
        if !eligible.is_empty() {
            let project_name = self
                .stand_in_cloud_project_name(project, &payload["projectName"])
                .await;
            for config in &mut eligible {
                config["projectName"] = project_name.clone();
            }
        }
        let binding = json!({"humanAssignmentId":format!("mention:{}",payload["commentId"].as_str().unwrap_or_default()),"triggerCommentId":payload["commentId"]});
        self.dispatch_cloud_stand_in_roles(
            &eligible.iter().collect::<Vec<_>>(),
            &issue,
            &binding,
            &existing,
        )
        .await
    }

    async fn read_exact_issue_comment_event(
        &self,
        user: i64,
        issue: &str,
        comment: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        self.verify_runtime_user(&json!({"userId":user})).await?;
        let path = "/v1/stand-in-issue-events";
        let response = self.runtime_request(reqwest::Method::POST,path,Some(&json!({"comments":{"sources":[{"kind":"issue","id":issue,"after":null,"commentId":comment}],"limit":1}}))).await?;
        if matches!(
            response.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED
        ) {
            return Ok(None);
        }
        let value = Self::read_runtime_response(reqwest::Method::POST, path, response).await?;
        self.verify_runtime_user(&json!({"userId":user})).await?;
        let value = Self::issue_comment_poll_page(&value)?;
        Ok(value["sources"]
            .as_array()
            .and_then(|sources| sources.first())
            .filter(|source| source["unavailable"] != true)
            .and_then(|source| source["events"].as_array())
            .and_then(|events| {
                events
                    .iter()
                    .find(|event| event["commentId"] == comment && event["issueId"] == issue)
            })
            .cloned())
    }
}
