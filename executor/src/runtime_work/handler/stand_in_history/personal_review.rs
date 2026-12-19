//! A rolling review uses the host-owned run time and owner index. It cannot page,
//! search, read titles or access the general conversation history surface.
use super::super::{
    runtime_owner,
    turns::{personal_runtime_handle_scope, StandInPermissionSource},
};
use super::*;
use crate::runtime_work::automations::{
    Automation, AutomationRun, AutomationSchedule, ConversationMode,
};
use crate::task_runtime::{mcp::ReviewRoute, memory_policy::PersonalReviewGrant};

const CANDIDATES: usize = 64;
const MESSAGES: usize = 20;
const TEXT_BYTES: usize = 8192;

#[derive(PartialEq, Eq)]
pub(super) struct Review {
    run: String,
    start: i64,
    end: i64,
    project_id: Option<String>,
    route: ReviewRoute,
}

#[derive(PartialEq, Eq)]
struct Target {
    task: String,
    thread: Option<String>,
    created_at: i64,
    provider: bool,
}

pub(in crate::runtime_work::handler) fn personal_review_source(
    link: &RuntimeTaskLink,
    user: i64,
) -> bool {
    let handle = &link.runtime_handle;
    let request = &handle["executionRequest"];
    history_owned(link, user)
        && personal_runtime_handle_scope(handle)
        && !link.has_platform_history()
        && link.parent.is_none()
        && link.runtime_project_key.is_none()
        && request["task_data"]["project_group_execution"] != true
        && ["origin", "source"].iter().all(|key| {
            [handle, request].iter().all(|value| {
                value[*key].is_null()
                    || value[*key]
                        .as_object()
                        .is_some_and(|fields| fields.is_empty())
            })
        })
        && [
            "automation_info",
            "standInSourceBindings",
            "projectSpace",
            "project_space",
            "projectId",
            "project_id",
            "collaborationDispatch",
            "resource_event_keys",
        ]
        .iter()
        .all(|key| handle[*key].is_null() && request[*key].is_null())
        && handle
            .get("personalRuntimeControlScope")
            .is_none_or(|scope| {
                matches!(StandInPermissionSource::from_queued_value(Some(scope)),
                StandInPermissionSource::ControlSavedTask(account) if account.user==user)
            })
}

pub(in crate::runtime_work::handler) fn personal_review_policy(
    entry: &Automation,
) -> Result<Option<PersonalReviewGrant<'_>>, AppIpcError> {
    if !super::super::automation_rpc::has_rolling_grant(entry) {
        return Ok(None);
    }
    let calendar = &entry.task_request["standInCalendar"];
    let owner = &entry.task_request["standInOwner"];
    if !matches!(entry.conversation_mode, ConversationMode::Independent)
        || entry.continuation_payload.is_some()
        || !owner["roleId"]
            .as_str()
            .is_some_and(|role| !role.is_empty() && role != "@primary")
        || !matches!(StandInPermissionSource::from_queued_value(owner.get("accountScope")),
            StandInPermissionSource::ControlSavedTask(account) if owner["userId"]==account.user)
    {
        return Err(denied());
    }
    PersonalReviewGrant::from_calendar(calendar)
        .map(Some)
        .ok_or_else(denied)
}

impl RuntimeWorkRpcHandler {
    pub(super) fn personal_review_grant(
        &self,
        entry: &Automation,
        run: &AutomationRun,
        origin: &Value,
        role: &Value,
        store: &LocalTaskStore,
    ) -> Result<Review, AppIpcError> {
        let user = origin["userId"].as_i64().ok_or_else(denied)?;
        let role_id = role["id"].as_str().ok_or_else(denied)?;
        let connection = self.backend_connection_snapshot()?.ok_or_else(denied)?;
        let grant = personal_review_policy(entry)?.ok_or_else(denied)?;
        if PersonalReviewGrant::from_origin(origin).as_ref() != Some(&grant)
            || !self.stand_in_role_runs_here(role)
            || store
                .assistant_is_stopped(user, role_id)
                .map_err(super::super::stand_in::settings_error)?
            || !runtime_owner::usable_owner_credential(&connection)
            || connection.authenticated_user_id != Some(user)
            || runtime_owner::cached_connection_owner(&self.verified_connection_owner, &connection)
                != Some(Some(user))
            || (!entry.enabled && !matches!(entry.schedule, AutomationSchedule::OneTime { .. }))
            || run.scheduled_for > chrono::Utc::now()
        {
            return Err(denied());
        }
        let start = run
            .scheduled_for
            .checked_sub_signed(chrono::Duration::hours(grant.hours))
            .ok_or_else(denied)?;
        Ok(Review {
            run: run.id.clone(),
            start: start.timestamp_millis(),
            end: run.scheduled_for.timestamp_millis(),
            project_id: grant.project_id.map(str::to_owned),
            route: grant.route,
        })
    }

    pub(in crate::runtime_work::handler) async fn submit_review_conclusion(
        &self,
        identity: &StandInMcpIdentity,
        args: &Value,
        command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let account = self
            .verified_grant_connection()
            .await?
            .filter(|account| account.authenticated_user_id == Some(identity.user))
            .ok_or_else(denied)?;
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::super::stand_in::settings_error)?;
        let scope = || {
            let Some(ReadTaskScope::PersonalReview(review)) =
                self.conversation_scope(identity, &store)?.tasks
            else {
                return Err(denied());
            };
            let actor = self.history_actor(identity)?;
            if actor.runtime_handle["executionRequest"]["runtime_command_id"].as_str() != command
                || command.is_none()
            {
                return Err(denied());
            }
            Ok(review)
        };
        let review = scope()?;
        let project = review.project_id.as_deref().ok_or_else(denied)?;
        Self::verify_review_project_access(&account, identity.user, project).await?;
        if scope()? != review
            || self
                .backend_connection_snapshot()?
                .as_ref()
                .map(runtime_owner::connection_owner_key)
                != Some(runtime_owner::connection_owner_key(&account))
        {
            return Err(denied());
        }
        crate::task_runtime::mcp::publish_review_signal(
            &store,
            &account,
            project,
            &review.run,
            &review.route,
            args,
        )
        .await
        .map_err(|error| AppIpcError::new("review_delivery", error))
    }

    fn review_targets(&self, user: i64, review: &Review) -> (Vec<Target>, bool) {
        // Each candidate lookup is indexed and no native transcript is loaded when listing.
        let recent = self.store.history_search_batch(user, None, CANDIDATES + 1);
        let mut selected = Vec::new();
        for (index, link) in recent
            .into_iter()
            .take_while(|link| link.updated_at >= review.start)
            .enumerate()
        {
            if index == CANDIDATES {
                return (selected, true);
            }
            let task = &link.local_task_id;
            if self.store.has_loaded_tombstone(task)
                || link
                    .thread_id
                    .as_deref()
                    .is_some_and(|id| self.store.has_loaded_tombstone(id))
            {
                continue;
            }
            let target = self
                .store
                .read_loaded_task(task, |current| review.target(current, user))
                .flatten();
            if let Some(target) = target {
                if selected.len() == StandInMcpIdentity::PERSONAL_REVIEW_TASK_LIMIT {
                    return (selected, true);
                }
                selected.push(target);
            }
        }
        (selected, false)
    }

    pub(super) async fn read_personal_review(
        &self,
        identity: &StandInMcpIdentity,
        review: &Review,
        store: &LocalTaskStore,
        name: &str,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let fields = args.as_object().ok_or_else(denied)?;
        let requested = match name {
            "list_tasks" if fields.is_empty() => None,
            "read_task" if fields.len() == 1 => {
                Some(super::super::stand_in_tasks::required(args, "taskId")?)
            }
            _ => return Err(denied()),
        };
        let (targets, truncated) = self.review_targets(identity.user, review);
        let mut output = review.coverage(targets.len(), truncated);
        let Some(task) = requested else {
            output["items"] = json!(targets
                .into_iter()
                .map(|target| json!({"taskId":target.task,"canContinue":false}))
                .collect::<Vec<_>>());
            return Ok(output);
        };
        let target = targets
            .into_iter()
            .find(|target| target.task == task)
            .ok_or_else(denied)?;
        let page = self.review_page(&target, identity.user).await?;
        // Once provider I/O completes, check both the current grant and the exact local session.
        let current = self.conversation_scope(identity, store)?;
        if !matches!(current.tasks,Some(ReadTaskScope::PersonalReview(ref grant)) if grant==review)
            || self
                .store
                .read_retained_task(task, |link| review.target(link, identity.user))
                .flatten()
                != Some(target)
        {
            return Err(denied());
        }
        output["taskId"] = json!(task);
        review.project_messages(&page, &mut output);
        Ok(output)
    }

    async fn review_page(&self, target: &Target, user: i64) -> Result<Value, AppIpcError> {
        fn unavailable() -> AppIpcError {
            AppIpcError::new(
                "history_unavailable",
                "Bounded evidence is unavailable for this conversation",
            )
        }
        if target.provider {
            return Box::pin(self.read_latest_native_page(&target.task, MESSAGES))
                .await
                .map_err(|_| unavailable());
        }
        // Read the last visible positions and their presentations in one SQLite snapshot.
        // Never materialize a whole transcript when a bounded page cannot be established.
        let store = self.store.clone();
        let task = target.task.clone();
        crate::runtime_work::transcript_work::run(move |cancellation| {
            cancellation.check()?;
            let mut page = store
                .visible_transcript_page(&task, Some(&[]), |total| {
                    total.saturating_sub(MESSAGES)..total
                })
                .map_err(|_| unavailable())?
                .ok_or_else(unavailable)?;
            if !personal_review_source(&page.task, user) {
                return Err(denied());
            }
            let presentations = page.projections.ok_or_else(unavailable)?;
            cancellation.check()?;
            let before = page.range.start != 0;
            attach_user_message_presentations_for_page(
                &mut page.messages,
                presentations,
                &[],
                &[],
                true,
                true,
            );
            let mut result = json!({"hasMoreBefore":before,"fullItemContent":true});
            result["messages"] = Value::Array(page.messages);
            Ok(result)
        })
        .await
    }
}

impl Review {
    fn target(&self, link: &RuntimeTaskLink, user: i64) -> Option<Target> {
        (link.updated_at >= self.start
            && link.created_at < self.end
            && personal_review_source(link, user))
        .then(|| Target {
            task: link.local_task_id.clone(),
            thread: link.thread_id.clone(),
            created_at: link.created_at,
            provider: runtime_has_provider_transcript_reader(&link.runtime),
        })
    }

    fn coverage(&self, count: usize, truncated: bool) -> Value {
        json!({"windowStart":chrono::DateTime::<chrono::Utc>::from_timestamp_millis(self.start),
            "windowEnd":chrono::DateTime::<chrono::Utc>::from_timestamp_millis(self.end),
            "coverage":{"scope":"local_personal_conversations","conversationCount":count,
                "conversationLimit":StandInMcpIdentity::PERSONAL_REVIEW_TASK_LIMIT,"conversationSampleTruncated":truncated,
                "candidateLimit":CANDIDATES,"messageLimit":MESSAGES,"textByteLimit":TEXT_BYTES,
                "latestPageOnly":true}})
    }

    fn project_messages(&self, page: &Value, output: &mut Value) {
        let mut remaining = TEXT_BYTES;
        let mut messages = Vec::new();
        let source = page["messages"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut incomplete = source.len() > MESSAGES
            || !page["messages"].is_array()
            || page["hasMoreBefore"] == true
            || page["hasMoreAfter"] == true
            || (page["fullContent"] != true && page["fullItemContent"] != true);
        let mut unknown = false;
        // An assistant reply at the page boundary might belong to a sourced prompt.
        // Require its own in-window user message before including it.
        let mut owner_turn = None;
        let local = source[source.len().saturating_sub(MESSAGES)..]
            .iter()
            .filter(|row| {
                if row["role"] == "user" {
                    let at = timestamp_ms_field(row, "createdAt");
                    unknown |= at.is_none();
                    owner_turn = (row["source"].is_null()
                        && row["sourcedUserInput"] != true
                        && at.is_some_and(|time| (self.start..self.end).contains(&time)))
                    .then(|| row["turnId"].as_str());
                }
                row["source"].is_null() && owner_turn == Some(row["turnId"].as_str())
            })
            .collect::<Vec<_>>();
        for row in local.into_iter().rev() {
            let Some(at) = timestamp_ms_field(row, "createdAt") else {
                unknown = true;
                continue;
            };
            if !(self.start..self.end).contains(&at)
                || timestamp_ms_field(row, "completedAt").is_some_and(|at| at >= self.end)
                || !matches!(row["role"].as_str(), Some("user" | "assistant"))
            {
                continue;
            }
            let Some(text) = row["content"].as_str().filter(|text| !text.is_empty()) else {
                continue;
            };
            let mut end = text.len().min(remaining);
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            incomplete |= end < text.len();
            if end == 0 {
                break;
            }
            remaining -= end;
            messages.push(json!({"role":row["role"],"createdAt":at,"content":&text[..end]}));
        }
        messages.reverse();
        output["messages"] = Value::Array(messages);
        output["coverage"]["unknownTimestampsOmitted"] = json!(unknown);
        output["coverage"]["contentMayBeIncomplete"] = json!(unknown || incomplete);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn latest_review_reads_a_bounded_sqlite_page_without_copying_the_conversation() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::open_device(
            root.path().join("index.json"),
            &root.path().join("index.sqlite"),
            true,
        );
        let task = "long-history";
        let end = 1_800_000_000_000_i64;
        let review = Review {
            run: "one".into(),
            start: end - 12 * 3600 * 1000,
            end,
            project_id: None,
            route: ReviewRoute::default(),
        };
        let messages = (0..1000)
            .map(|i| json!({"role":"user","createdAt":end-1000+i,"content":format!("row-{i}")}))
            .collect::<Vec<_>>();
        let link = RuntimeTaskLink {
            local_task_id: task.into(),
            runtime: "claude_code".into(),
            created_at: end - 1000,
            updated_at: end - 1,
            runtime_handle: json!({"executionRequest":{"user_id":7},"messages":messages}),
            ..Default::default()
        };
        let target = review.target(&link, 7).unwrap();
        handler.upsert_local_task(link);
        let before = handler.store.full_task_read_count();
        let page = handler.review_page(&target, 7).await.unwrap();
        assert_eq!(handler.store.full_task_read_count(), before);
        assert_eq!(page["messages"].as_array().unwrap().len(), MESSAGES);
        assert_eq!(page["messages"][0]["content"], "row-980");
        assert_eq!(page["hasMoreBefore"], true);
        assert!(handler.review_page(&target, 8).await.is_err());
    }

    #[test]
    fn review_excludes_unknown_timestamps_internal_content_and_out_of_window_messages() {
        let end = 1_800_000_000_000_i64;
        let start = end - 12 * 3600 * 1000;
        let review = Review {
            run: "one".into(),
            start,
            end,
            project_id: None,
            route: ReviewRoute::default(),
        };
        let mut output = review.coverage(1, false);
        review.project_messages(
            &json!({"messages":[
            {"role":"assistant","createdAt":start,"content":"private"},
            {"role":"user","createdAt":start-1,"content":"private"},
            {"role":"assistant","createdAt":start,"content":"private"},
            {"role":"user","createdAt":start,"content":"inside","metadata":"private"},
            {"role":"assistant","turnId":"unrelated","createdAt":start,"content":"private"},
            {"role":"assistant","createdAt":end-1,"content":"result"},
            {"role":"user","createdAt":end,"content":"private"},
            {"role":"assistant","createdAt":end-1,"completedAt":end+1,"content":"private"},
            {"role":"user","content":"private"},
            {"role":"tool","createdAt":start,"content":"private"},
            {"role":"user","createdAt":start,"sourcedUserInput":true,"content":"private"},
            {"role":"assistant","createdAt":start+1,"content":"private"}
        ],"fullContent":true}),
            &mut output,
        );
        assert_eq!(
            output["messages"],
            json!([
                {"role":"user","createdAt":start,"content":"inside"},
                {"role":"assistant","createdAt":end-1,"content":"result"}
            ])
        );
        assert_eq!(output["coverage"]["unknownTimestampsOmitted"], true);
        assert!(!output.to_string().contains("private"));
        review.project_messages(&json!({"messages":[
            {"role":"user","createdAt":start,"content":"好".repeat(TEXT_BYTES)}],"fullContent":true}),&mut output);
        let text = output["messages"][0]["content"].as_str().unwrap();
        assert_eq!(text.len(), TEXT_BYTES / 3 * 3);
        assert_eq!(output["coverage"]["contentMayBeIncomplete"], true);
    }
}
