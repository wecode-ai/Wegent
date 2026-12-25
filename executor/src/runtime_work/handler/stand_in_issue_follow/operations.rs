//! Explicit follow lifecycle operations are bound to the calling assistant.
use super::*;

mod collaboration;

impl RuntimeWorkRpcHandler {
    async fn issue_follow_context(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        caller_command: Option<&str>,
    ) -> Result<(Value, Option<Value>), AppIpcError> {
        self.validate_issue_follow_context(store, identity, caller_command, || {
            self.local_task_link(&identity.task_id)
        })
        .await
    }

    async fn validate_issue_follow_context(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        caller_command: Option<&str>,
        read_link: impl FnOnce() -> Option<RuntimeTaskLink>,
    ) -> Result<(Value, Option<Value>), AppIpcError> {
        let role_id = identity.role.as_deref().unwrap_or("@primary");
        if identity.device != self.device_id
            || identity.coordinator_batch.is_some()
            || identity.review
            || identity.memory_review
            || (identity.readonly_worker
                && identity
                    .project
                    .as_ref()
                    .is_none_or(|source| source["kind"] != "issue_work"))
        {
            return Err(denied("This execution cannot manage Issue follow-ups"));
        }
        self.verify_local_stand_in_owner(identity.user)?;
        let link = read_link()
            .filter(|link| {
                task_owner(link, identity.user, role_id)
                    && link.status != "archived"
                    && !self.archived_link_is_deleted(link)
                    && caller_command.is_none_or(|command| {
                        link.runtime_handle["executionRequest"]["runtime_command_id"] == command
                    })
            })
            .ok_or_else(|| denied("The calling assistant conversation is unavailable"))?;
        let settings = store
            .personal_stand_in(identity.user, &self.device_id)
            .map_err(settings_error)?;
        let origin = &link.runtime_handle["origin"];
        let issue_work =
            crate::task_runtime::personal_stand_in::supports_issue_role_delegation(origin);
        if issue_work
            && !identity.project.as_ref().is_some_and(|project| {
                project["kind"] == "issue_work"
                    && project["store"] == origin["projectStore"]
                    && project["id"] == origin["cloudProjectId"]
                    && project["itemId"] == origin["loopItemId"]
            })
        {
            return Err(denied("Issue conversation binding changed"));
        }
        if issue_work
            && origin["feedbackScope"].is_null()
            && origin["projectStore"] != "independent"
        {
            // A project follow belongs to the bound conversation, not its intake assignment.
            let role = self.validate_issue_delegation_source(&link, &settings, identity.user)?;
            let issue = self
                .read_stand_in_issue(store, identity.user, origin)
                .await?;
            return Ok((role, Some(issue)));
        }
        if !settings["lifecycle"]["status"].is_null() {
            return Err(denied("The assistant is stopped"));
        }
        let role = stand_in_identities(&settings)
            .into_iter()
            .find(|role| {
                role["id"] == role_id
                    && role["enabled"] == true
                    && self.stand_in_role_runs_here(role)
            })
            .ok_or_else(|| denied("The calling assistant is disabled or moved"))?;
        if identity.work.is_some() || issue_work {
            self.validate_followup_role(store, identity.user, &role, &link)
                .await?;
        }
        Ok((role, None))
    }

    pub(in crate::runtime_work::handler) async fn issue_follow_operation(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
        caller_command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let (role, bound_issue) = self
            .issue_follow_context(&store, identity, caller_command)
            .await?;
        let role_id = role["id"]
            .as_str()
            .ok_or_else(|| denied("Missing assistant role"))?;
        let scoped = identity.work.is_some() || identity.project.is_some();
        if name == "list_followed_issues" {
            let pending = store
                .pending_issue_feedback(identity.user, &self.device_id)
                .map_err(settings_error)?;
            let subscriptions = store
                .issue_comment_subscriptions(identity.user, &self.device_id)
                .map_err(settings_error)?;
            let visible = subscriptions.iter().filter(|record| {
                record["roleId"] == role_id && (!scoped || record["taskId"] == identity.task_id)
            });
            let retention_gaps = visible
                .clone()
                .filter(|record| record["status"] == "active" && !record["retentionGap"].is_null())
                .map(|record| {
                    json!({
                        "source": record["source"],
                        "taskId": record["taskId"],
                        "retentionGap": record["retentionGap"]
                    })
                })
                .collect::<Vec<_>>();
            let items = visible
                .filter(|record| record["scope"] == "explicit")
                .map(|record| {
                    let mut record = record.clone();
                    let task = record["taskId"].as_str().unwrap_or_default();
                    record["conversationStatus"] = json!(self
                        .local_task_link(task)
                        .filter(|link| !self.archived_link_is_deleted(link))
                        .map(|link| link.status)
                        .unwrap_or_else(|| "deleted".into()));
                    record["pendingCount"] = if record["status"] == "active" {
                        json!(pending
                            .iter()
                            .filter(|event| event["subscriptions"].as_array().is_some_and(
                                |items| items.iter().any(|item| item["id"] == record["id"]
                                    && item["activation"] == record["activation"])
                            ))
                            .count())
                    } else {
                        json!(0)
                    };
                    record
                })
                .collect::<Vec<_>>();
            return Ok(json!({"items":items,"retentionGaps":retention_gaps}));
        }
        if name == "unfollow_issue" || name == "resume_issue_feedback" {
            let id = super::super::stand_in_tasks::required(args, "followId")?;
            let record = store
                .issue_comment_subscription(id)
                .map_err(settings_error)?
                .filter(|record| {
                    record["userId"] == identity.user
                        && record["deviceId"] == self.device_id
                        && record["roleId"] == role_id
                        && record["scope"] == "explicit"
                        && (!scoped || record["taskId"] == identity.task_id)
                })
                .ok_or_else(|| denied("The follow relationship is unavailable"))?;
            if name == "unfollow_issue" {
                let _guard = self
                    .stand_in_lifecycle_gate
                    .lock()
                    .expect("stand-in lifecycle gate poisoned");
                let closed = store
                    .settle_issue_comment_subscription(&record, "closed")
                    .map_err(settings_error)?;
                return Ok(json!({"closed":closed,"followId":id}));
            }
            if record["status"] != "active" {
                return Err(invalid(
                    "The follow is closed; call follow_issue to start following again",
                ));
            }
            if record["taskId"] == identity.task_id {
                return Ok(json!({"resumed":true,"followId":id}));
            }
            if scoped {
                return Err(denied(
                    "Only an owner conversation can move deleted Issue feedback",
                ));
            }
            if self
                .local_task_link(record["taskId"].as_str().unwrap_or_default())
                .is_some_and(|link| !self.archived_link_is_deleted(&link))
            {
                return Err(invalid(
                    "Restore the original conversation to continue its feedback",
                ));
            }
            let Some(mut record) = store
                .observe_deleted_issue_follow(&record, chrono::Utc::now().timestamp_millis())
                .map_err(settings_error)?
            else {
                return Err(invalid("The follow expired past its retention window"));
            };
            let source = &record["source"];
            let since = if record["cursor"].is_null() {
                &record["activation"]
            } else {
                &Value::Null
            };
            let query = feed_source(source, &Value::Null, since);
            let result = self
                .query_issue_comment_feed(
                    &store,
                    identity.user,
                    source["store"] == "local",
                    &[query],
                    &mut None,
                )
                .await?;
            let feed_row = result["sources"].as_array().and_then(|rows| rows.first());
            if feed_row.is_some_and(|row| issue_is_terminal(&row["issueStatus"])) {
                self.close_terminal_issue_follow(
                    &store,
                    &record,
                    &result["sources"][0]["issueStatus"],
                )?;
                return Err(invalid("The Issue is completed or cancelled"));
            }
            if !feed_row.is_some_and(|row| row["unavailable"] != true) {
                return Err(denied("The followed Issue is unavailable"));
            }
            if record["cursor"].is_null() {
                if let Some(baseline) = feed_row.and_then(|row| row["cursor"].as_i64()) {
                    store
                        .commit_issue_comment_page(&record, baseline, &[], None)
                        .map_err(settings_error)?;
                    record["cursor"] = json!(baseline);
                }
            }
            self.issue_follow_context(&store, identity, caller_command)
                .await?;
            let resumed = store
                .rebind_issue_comment_subscription(&record, &identity.task_id)
                .map_err(settings_error)?;
            return Ok(json!({"resumed":true,"follow":resumed}));
        }
        if name != "follow_issue" {
            return Err(invalid("Unknown Issue follow operation"));
        }
        let source = source_from_args(args)?;
        // A connection-triggered worker can only establish follows within its
        // configured collaboration scope, as opposed to the owner's direct task.
        if let Some(project) = identity
            .project
            .as_ref()
            .filter(|project| project["kind"] == "issue_work")
        {
            if project["id"] != source["projectId"]
                || project["store"] != source["store"]
                || project["itemId"] != source["id"]
            {
                return Err(denied("Issue work can follow only its own Issue"));
            }
        } else if scoped {
            let project = source["projectId"].as_str().unwrap_or_default();
            let kind = source["store"].as_str().unwrap_or_default();
            let connected = if kind == "independent" {
                role["collaboration"]["enabled"] == true
                    && role["collaboration"]["includeIndependentIssues"] == true
            } else if role_project_matches(&role, project, kind) {
                true
            } else {
                !self
                    .issue_intake_roles(
                        std::slice::from_ref(&role),
                        identity.user,
                        project,
                        kind,
                        source["id"].as_str().unwrap_or_default(),
                        None,
                    )
                    .await?
                    .is_empty()
            };
            if !connected {
                return Err(denied(
                    "The Issue is outside this connected assistant's project scope",
                ));
            }
        }
        let issue = match bound_issue {
            Some(issue) => issue,
            None => {
                self.read_feedback_issue(&store, identity.user, &source)
                    .await?
            }
        };
        if issue_is_terminal(&issue["status"]) {
            return Err(invalid("The Issue is completed or cancelled"));
        }
        let mut spec = json!({"userId":identity.user,"deviceId":self.device_id,"roleId":role_id,"taskId":identity.task_id,"scope":"explicit","source":source,"activation":chrono::Utc::now().to_rfc3339(),"cursor":null});
        let id = LocalTaskStore::issue_comment_subscription_id(&spec);
        if let Some(follow) = store
            .issue_comment_subscription(&id)
            .map_err(settings_error)?
            .filter(|record| record["status"] == "active")
        {
            return Ok(json!({"follow":follow}));
        }
        let query = feed_source(&source, &Value::Null, &Value::Null);
        let result = self
            .query_issue_comment_feed(
                &store,
                identity.user,
                source["store"] == "local",
                &[query],
                &mut None,
            )
            .await?;
        if result["sources"]
            .as_array()
            .and_then(|rows| rows.first())
            .is_some_and(|row| issue_is_terminal(&row["issueStatus"]))
        {
            return Err(invalid("The Issue is completed or cancelled"));
        }
        let baseline = result["sources"]
            .as_array()
            .and_then(|rows| rows.first())
            .filter(|row| row["unavailable"] != true)
            .and_then(|row| row["cursor"].as_i64())
            .ok_or_else(|| {
                AppIpcError::new("source_removed", "The Issue comment source is unavailable")
            })?;
        let (_, current) = self
            .issue_follow_context(&store, identity, caller_command)
            .await?;
        if current.is_some_and(|issue| issue_is_terminal(&issue["status"])) {
            return Err(invalid("The Issue is completed or cancelled"));
        }
        spec["cursor"] = json!(baseline);
        let follow = store
            .register_issue_comment_subscription(&spec)
            .map_err(settings_error)?;
        Ok(json!({"follow":follow}))
    }
}
