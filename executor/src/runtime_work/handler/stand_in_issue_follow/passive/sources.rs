//! Discover current comment sources through existing Issue and project access.
use super::*;
use crate::runtime_work::handler::runtime_owner::connection_owner_key;
use std::collections::BTreeSet;

const INDEPENDENT_UNAUTHORIZED_RETRY_MS: u64 = 5 * 60_000;

fn remote_configuration_key(roles: &[&Value], following: &BTreeSet<String>) -> String {
    let scopes: Vec<_> = roles
        .iter()
        .filter(|role| {
            uses_comments(role, "project", "cloud")
                || uses_comments(role, "participating", "cloud")
                || uses_comments(role, "independent", "independent")
        })
        .map(|role| {
            json!([
                role["id"],
                role["collaboration"],
                role["enabledAfter"],
                role["projectBoundaries"],
                role["participatingIssuesEnabledAfter"],
                role["independentIssuesEnabledAfter"],
                role["issueCommentBoundaries"],
                role["issueTriggerBoundaries"]
            ])
        })
        .collect();
    LocalTaskStore::coordination_event_version(&json!([scopes, following]))
}

fn selected_cloud_projects(roles: &[&Value]) -> BTreeSet<String> {
    roles
        .iter()
        .filter(|role| {
            uses_comments(role, "project", "cloud") && role["collaboration"]["allProjects"] != true
        })
        .flat_map(|role| {
            role["collaboration"]["projects"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |project| {
                    let id = project["id"].as_str()?;
                    (project["store"] == "cloud" && role_project_matches(role, id, "cloud"))
                        .then(|| id.to_owned())
                })
        })
        .collect()
}

fn include_selected_projects(
    mut sources: PassiveSources,
    mut selected: BTreeSet<String>,
) -> PassiveSources {
    for source in &sources.projects {
        if let Some(id) = source["id"].as_str() {
            selected.remove(id);
        }
    }
    sources
        .projects
        .extend(selected.into_iter().map(|id| project_source(&id, "cloud")));
    sources
}

impl RuntimeWorkRpcHandler {
    pub(super) fn local_passive_sources(
        &self,
        store: &LocalTaskStore,
        user: i64,
        roles: &[&Value],
        following: bool,
    ) -> Result<PassiveSources, AppIpcError> {
        let mut result = PassiveSources::default();
        let participating = roles.iter().any(|role| {
            role_receives_participating_issues(role)
                && (IssueIntakeTrigger::Mention.matches(role, "participatingTrigger")
                    || issue_comment_mode_enabled_after(role, "participatingCommentMode", "all")
                        .is_some())
        });
        let projects = roles.iter().any(|role| {
            uses_comments(role, "project", "local")
                && (role["collaboration"]["allProjects"] == true
                    || role["collaboration"]["projects"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|row| row["store"] == "local")))
        });
        if !participating && !projects && !following {
            return Ok(result);
        }
        self.verify_local_stand_in_owner(user)?;
        if following {
            for (id, project, history, participant) in store
                .active_assigned_issue_sources(user)
                .map_err(settings_error)?
            {
                let source = issue_source(&id, Some(&project), "local");
                result.active_assigned.insert(
                    source_key(&source),
                    json!({"reopenedAt":last_reopened_at(&history),"isParticipant":participant}),
                );
            }
        }
        for project in store.list_projects().map_err(settings_error)? {
            if !is_native_project(&project.metadata["task_provider"]) {
                continue;
            }
            result.projects.push(project_source(&project.id, "local"));
            if participating {
                for issue in store
                    .participating_issue_ids(&project.id, &[0, user])
                    .map_err(settings_error)?
                {
                    result
                        .participating
                        .push(issue_source(&issue, Some(&project.id), "local"));
                }
            }
        }
        Ok(result)
    }

    pub(super) async fn remote_passive_sources(
        &self,
        store: &LocalTaskStore,
        user: i64,
        roles: &[&Value],
        following: &BTreeSet<String>,
        suspended: &BTreeSet<String>,
    ) -> Result<(PassiveSources, bool), AppIpcError> {
        let selected = selected_cloud_projects(roles);
        let projects = roles.iter().any(|role| {
            uses_comments(role, "project", "cloud") && role["collaboration"]["allProjects"] == true
        });
        let participating = roles.iter().any(|role| {
            role_receives_participating_issues(role)
                && issue_comment_mode_enabled_after(role, "participatingCommentMode", "all")
                    .is_some()
        });
        let independent_all = roles.iter().any(|role| {
            role["collaboration"]["includeIndependentIssues"] == true
                && (IssueIntakeTrigger::Mention.matches(role, "independentTrigger")
                    || issue_comment_mode_enabled_after(role, "independentCommentMode", "all")
                        .is_some())
        });
        let independent_following = following.contains("independent");
        let cloud_following = following.contains("cloud");
        if !projects
            && !participating
            && !independent_all
            && !independent_following
            && !cloud_following
        {
            *self
                .remote_comment_scope_cache
                .lock()
                .expect("comment scope cache lock poisoned") = None;
            return Ok((
                include_selected_projects(PassiveSources::default(), selected),
                true,
            ));
        }
        let connection = self.require_runtime_connection()?;
        let owner = connection_owner_key(&connection);
        let configuration = remote_configuration_key(roles, following);
        let previous = {
            let mut cache = self
                .remote_comment_scope_cache
                .lock()
                .expect("comment scope cache lock poisoned");
            if cache.as_ref().is_some_and(|entry| {
                entry.user != user || entry.owner != owner || entry.configuration != configuration
            }) {
                *cache = None;
            }
            cache.clone()
        };
        let previous = match previous {
            Some(entry) if Instant::now() < entry.expires_at => {
                return Ok((
                    include_selected_projects(entry.sources, selected),
                    entry.independent_retry_at.is_none(),
                ));
            }
            expired => expired,
        };
        if self.connected_runtime_user(&connection).await? != user {
            return Err(denied(
                "The requested owner must match the connected account",
            ));
        }
        // Retain known candidate IDs if a refresh fails. Backend feed and
        // delivery authorization are still current, including on idle ticks.
        let mut independent_retry_at = previous
            .as_ref()
            .and_then(|entry| entry.independent_retry_at)
            .filter(|deadline| *deadline > Instant::now());
        let mut result = previous.map(|entry| entry.sources).unwrap_or_default();
        let mut refresh_failed = false;
        if projects {
            match Self::discover_cloud_project_sources(&connection).await {
                Ok(rows) => result.projects = rows,
                Err(error) => {
                    refresh_failed = true;
                    log_executor_event(
                        "Project comment scope discovery deferred",
                        &[("code", error.code)],
                    );
                }
            }
        }
        if participating {
            match Self::discover_cloud_issue_sources(&connection, "participating").await {
                Ok(rows) => result.participating = rows,
                Err(error) => {
                    refresh_failed = true;
                    log_executor_event(
                        "Participating comment scope discovery deferred",
                        &[("code", error.code)],
                    );
                }
            }
        }
        if cloud_following {
            match Self::discover_cloud_issue_sources(&connection, "following").await {
                Ok(rows) => {
                    result
                        .active_assigned
                        .retain(|(storage, _, _), _| storage != "cloud");
                    result.active_assigned.extend(rows.into_iter().map(|row| (source_key(&row), json!({"reopenedAt":row["reopenedAt"],"isParticipant":row["isParticipant"]}))));
                }
                Err(error) => {
                    refresh_failed = true;
                    log_executor_event(
                        "Active Issue assignment discovery deferred",
                        &[("code", error.code)],
                    );
                }
            }
        }
        if (independent_all || independent_following) && independent_retry_at.is_none() {
            match Self::discover_independent_comment_sources(&connection, independent_all).await {
                Ok(rows) => {
                    result.independent.clear();
                    result
                        .active_assigned
                        .retain(|(storage, _, _), _| storage != "independent");
                    for row in rows {
                        let source = issue_source(
                            row["id"].as_str().unwrap_or_default(),
                            None,
                            "independent",
                        );
                        if independent_following
                            && row["assignee_id"] == user
                            && !issue_is_terminal(&row["status"])
                        {
                            result.active_assigned.insert(source_key(&source), json!({"reopenedAt":last_reopened_at(&row["metadata"]["status_history"])}));
                        }
                        if independent_all {
                            result.independent.push(source);
                        }
                    }
                }
                Err(error) => {
                    if let Some(delay) = error.retry_after_ms {
                        independent_retry_at = Some(Instant::now() + Duration::from_millis(delay));
                    } else {
                        refresh_failed = true;
                    }
                    log_executor_event(
                        "Independent comment scope discovery deferred",
                        &[("code", error.code)],
                    );
                }
            }
        }
        let verified_user = self.connected_runtime_user(&connection).await?;
        let current = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let identities = stand_in_identities(&current);
        let current_roles: Vec<_> = identities
            .iter()
            .filter(|role| {
                role["enabled"] == true
                    && role["collaboration"]["enabled"] == true
                    && self.stand_in_role_runs_here(role)
                    && !role["id"].as_str().is_some_and(|id| suspended.contains(id))
            })
            .collect();
        let current_following =
            self.following_stores(user, &current_roles, &self.local_task_links(true), false);
        if verified_user != user
            || self
                .backend_connection_snapshot()?
                .as_ref()
                .map(connection_owner_key)
                != Some(owner)
            || !current["lifecycle"]["status"].is_null()
            || remote_configuration_key(&current_roles, &current_following) != configuration
        {
            return Err(AppIpcError::new(
                "connection_configuration_changed",
                "Issue comment scope changed during discovery",
            ));
        }
        // A session-only list can reject a credential that still authorizes other
        // feeds. Keep its cooldown across unrelated refresh failures and never
        // treat missing candidates as confirmed removals while it is deferred.
        if !refresh_failed || independent_retry_at.is_some() {
            let now = Instant::now();
            let expires_at = if refresh_failed {
                now
            } else {
                now + REMOTE_SCOPE_REFRESH_INTERVAL
            };
            *self
                .remote_comment_scope_cache
                .lock()
                .expect("comment scope cache lock poisoned") = Some(RemoteCommentScopeCache {
                user,
                owner,
                configuration,
                expires_at: independent_retry_at.map_or(expires_at, |at| at.min(expires_at)),
                independent_retry_at,
                sources: result.clone(),
            });
        }
        Ok((
            include_selected_projects(result, selected),
            !refresh_failed && independent_retry_at.is_none(),
        ))
    }

    pub(in crate::runtime_work::handler) fn invalidate_remote_comment_source(
        &self,
        user: i64,
        source: &Value,
    ) {
        let mut cache = self
            .remote_comment_scope_cache
            .lock()
            .expect("comment scope cache lock poisoned");
        let Some(entry) = cache.as_mut().filter(|entry| entry.user == user) else {
            return;
        };
        for sources in [
            &mut entry.sources.projects,
            &mut entry.sources.participating,
            &mut entry.sources.independent,
        ] {
            let before = sources.len();
            sources.retain(|candidate| candidate != source);
            if sources.len() != before {
                entry.expires_at = Instant::now();
            }
        }
        if entry
            .sources
            .active_assigned
            .remove(&source_key(source))
            .is_some()
        {
            entry.expires_at = Instant::now();
        }
    }

    async fn discover_cloud_project_sources(
        connection: &ConnectionConfig,
    ) -> Result<Vec<Value>, AppIpcError> {
        let value =
            Self::runtime_http_on(connection, reqwest::Method::GET, "/v1/cloud-projects", None)
                .await?;
        let rows = value["items"]
            .as_array()
            .ok_or_else(|| invalid("Cloud project discovery is incomplete"))?;
        Ok(rows
            .iter()
            .filter(|row| is_native_project(&row["task_provider"]))
            .filter_map(|row| Some(project_source(row["id"].as_str()?, "cloud")))
            .collect())
    }

    async fn discover_cloud_issue_sources(
        connection: &ConnectionConfig,
        scope: &str,
    ) -> Result<Vec<Value>, AppIpcError> {
        let mut sources = Vec::new();
        let mut cursor = Value::Null;
        loop {
            let response = Self::runtime_http_on(connection, reqwest::Method::POST,"/v1/stand-in-issue-events",Some(&json!({"comments":{"sources":[],"limit":100,"discover":{"scope":scope,"after":cursor}}}))).await?;
            let value = Self::issue_comment_poll_page(&response)?;
            for row in value["items"]
                .as_array()
                .ok_or_else(|| invalid("Participating Issue discovery is incomplete"))?
            {
                let (Some(issue), Some(project)) = (row["id"].as_str(), row["projectId"].as_str())
                else {
                    return Err(invalid("Participating Issue identity is invalid"));
                };
                let mut source = issue_source(issue, Some(project), "cloud");
                if scope == "following" {
                    source["reopenedAt"] = row["reopenedAt"].clone();
                    source["isParticipant"] = row["isParticipant"].clone();
                }
                sources.push(source);
            }
            let next = &value["nextCursor"];
            if next.is_null() {
                break;
            }
            if !next.is_string() || *next == cursor {
                return Err(invalid("Participating Issue cursor did not advance"));
            }
            cursor = next.clone();
        }
        Ok(sources)
    }

    async fn discover_independent_comment_sources(
        connection: &ConnectionConfig,
        all: bool,
    ) -> Result<Vec<Value>, AppIpcError> {
        let mut sources = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut url = url::Url::parse("http://local/v1/personal-issues").unwrap();
            url.query_pairs_mut()
                .append_pair("scope", if all { "participating" } else { "assigned" })
                .append_pair("include_completed", if all { "true" } else { "false" });
            if let Some(cursor) = &cursor {
                url.query_pairs_mut().append_pair("cursor", cursor);
            }
            let path = &url[url::Position::BeforePath..];
            let response =
                Self::runtime_request_on(connection, reqwest::Method::GET, path, None).await?;
            let unauthorized = response.status() == reqwest::StatusCode::UNAUTHORIZED;
            let value = Self::read_runtime_response(reqwest::Method::GET, path, response)
                .await
                .map_err(|error| {
                    if unauthorized {
                        error.with_retry_after_ms(INDEPENDENT_UNAUTHORIZED_RETRY_MS)
                    } else {
                        error
                    }
                })?;
            for row in value["items"]
                .as_array()
                .ok_or_else(|| invalid("Independent Issue discovery is incomplete"))?
            {
                row["id"]
                    .as_str()
                    .ok_or_else(|| invalid("Independent Issue identity is invalid"))?;
                sources.push(row.clone());
            }
            let next = value["next_cursor"].as_str().map(str::to_owned);
            if next.is_none() {
                break;
            }
            if next == cursor {
                return Err(invalid("Independent Issue cursor did not advance"));
            }
            cursor = next;
        }
        Ok(sources)
    }
}
