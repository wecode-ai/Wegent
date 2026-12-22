// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use brz_http::RequestHttp;
use wegent_project_coordination::{
    board_snapshot::{external_provider as provider, repository::ProjectRow},
    cloud_projects::role_for_priority,
    loop_item_pages::{PageIssue, projection::issue_response_with_on},
};

#[derive(Default)]
pub(super) struct Closed {
    project: Option<ProjectRow>,
    numbers: Vec<i64>,
}
impl Closed {
    pub(super) fn invalidate(&self, state: &AppState) {
        if let Some(project) = &self.project {
            state.issue_page_cache.invalidate_project(&project.id);
        }
    }
    pub(super) async fn compensate(self, state: &AppState, http: &RequestHttp<'_>) {
        if let Some(project) = &self.project {
            for number in self.numbers.iter().rev() {
                if provider::set_issue_closed(http, &state.auth.jwt_key, project, *number, false)
                    .await
                    .is_err()
                {
                    tracing::warn!("Failed to compensate external Issue archive");
                }
            }
            self.invalidate(state);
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
    let mut ordered = vec![nodes.iter().find(|node| node.id == id)?];
    let mut seen = BTreeSet::new();
    let mut i = 0;
    while i < ordered.len() {
        let current = ordered[i];
        if !current.editable || !seen.insert(&current.id) {
            return None;
        }
        ordered.extend(
            nodes
                .iter()
                .filter(|node| node.parent.as_deref() == Some(&current.id)),
        );
        i += 1;
    }
    Some(ordered)
}
pub(super) async fn archive(
    tx: &mut MysqlTransactionService,
    state: &Arc<AppState>,
    http: &RequestHttp<'_>,
    id: &str,
    actor: i32,
    project: ProjectRow,
    closed: &mut Closed,
) -> Result<Completion<Effects>, FastApiError> {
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
    let values = provider::list_issue_values(http, &state.auth.jwt_key, &project)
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
            &project,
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
        provider::set_issue_closed(http, &state.auth.jwt_key, project, node.number, true).await?;
        closed.numbers.push(node.number);
    }
    for node in tree {
        let rows:Vec<ExecutionRow>=tx.fetch_all(format!("SELECT {} FROM loop_item_executions WHERE loop_item_executions.loop_item_id = {} AND loop_item_executions.status IN ({}) FOR UPDATE",execution_columns(),quote(&node.id),cancellable()),()).await.map_err(assignment_write_error)?;
        effects
            .cancel(tx, state, rows.into_iter().map(Execution::from).collect())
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
