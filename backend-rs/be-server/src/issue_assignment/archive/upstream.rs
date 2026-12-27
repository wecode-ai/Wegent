// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::config::AuthConfig;
use brz_http::RequestHttp;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
use wegent_project_coordination::{
    board_snapshot::{external_provider as provider, repository::ProjectRow},
    cloud_projects::role_for_priority,
    loop_item_pages::{PageIssue, projection::issue_response_with_on},
};

#[derive(Default)]
pub(super) struct Closed {
    project: Option<ProjectRow>,
    numbers: Vec<i64>,
    pub(super) restoring: bool,
}
impl Closed {
    pub(super) fn invalidate(&self, issue_page_cache: &IssuePageCache) {
        if let Some(project) = &self.project {
            issue_page_cache.invalidate_project(&project.id);
        }
    }
    pub(super) async fn compensate(
        self,
        auth_config: &AuthConfig,
        issue_page_cache: &IssuePageCache,
        http: &RequestHttp<'_>,
    ) {
        if let Some(project) = &self.project {
            for number in self.numbers.iter().rev() {
                if provider::set_issue_closed(
                    http,
                    &auth_config.jwt_key,
                    project,
                    *number,
                    self.restoring,
                )
                .await
                .is_err()
                {
                    tracing::warn!("Failed to compensate external Issue state change");
                }
            }
            self.invalidate(issue_page_cache);
        }
    }
}
struct Node {
    id: String,
    parent: Option<String>,
    number: i64,
    editable: bool,
}
fn subtree<'a>(nodes: &'a [Node], id: &str) -> Option<Vec<&'a Node>> {
    let mut children = std::collections::HashMap::<&str, Vec<&Node>>::new();
    for node in nodes {
        if let Some(parent) = node.parent.as_deref() {
            children.entry(parent).or_default().push(node);
        }
    }
    let mut ordered = vec![nodes.iter().find(|node| node.id == id)?];
    let mut seen = BTreeSet::new();
    let mut i = 0;
    while i < ordered.len() {
        let current = ordered[i];
        if !current.editable || !seen.insert(&current.id) {
            return None;
        }
        if let Some(entries) = children.remove(current.id.as_str()) {
            ordered.extend(entries);
        }
        i += 1;
    }
    Some(ordered)
}
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn archive(
    tx: &mut MysqlTransactionService,
    callbacks: &dyn ExecutionCancellations,
    auth: &AuthConfig,
    http: &RequestHttp<'_>,
    id: &str,
    actor: i32,
    project: ProjectRow,
    closed: &mut Closed,
) -> Result<Completion<Effects>, FastApiError> {
    let (key, _, nodes) = load(tx, auth, http, actor, &project, false).await?;
    let tree = subtree(&nodes, id).ok_or_else(HttpError::todo_not_found)?;
    let ids = tree
        .iter()
        .map(|node| quote(&node.id))
        .collect::<Vec<_>>()
        .join(", ");
    let mut effects = Effects::default();
    collect_bindings(tx, &mut effects, key, actor, &ids).await?;
    let project = closed.project.insert(project);
    for node in tree.iter().rev() {
        provider::set_issue_closed(http, &auth.jwt_key, project, node.number, true).await?;
        closed.numbers.push(node.number);
    }
    for node in tree {
        let rows:Vec<ExecutionRow>=tx.fetch_all(format!("SELECT {} FROM loop_item_executions WHERE loop_item_executions.loop_item_id = {} AND loop_item_executions.status IN ({}) FOR UPDATE",execution_columns(),quote(&node.id),cancellable()),()).await.map_err(assignment_write_error)?;
        effects
            .cancel(
                tx,
                callbacks,
                rows.into_iter().map(Execution::from).collect(),
            )
            .await
            .map_err(assignment_write_error)?;
    }
    Ok(Completion::Commit(effects))
}

#[test]
fn close_children_first_and_deny_hidden_descendants() {
    let mut nodes = [
        ("root", None),
        ("a", Some("root")),
        ("b", Some("root")),
        ("sub", Some("a")),
    ]
    .map(|(id, parent)| Node {
        id: id.into(),
        parent: parent.map(String::from),
        number: 1,
        editable: true,
    });
    assert_eq!(
        subtree(&nodes, "root")
            .unwrap()
            .iter()
            .rev()
            .map(|n| n.id.as_str())
            .collect::<Vec<_>>(),
        ["sub", "b", "a", "root"]
    );
    nodes[3].editable = false;
    assert!(subtree(&nodes, "root").is_none());
    assert!(subtree(&nodes, "b").is_some());
}

async fn load(
    tx: &mut MysqlTransactionService,
    auth_config: &AuthConfig,
    http: &RequestHttp<'_>,
    actor: i32,
    project: &ProjectRow,
    restoring: bool,
) -> Result<(i64, String, Vec<Node>), FastApiError> {
    let key = project
        .id
        .parse::<i64>()
        .map_err(|_| HttpError::cloud_project_not_found())?;
    let access =
        crate::project_activity_comments::project_access_details_on(&mut &mut *tx, key, actor)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::cloud_project_not_found)?;
    let role = role_for_priority(access.priority)
        .filter(|r| members::has_permission(r, "Viewer"))
        .ok_or_else(HttpError::insufficient_permission)?;
    let values = provider::list_issue_values_by_state(
        http,
        &auth_config.jwt_key,
        project,
        if restoring {
            "closed"
        } else {
            provider::open_state(&project.task_provider())
        },
    )
    .await
    .map_err(|err| {
        FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            format!("Provider request failed: {err}"),
        )
    })?;
    let mut nodes = vec![];
    for value in values {
        let issue: PageIssue =
            serde_json::from_value(value).map_err(|_| FastApiError::internal())?;
        let item = issue_response_with_on(
            &mut &mut *tx,
            project,
            role,
            actor,
            &issue,
            false,
            false,
            None,
        )
        .await
        .map_err(assignment_write_error)?
        .into_loop_items();
        nodes.push(Node {
            id: item.id,
            parent: item.parent_id,
            number: issue.number(),
            editable: item.can_edit,
        });
    }

    Ok((key, role.to_owned(), nodes))
}
pub(super) async fn restore(
    tx: &mut MysqlTransactionService,
    auth_config: &AuthConfig,
    http: &RequestHttp<'_>,
    id: &str,
    actor: i32,
    project: ProjectRow,
    changes: &mut Closed,
) -> Result<Completion<Value>, FastApiError> {
    let (_, role, nodes) = load(tx, auth_config, http, actor, &project, true).await?;
    let tree = subtree(&nodes, id).ok_or_else(HttpError::todo_not_found)?;
    if tree[0]
        .parent
        .as_ref()
        .is_some_and(|p| nodes.iter().any(|n| &n.id == p))
    {
        return Err(super::restore::root_only());
    }
    changes.restoring = true;
    let project = changes.project.insert(project);
    let mut items = Vec::with_capacity(tree.len());
    for node in tree {
        let updated =
            provider::set_issue_closed(http, &auth_config.jwt_key, project, node.number, false)
                .await?;
        changes.numbers.push(node.number);
        let issue: PageIssue =
            serde_json::from_value(updated).map_err(|_| FastApiError::internal())?;
        let item = issue_response_with_on(
            &mut &mut *tx,
            project,
            &role,
            actor,
            &issue,
            false,
            false,
            None,
        )
        .await
        .map_err(assignment_write_error)?
        .into_loop_items();
        items.push(item);
    }
    Ok(Completion::Commit(serde_json::json!({"items":items})))
}
