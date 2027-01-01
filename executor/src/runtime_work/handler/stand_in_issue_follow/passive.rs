//! Materialize current role scopes into durable comment consumers and route each event once.
use super::*;

mod sources;
use crate::task_runtime::personal_stand_in::{
    collaboration_scope_tags, issue_comment_mode_enabled_after, project_role,
    role_receives_participating_issues, IssueIntakeTrigger,
};
use std::collections::BTreeSet;

fn uses_comments(role: &Value, scope: &str, storage: &str) -> bool {
    let (trigger, field) = match scope {
        "project" => ("projectTrigger", "projectCommentMode"),
        "participating" => ("participatingTrigger", "participatingCommentMode"),
        _ => ("independentTrigger", "independentCommentMode"),
    };
    (storage != "cloud" && IssueIntakeTrigger::Mention.matches(role, trigger))
        || issue_comment_mode_enabled_after(role, field, "following").is_some()
}

pub(super) fn role_has_remote_comment_scope(role: &Value) -> bool {
    role["enabled"] == true
        && role["collaboration"]["enabled"] == true
        && ((uses_comments(role, "project", "cloud")
            && (role["collaboration"]["allProjects"] == true
                || role["collaboration"]["projects"]
                    .as_array()
                    .is_some_and(|projects| {
                        projects.iter().any(|project| project["store"] == "cloud")
                    })))
            || (role_receives_participating_issues(role)
                && uses_comments(role, "participating", "cloud"))
            || (role["collaboration"]["includeIndependentIssues"] == true
                && uses_comments(role, "independent", "independent")))
}

fn uses_legacy_mention(source: &Value, scope: &str) -> bool {
    source["store"] == "cloud" && matches!(scope, "project_mention" | "participating_mention")
}

fn project_source(project: &str, storage: &str) -> Value {
    json!({"kind":"project","id":project,"store":storage,"projectId":project})
}

fn issue_source(issue: &str, project: Option<&str>, storage: &str) -> Value {
    json!({"kind":"issue","id":issue,"store":storage,"projectId":project})
}

fn later_boundary(base: &Value, added: Option<&str>) -> Option<String> {
    let date = |value: &str| chrono::DateTime::parse_from_rfc3339(value).ok();
    let base = base.as_str().and_then(date)?;
    let added = added.and_then(date);
    Some(
        added
            .map_or(base, |added| base.max(added))
            .with_timezone(&chrono::Utc)
            .to_rfc3339(),
    )
}

fn scope_boundary(role: &Value, source: &Value, scope: &str) -> Option<String> {
    if role["enabled"] != true || role["collaboration"]["enabled"] != true {
        return None;
    }
    let project = source["projectId"].as_str().unwrap_or_default();
    let storage = source["store"].as_str()?;
    let (base, trigger, field, mode) = match scope {
        "project_mention" | "project_all" | "project_following"
            if role_project_matches(role, project, storage) =>
        {
            let config = project_role(role, 0, project, storage);
            let mode = if scope == "project_all" {
                "all"
            } else {
                "following"
            };
            (
                config["enabledAfter"].clone(),
                "projectTrigger",
                "projectCommentMode",
                mode,
            )
        }
        "participating_mention" | "participating_all" | "participating_following"
            if role_receives_participating_issues(role) =>
        {
            let mode = if scope == "participating_all" {
                "all"
            } else {
                "following"
            };
            (
                role["participatingIssuesEnabledAfter"].clone(),
                "participatingTrigger",
                "participatingCommentMode",
                mode,
            )
        }
        "independent_mention" | "independent_all" | "independent_following"
            if storage == "independent"
                && role["collaboration"]["includeIndependentIssues"] == true =>
        {
            let mode = if scope == "independent_all" {
                "all"
            } else {
                "following"
            };
            (
                role["independentIssuesEnabledAfter"].clone(),
                "independentTrigger",
                "independentCommentMode",
                mode,
            )
        }
        _ => return None,
    };
    let added = if scope.ends_with("_mention") {
        if !IssueIntakeTrigger::Mention.matches(role, trigger) {
            return None;
        }
        role["issueTriggerBoundaries"][trigger]["mention"].as_str()
    } else {
        Some(issue_comment_mode_enabled_after(role, field, mode)?)
    };
    later_boundary(&base, added)
}

fn following_scopes(source: &Value) -> &'static [&'static str] {
    if source["store"] == "independent" {
        &["independent_following"]
    } else {
        &["project_following", "participating_following"]
    }
}

fn spec(
    user: i64,
    device: &str,
    role: &Value,
    scope: &str,
    source: &Value,
    task: Option<&str>,
    activation: String,
) -> Value {
    json!({"userId":user,"deviceId":device,"roleId":role["id"],"taskId":task,
        "scope":scope,"source":source,"activation":activation,"cursor":null})
}

fn is_native_project(value: &Value) -> bool {
    value.as_str().is_none_or(|provider| provider == "local")
}

const REMOTE_SCOPE_REFRESH_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone, Default)]
struct PassiveSources {
    projects: Vec<Value>,
    participating: Vec<Value>,
    independent: Vec<Value>,
    active_assigned: BTreeMap<(String, String, String), Value>,
}

fn source_key(source: &Value) -> (String, String, String) {
    (
        source["store"].as_str().unwrap_or_default().to_owned(),
        source["projectId"].as_str().unwrap_or_default().to_owned(),
        source["id"].as_str().unwrap_or_default().to_owned(),
    )
}

fn last_reopened_at(history: &Value) -> Value {
    history
        .as_array()
        .and_then(|entries| {
            entries.iter().rev().find(|entry| {
                issue_is_terminal(&entry["from_status"])
                    && entry["to_status"].is_string()
                    && !issue_is_terminal(&entry["to_status"])
            })
        })
        .map(|entry| entry["at"].clone())
        .unwrap_or(Value::Null)
}

fn following_boundary(
    role: &Value,
    source: &Value,
    link: &RuntimeTaskLink,
    project_visible: bool,
    participant: bool,
) -> Option<String> {
    let boundary = following_scopes(source)
        .iter()
        .filter(|scope| match **scope {
            "participating_following" => participant,
            "project_following" => project_visible,
            "independent_following" => true,
            _ => false,
        })
        .filter_map(|scope| scope_boundary(role, source, scope))
        .min()?;
    let created =
        chrono::DateTime::from_timestamp_millis(link.created_at).map(|time| time.to_rfc3339());
    Some(later_boundary(&json!(boundary), created.as_deref()).unwrap_or(boundary))
}

/// Candidate IDs are an inventory, never cached authorization. Every feed
/// request and every delivery still checks the current backend permissions.
#[derive(Clone)]
pub(in crate::runtime_work::handler) struct RemoteCommentScopeCache {
    user: i64,
    owner: [u8; 32],
    configuration: String,
    expires_at: Instant,
    independent_retry_at: Option<Instant>,
    sources: PassiveSources,
}

impl RemoteCommentScopeCache {
    #[cfg(test)]
    pub(in crate::runtime_work::handler) fn expire(&mut self) {
        self.expires_at = Instant::now();
    }

    #[cfg(test)]
    pub(in crate::runtime_work::handler) fn age(&mut self, elapsed: Duration) {
        self.expires_at -= elapsed;
        self.independent_retry_at = self.independent_retry_at.map(|at| at - elapsed);
    }
}

fn same_activation(previous: &Value, activation: &Value) -> bool {
    previous
        .get("configurationActivation")
        .unwrap_or(&previous["activation"])
        == activation
}

fn revoked_retry_pending(previous: &Value, activation: &Value, now: i64) -> bool {
    previous["status"] == "revoked"
        && same_activation(previous, activation)
        && previous["revokedAt"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .is_some_and(|at| {
                now >= at.timestamp_millis()
                    && now.saturating_sub(at.timestamp_millis())
                        < REMOTE_SCOPE_REFRESH_INTERVAL.as_millis() as i64
            })
}

impl PassiveSources {
    fn contains_project(&self, source: &Value) -> bool {
        self.projects.iter().any(|item| {
            item["projectId"] == source["projectId"] && item["store"] == source["store"]
        })
    }
}

impl RuntimeWorkRpcHandler {
    fn following_source_for_link(
        &self,
        user: i64,
        role: &Value,
        link: &RuntimeTaskLink,
        local: bool,
    ) -> Option<Value> {
        let origin = &link.runtime_handle["origin"];
        if origin["type"] != "issue_dispatch"
            || (origin["projectStore"] == "local") != local
            || !task_owner(link, user, role["id"].as_str().unwrap_or_default())
            || self.archived_link_is_deleted(link)
        {
            return None;
        }
        let source = issue_source(
            origin["loopItemId"].as_str()?,
            origin["cloudProjectId"].as_str(),
            origin["projectStore"].as_str()?,
        );
        following_scopes(&source)
            .iter()
            .any(|scope| scope_boundary(role, &source, scope).is_some())
            .then_some(source)
    }

    fn following_stores(
        &self,
        user: i64,
        roles: &[&Value],
        links: &[RuntimeTaskLink],
        local: bool,
    ) -> BTreeSet<String> {
        let mut stores = BTreeSet::new();
        for role in roles {
            for link in links {
                if let Some(source) = self.following_source_for_link(user, role, link, local) {
                    if let Some(storage) = source["store"].as_str() {
                        stores.insert(storage.to_owned());
                    }
                }
            }
        }
        stores
    }

    pub(in crate::runtime_work::handler) async fn passive_issue_comment_subscriptions(
        &self,
        store: &LocalTaskStore,
        user: i64,
        roles: &[Value],
        stored: &[Value],
        suspended: Option<&BTreeSet<String>>,
    ) -> Result<Vec<Value>, AppIpcError> {
        let local = suspended.is_none();
        let roles: Vec<_> = roles
            .iter()
            .filter(|role| {
                role["enabled"] == true
                    && role["collaboration"]["enabled"] == true
                    && self.stand_in_role_runs_here(role)
            })
            .collect();
        let old = stored
            .iter()
            .filter(|record| {
                (record["source"]["store"] == "local") == local
                    && !record["roleId"]
                        .as_str()
                        .is_some_and(|id| suspended.is_some_and(|roles| roles.contains(id)))
            })
            .cloned()
            .collect::<Vec<_>>();
        let mut desired = BTreeMap::new();
        let links = self.local_task_links(true);
        let following = self.following_stores(user, &roles, &links, local);
        let complete = if local {
            let sources =
                self.local_passive_sources(store, user, &roles, following.contains("local"))?;
            self.add_passive_specs(user, &roles, &sources, &links, true, &mut desired);
            true
        } else {
            match self
                .remote_passive_sources(
                    store,
                    user,
                    &roles,
                    &following,
                    suspended.expect("remote scope"),
                )
                .await
            {
                Ok((sources, complete)) => {
                    self.add_passive_specs(user, &roles, &sources, &links, false, &mut desired);
                    complete
                }
                Err(error) if error.code == "connection_configuration_changed" => {
                    return Err(error);
                }
                Err(error) => {
                    log_executor_event(
                        "Remote Issue comment scope discovery deferred",
                        &[("code", error.code)],
                    );
                    false
                }
            }
        };
        let mut active = Vec::new();
        let existing: BTreeMap<_, _> = old
            .iter()
            .filter_map(|record| Some((record["id"].as_str()?, record)))
            .collect();
        let now = chrono::Utc::now().timestamp_millis();
        for (id, record) in &desired {
            // The active-page query deliberately omits history. Only look up
            // missing, currently desired sources to retain revocation backoff.
            let inactive = if !local && !existing.contains_key(id.as_str()) {
                store
                    .issue_comment_subscription(id)
                    .map_err(settings_error)?
            } else {
                None
            };
            if let Some(previous) = existing.get(id.as_str()).copied().or(inactive.as_ref()) {
                if previous["status"] == "active"
                    && same_activation(previous, &record["activation"])
                {
                    active.push((*previous).clone());
                    continue;
                }
                if !local && revoked_retry_pending(previous, &record["activation"], now) {
                    continue;
                }
            }
            active.push(
                store
                    .register_issue_comment_subscription(record)
                    .map_err(settings_error)?,
            );
        }
        for record in old
            .iter()
            .filter(|record| record["scope"] != "explicit" && record["status"] == "active")
        {
            let id = record["id"].as_str().unwrap_or_default();
            if desired.contains_key(id) {
                continue;
            }
            let role = roles.iter().find(|role| role["id"] == record["roleId"]);
            let scope = record["scope"].as_str().unwrap_or_default();
            if uses_legacy_mention(&record["source"], scope) {
                // Cloud mentions already enter the owner's Issue inbox. A
                // direct reply may leave a durable witness for pending feedback,
                // but that witness must never trigger another comment poll.
                if role
                    .and_then(|role| scope_boundary(role, &record["source"], scope))
                    .is_some_and(|boundary| same_activation(record, &json!(boundary)))
                {
                    continue;
                }
                store
                    .settle_issue_comment_subscription(record, "closed")
                    .map_err(settings_error)?;
                continue;
            }
            if !complete
                && role.is_some_and(|role| self.same_passive_configuration(user, role, record))
            {
                active.push(record.clone());
                continue;
            }
            if scope == "passive_following"
                && role.is_some_and(|role| self.same_passive_configuration(user, role, record))
            {
                // A successful inventory can omit a terminal Issue, a
                // reassignment, or an inaccessible source. Resolve the
                // distinction in the existing exact-feed batch before
                // closing the grant. This consumer is for confirmation only.
                let mut confirmation = record.clone();
                confirmation["confirmMissingFollowing"] = json!(true);
                active.push(confirmation);
                continue;
            }
            store
                .settle_issue_comment_subscription(record, "closed")
                .map_err(settings_error)?;
        }
        Ok(active)
    }

    fn same_passive_configuration(&self, user: i64, role: &Value, record: &Value) -> bool {
        let source = &record["source"];
        let scope = record["scope"].as_str().unwrap_or_default();
        if scope != "passive_following" {
            return scope_boundary(role, source, scope)
                .is_some_and(|boundary| same_activation(record, &json!(boundary)));
        }
        let Some(link) = record["taskId"]
            .as_str()
            .and_then(|task| self.local_task_link(task))
            .filter(|link| {
                task_owner(link, user, role["id"].as_str().unwrap_or_default())
                    && canonical_source(&link.runtime_handle["origin"], source)
                    && !self.archived_link_is_deleted(link)
            })
        else {
            return false;
        };
        let created =
            chrono::DateTime::from_timestamp_millis(link.created_at).map(|time| time.to_rfc3339());
        following_scopes(source).iter().any(|scope| {
            scope_boundary(role, source, scope).is_some_and(|boundary| {
                let boundary =
                    later_boundary(&json!(boundary), created.as_deref()).unwrap_or(boundary);
                same_activation(record, &json!(boundary))
            })
        })
    }

    fn still_has_following_grant(
        &self,
        subscription: &Value,
        roles: &[Value],
        page: &Value,
    ) -> bool {
        let source = &subscription["source"];
        let following = &page["following"];
        if !following.is_object() || following["projectId"] != source["projectId"] {
            return false;
        }
        let Some(role) = roles
            .iter()
            .find(|role| role["id"] == subscription["roleId"])
        else {
            return false;
        };
        let Some(user) = subscription["userId"].as_i64() else {
            return false;
        };
        let Some(link) = subscription["taskId"]
            .as_str()
            .and_then(|task| self.local_task_link(task))
        else {
            return false;
        };
        if !self.same_passive_configuration(user, role, subscription) {
            return false;
        }
        // Explicitly selected projects enter the inventory independently of
        // project-list visibility. The exact Issue grant still has to be
        // current, including when access is only through assignment.
        let project_visible =
            following["projectVisible"] == true || role["collaboration"]["allProjects"] != true;
        following_boundary(
            role,
            source,
            &link,
            project_visible,
            following["isParticipant"] == true,
        )
        .is_some_and(|boundary| same_activation(subscription, &json!(boundary)))
    }

    pub(super) fn observe_passive_follow_boundary(
        &self,
        store: &LocalTaskStore,
        subscription: &Value,
        roles: &[Value],
        page: &Value,
    ) -> Result<bool, AppIpcError> {
        let terminal = issue_is_terminal(&page["issueStatus"]);
        let confirming = subscription["confirmMissingFollowing"] == true;
        if subscription["scope"] != "passive_following" {
            return Ok(false);
        }
        let timestamp = |value: &Value| {
            value
                .as_str()
                .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
        };
        // The entire terminal interval may occur between polls, including
        // between scope discovery and the exact page. Rebase at the new
        // transition rather than receiving comments from the old grant.
        let observed_reopen = !terminal
            && timestamp(&page["following"]["terminalAt"])
                .zip(timestamp(&page["following"]["reopenedAt"]))
                .zip(timestamp(&subscription["activation"]))
                .is_some_and(|((closed, reopened), activation)| {
                    closed >= activation
                        && reopened >= closed
                        && reopened > activation
                        && reopened.with_timezone(&chrono::Utc) <= chrono::Utc::now()
                });
        if !terminal && !confirming && !observed_reopen {
            return Ok(false);
        }
        let same_grant = self.still_has_following_grant(subscription, roles, page);
        let reopened = observed_reopen && same_grant;
        let _guard = self
            .stand_in_lifecycle_gate
            .lock()
            .expect("stand-in lifecycle gate poisoned");
        // Older servers omit the exact transition projection. Stop their
        // terminal subscriptions, but never fabricate a historical timestamp.
        let settled =
            if reopened || (terminal && (same_grant || page.get("following").is_none())) {
                store.settle_terminal_issue_comment_subscription(
                    subscription,
                    &page["following"]["terminalAt"],
                )
            } else {
                store.settle_issue_comment_subscription(subscription, "closed")
            }
            .map_err(settings_error)?;
        if settled {
            if let Some(cache) = self
                .remote_comment_scope_cache
                .lock()
                .expect("comment scope cache lock poisoned")
                .as_mut()
                .filter(|entry| Some(entry.user) == subscription["userId"].as_i64())
            {
                cache
                    .sources
                    .active_assigned
                    .remove(&source_key(&subscription["source"]));
                if reopened {
                    cache.expires_at = Instant::now();
                }
            }
        }
        Ok(true)
    }

    fn add_passive_specs(
        &self,
        user: i64,
        roles: &[&Value],
        sources: &PassiveSources,
        links: &[RuntimeTaskLink],
        local: bool,
        desired: &mut BTreeMap<String, Value>,
    ) {
        let mut add = |role: &Value,
                       source: &Value,
                       scope: &str,
                       task: Option<&str>,
                       activation: String,
                       reopened_at: Option<&Value>| {
            let mut record = spec(user, &self.device_id, role, scope, source, task, activation);
            if let Some(reopened_at) = reopened_at {
                record["reopenedAt"] = reopened_at.clone();
            }
            desired.insert(
                LocalTaskStore::issue_comment_subscription_id(&record),
                record,
            );
        };
        for role in roles {
            for (rows, scopes) in [
                (&sources.projects, ["project_mention", "project_all"]),
                (
                    &sources.participating,
                    ["participating_mention", "participating_all"],
                ),
                (
                    &sources.independent,
                    ["independent_mention", "independent_all"],
                ),
            ] {
                for source in rows {
                    for scope in scopes {
                        if uses_legacy_mention(source, scope) {
                            continue;
                        }
                        if let Some(boundary) = scope_boundary(role, source, scope) {
                            add(role, source, scope, None, boundary, None);
                        }
                    }
                }
            }
            for link in links {
                let Some(source) = self.following_source_for_link(user, role, link, local) else {
                    continue;
                };
                let Some(assignment) = sources.active_assigned.get(&source_key(&source)) else {
                    continue;
                };
                if let Some(boundary) = following_boundary(
                    role,
                    &source,
                    link,
                    sources.contains_project(&source),
                    assignment["isParticipant"] == true,
                ) {
                    add(
                        role,
                        &source,
                        "passive_following",
                        Some(&link.local_task_id),
                        boundary,
                        Some(&assignment["reopenedAt"]),
                    );
                }
            }
        }
    }
}

fn includes_source(subscription: &Value, source: &Value) -> bool {
    let selected = &subscription["source"];
    selected["store"] == source["store"]
        && selected["projectId"] == source["projectId"]
        && (selected["kind"] == "project" || selected["id"] == source["id"])
}

fn comment_permission(issue: &Value, source: &Value) -> bool {
    issue["deleted_at"].is_null()
        && issue["metadata"]["archived"] != true
        && issue["metadata"]["archived_at"].is_null()
        && (source["store"] != "cloud" || issue["permissions"]["execute"] == true)
}

fn current_assignee(issue: &Value) -> Option<i64> {
    issue["assignee_user_id"]
        .as_i64()
        .or_else(|| issue["assignee_id"].as_i64())
}

fn role_directed(event: &Value, user: i64, role: &str, task: Option<&str>) -> bool {
    (event["replyToStandIn"]["taskId"].is_null() || task.is_some())
        && event_reply_to(event, user, role, task)
        || (event["replyToStandIn"].is_null() && event_mentions(event, user))
}

pub(in crate::runtime_work::handler) fn comment_can_wake(
    event: &Value,
    user: i64,
    role: &str,
    task: &str,
    directed: bool,
) -> bool {
    if event_from_role(event, user, role, Some(task)) {
        return false;
    }
    if event["generationSource"] == "human" && event["publicationSource"] == "human" {
        return true;
    }
    directed
        && event["generationSource"] == "ai"
        && (event["publicationSource"] == "human"
            || event["automationDepth"]
                .as_i64()
                .is_some_and(|depth| (0..=3).contains(&depth)))
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn is_comment_participant(
        &self,
        store: &LocalTaskStore,
        user: i64,
        source: &Value,
    ) -> Result<bool, AppIpcError> {
        let project = source["projectId"].as_str().unwrap_or_default();
        let issue = source["id"].as_str().unwrap_or_default();
        if source["store"] == "local" {
            return store
                .is_participating_issue(project, issue, &[0, user])
                .map_err(settings_error);
        }
        let path = super::super::stand_in_issue_training::issue_path(&[
            "v1",
            "loop-items",
            issue,
            "collaborators",
        ])?;
        let response = self.get_cloud_issue_as(user, &path).await?;
        if matches!(response.status().as_u16(), 403 | 404) {
            return Ok(false);
        }
        let rows = Self::read_runtime_response(reqwest::Method::GET, &path, response).await?;
        Ok(rows
            .as_array()
            .ok_or_else(|| invalid("Issue participants are unavailable"))?
            .iter()
            .any(|row| row["user_id"] == user))
    }

    fn passive_scope_config(
        &self,
        context: IssueFeedbackContext<'_>,
        source: &Value,
        scope: &str,
        event: Option<&Value>,
        participant: bool,
    ) -> Option<Value> {
        let IssueFeedbackContext { user, role, issue } = context;
        if !self.stand_in_role_runs_here(role) {
            return None;
        }
        let project = source["projectId"].as_str().unwrap_or_default();
        let storage = source["store"].as_str().unwrap_or_default();
        let scopes = if scope == "passive_following" {
            following_scopes(source)
        } else {
            std::slice::from_ref(&scope)
        };
        if scope == "passive_following"
            && (current_assignee(issue) != Some(user) || issue_is_terminal(&issue["status"]))
        {
            return None;
        }
        for scope in scopes {
            let Some(boundary) = scope_boundary(role, source, scope) else {
                continue;
            };
            if event.is_some_and(|event| !event_after(event, &json!(boundary))) {
                continue;
            }
            let mut config = project_role(role, user, project, storage);
            if scope.starts_with("participating_") {
                if !participant {
                    continue;
                }
                config["tags"] = collaboration_scope_tags(role, "participating").clone();
            } else if storage == "independent" {
                config["projectId"] = Value::Null;
                config["tags"] = collaboration_scope_tags(role, "independent").clone();
            }
            config["enabledAfter"] = json!(boundary);
            if config["handlingPolicy"]["automatic"] != true
                || !super::super::personal_stand_in::issue_tags_match(&config, issue)
            {
                continue;
            }
            return Some(config);
        }
        None
    }

    async fn passive_comment_config(
        &self,
        store: &LocalTaskStore,
        context: IssueFeedbackContext<'_>,
        source: &Value,
        scope: &str,
        event: Option<&Value>,
    ) -> Result<Option<Value>, AppIpcError> {
        let IssueFeedbackContext { user, role, issue } = context;
        if !comment_permission(issue, source) {
            return Ok(None);
        }
        let participant = if scope.starts_with("participating_")
            || (scope == "passive_following"
                && source["store"] != "independent"
                && role_receives_participating_issues(role))
        {
            self.is_comment_participant(store, user, source).await?
        } else {
            false
        };
        Ok(self.passive_scope_config(context, source, scope, event, participant))
    }

    pub(in crate::runtime_work::handler) fn directed_reply_task(
        &self,
        event: &Value,
        user: i64,
        role: &str,
    ) -> Option<String> {
        let actor = &event["replyToStandIn"];
        let task = actor["taskId"].as_str()?;
        if !event_reply_to(event, user, role, Some(task)) {
            return None;
        }
        if actor["deviceId"]
            .as_str()
            .is_some_and(|device| !self.stand_in_device_runs_here(device))
        {
            return None;
        }
        self.local_task_link(task)
            .filter(|link| task_owner(link, user, role))
            .map(|link| link.local_task_id)
            .or_else(|| {
                self.store
                    .is_deleted_archived_task_id(task)
                    .then(|| task.to_owned())
            })
    }

    pub(in crate::runtime_work::handler) async fn passive_issue_comment_delivery(
        &self,
        _store: &LocalTaskStore,
        user: i64,
        role: &Value,
        subscription: &Value,
        event: &Value,
    ) -> Result<Option<Value>, AppIpcError> {
        let source = event_source(event);
        if !includes_source(subscription, &source)
            || !event_after(event, &subscription["activation"])
        {
            return Ok(None);
        }
        let issue = json!({"id":event["issueId"],"tags":event["issueTags"],"status":event["issueStatus"],"assignee_user_id":event["assigneeUserId"]});
        let scope = subscription["scope"].as_str().unwrap_or_default();
        let participant = event["isParticipant"]
            .as_bool()
            .unwrap_or(scope.starts_with("participating_"));
        let context = IssueFeedbackContext {
            user,
            role,
            issue: &issue,
        };
        let Some(config) =
            self.passive_scope_config(context, &source, scope, Some(event), participant)
        else {
            return Ok(None);
        };
        Ok(self.passive_delivery_for_config(user, role, subscription, event, &config, &issue))
    }

    fn passive_delivery_for_config(
        &self,
        user: i64,
        role: &Value,
        subscription: &Value,
        event: &Value,
        config: &Value,
        issue: &Value,
    ) -> Option<Value> {
        let source = event_source(event);
        if !includes_source(subscription, &source)
            || !event_after(event, &subscription["activation"])
        {
            return None;
        }
        let role_id = role["id"].as_str().unwrap_or_default();
        let scope = subscription["scope"].as_str().unwrap_or_default();
        let direct_task = self.directed_reply_task(event, user, role_id);
        let directed = role_directed(event, user, role_id, direct_task.as_deref());
        if scope.ends_with("_mention") && !directed {
            return None;
        }
        let mut task = self.stand_in_task_id(config, issue);
        if scope == "passive_following" && subscription["taskId"] != task {
            return None;
        }
        if let Some(direct_task) = direct_task {
            task = direct_task;
        }
        if !comment_can_wake(event, user, role_id, &task, directed) {
            return None;
        }
        let (reason, priority) = if event_reply_to(event, user, role_id, Some(&task)) {
            ("reply", 4)
        } else if directed {
            ("mention", 3)
        } else if scope == "passive_following" {
            ("following", 2)
        } else {
            ("all", 1)
        };
        let aggregate = !directed && !immediate_policy(&config["handlingPolicy"]);
        let not_before = if !aggregate {
            0
        } else {
            feedback_time(event).saturating_add(aggregation_ms())
        };
        Some(
            json!({"taskId":task,"roleId":role_id,"event":event,"reason":reason,"priority":priority,"aggregate":aggregate,"notBefore":not_before}),
        )
    }

    pub(in crate::runtime_work::handler) async fn validate_passive_feedback_delivery(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        subscription: &Value,
        feedback: &Value,
        issue: &Value,
    ) -> Result<bool, AppIpcError> {
        let event = &feedback["event"];
        let source = event_source(event);
        let scope = subscription["scope"].as_str().unwrap_or_default();
        let context = IssueFeedbackContext { user, role, issue };
        let Some(config) = self
            .passive_comment_config(store, context, &source, scope, Some(event))
            .await?
        else {
            return Ok(false);
        };
        Ok(self.valid_feedback_target(user, role, subscription, feedback, &config, issue))
    }

    pub(super) fn valid_passive_feedback_with_participant(
        &self,
        user: i64,
        role: &Value,
        subscription: &Value,
        feedback: &Value,
        issue: &Value,
        participant: bool,
    ) -> bool {
        let event = &feedback["event"];
        let source = event_source(event);
        if !comment_permission(issue, &source) {
            return false;
        }
        self.passive_scope_config(
            IssueFeedbackContext { user, role, issue },
            &source,
            subscription["scope"].as_str().unwrap_or_default(),
            Some(event),
            participant,
        )
        .is_some_and(|config| {
            self.valid_feedback_target(user, role, subscription, feedback, &config, issue)
        })
    }

    fn valid_feedback_target(
        &self,
        user: i64,
        role: &Value,
        subscription: &Value,
        feedback: &Value,
        config: &Value,
        issue: &Value,
    ) -> bool {
        self.passive_delivery_for_config(
            user,
            role,
            subscription,
            &feedback["event"],
            config,
            issue,
        )
        .is_some_and(|delivery| {
            delivery["taskId"] == feedback["taskId"]
                || (feedback["taskId"]
                    == super::super::stand_in::stand_in_issue_identity(config, issue)
                    && self
                        .store
                        .issue_conversation(feedback["taskId"].as_str().unwrap_or_default())
                        .as_deref()
                        == delivery["taskId"].as_str())
        })
    }

    pub(in crate::runtime_work::handler) async fn dispatch_passive_issue_feedback(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        feedback: &Value,
        issue: &Value,
    ) -> Result<bool, AppIpcError> {
        let task = super::super::stand_in_tasks::required(feedback, "taskId")?;
        let event = &feedback["event"];
        let source = event_source(event);
        if !comment_permission(issue, &source) {
            return Err(denied("Issue execution permission is unavailable"));
        }
        let Some(witnesses) = feedback["subscriptions"].as_array() else {
            return Ok(false);
        };
        let participant =
            if source["store"] != "independent" && role_receives_participating_issues(role) {
                self.is_comment_participant(store, user, &source).await?
            } else {
                false
            };
        let mut selected = None;
        let mut priority = 0;
        let context = IssueFeedbackContext { user, role, issue };
        for witness in witnesses {
            let Some(id) = witness["id"].as_str() else {
                continue;
            };
            let Some(subscription) = store
                .issue_comment_subscription(id)
                .map_err(settings_error)?
                .filter(|subscription| {
                    subscription["status"] == "active"
                        && subscription["activation"] == witness["activation"]
                        && subscription["roleId"] == role["id"]
                        && subscription["scope"] != "explicit"
                })
            else {
                continue;
            };
            let scope = subscription["scope"].as_str().unwrap_or_default();
            let Some(config) =
                self.passive_scope_config(context, &source, scope, Some(event), participant)
            else {
                continue;
            };
            if let Some(delivery) = self
                .passive_delivery_for_config(user, role, &subscription, event, &config, issue)
                .filter(|delivery| delivery["taskId"] == task)
            {
                let candidate = delivery["priority"].as_i64().unwrap_or_default();
                if candidate > priority {
                    priority = candidate;
                    selected = Some((config, scope.to_owned(), delivery["reason"].clone()));
                }
            }
        }
        let Some((mut config, scope, reason)) = selected else {
            return Err(denied("Issue comment grant was withdrawn"));
        };
        if self.stand_in_task_id(&config, issue) != task
            || self.store.is_deleted_archived_task_id(task)
        {
            return Ok(false);
        }
        let comment = super::super::stand_in_tasks::required(event, "commentId")?;
        let binding =
            json!({"humanAssignmentId":feedback_binding(feedback),"triggerCommentId":comment});
        if self.stand_in_assignment_is_handled(&config, task, &binding) {
            return Ok(true);
        }
        if self.local_task_link(task).is_some() {
            return Ok(false);
        }
        config["triggerCommentId"] = json!(comment);
        config["triggerMessage"] = event["body"].clone();
        config["intakeRouted"] = json!(true);
        config["feedbackScope"] = json!(scope);
        config["feedbackReason"] = reason;
        config["issueFeedbackId"] = feedback["id"].clone();
        if source["store"] == "local" {
            self.start_local_stand_in(&config, issue, &binding).await?;
        } else {
            let gate = self.task_send_gate(&format!(
                "stand-in-issue:{}:{}",
                source["projectId"].as_str().unwrap_or_default(),
                source["id"].as_str().unwrap_or_default()
            ));
            let _guard = gate.lock().await;
            if self.local_task_link(task).is_some() {
                return Ok(false);
            }
            if source["store"] == "cloud" {
                let path = super::super::stand_in_issue_training::issue_path(&[
                    "v1",
                    "loop-items",
                    source["id"].as_str().unwrap_or_default(),
                    "tasks",
                ])?;
                let response = self.get_cloud_issue_as(user, &path).await?;
                let tasks =
                    Self::read_runtime_response(reqwest::Method::GET, &path, response).await?;
                if !self.use_stand_in_issue_reservation(&config, issue, &tasks)? {
                    return Ok(false);
                }
            }
            self.execute_stand_in_task(&config, issue, &binding).await?;
        }
        Ok(self.stand_in_assignment_is_handled(
            &config,
            &self.stand_in_task_id(&config, issue),
            &binding,
        ))
    }

    pub(in crate::runtime_work::handler) async fn validate_passive_comment_followup(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        origin: &Value,
        require_active_issue: bool,
    ) -> Result<(), AppIpcError> {
        let source = issue_source(
            origin["loopItemId"].as_str().unwrap_or_default(),
            origin["cloudProjectId"].as_str(),
            origin["projectStore"].as_str().unwrap_or_default(),
        );
        let issue = self.read_feedback_issue(store, user, &source).await?;
        super::super::stand_in_processing::validate_followup_issue_lifecycle(
            &issue,
            require_active_issue,
        )?;
        self.validate_passive_comment_origin(store, user, role, origin, &issue)
            .await
    }

    pub(in crate::runtime_work::handler) async fn validate_passive_comment_origin(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        origin: &Value,
        issue: &Value,
    ) -> Result<(), AppIpcError> {
        let source = issue_source(
            origin["loopItemId"].as_str().unwrap_or_default(),
            origin["cloudProjectId"].as_str(),
            origin["projectStore"].as_str().unwrap_or_default(),
        );
        let scope = origin["feedbackScope"].as_str().unwrap_or_default();
        let context = IssueFeedbackContext { user, role, issue };
        if self
            .passive_comment_config(store, context, &source, scope, None)
            .await?
            .is_none()
        {
            return Err(denied("Issue comment scope is no longer enabled"));
        }
        Ok(())
    }

    pub(in crate::runtime_work::handler) async fn queue_legacy_directed_reply(
        &self,
        store: &LocalTaskStore,
        user: i64,
        role: &Value,
        issue: &Value,
        event: &Value,
    ) -> Result<Option<bool>, AppIpcError> {
        let role_id = role["id"].as_str().unwrap_or_default();
        let Some(target) = self.directed_reply_task(event, user, role_id) else {
            return Ok(None);
        };
        let source = event_source(event);
        let context = IssueFeedbackContext { user, role, issue };
        let mut selected = None;
        for scope in ["project_mention", "participating_mention"] {
            let Some(config) = self
                .passive_comment_config(store, context, &source, scope, Some(event))
                .await?
            else {
                continue;
            };
            if self.stand_in_task_id(&config, issue) == target {
                return Ok(None);
            }
            let Some(boundary) = scope_boundary(role, &source, scope) else {
                continue;
            };
            let selected_source = if scope == "project_mention" {
                project_source(source["projectId"].as_str().unwrap_or_default(), "cloud")
            } else {
                source.clone()
            };
            let record = spec(
                user,
                &self.device_id,
                role,
                scope,
                &selected_source,
                None,
                boundary,
            );
            let Some(delivery) = self
                .passive_delivery_for_config(user, role, &record, event, &config, issue)
                .filter(|delivery| delivery["taskId"] == target)
            else {
                continue;
            };
            selected = Some((record, delivery));
            break;
        }
        let Some((record, delivery)) = selected else {
            return Ok(Some(true));
        };
        let subscription = store
            .register_issue_comment_subscription(&record)
            .map_err(settings_error)?;
        if !event_after(event, &subscription["activation"]) {
            return Ok(Some(true));
        }
        if !store
            .queue_issue_feedback(&subscription, &delivery)
            .map_err(settings_error)?
        {
            return Err(AppIpcError::new(
                "stand_in_settings",
                "Issue reply activation changed while queueing",
            ));
        }
        Ok(Some(true))
    }
}
