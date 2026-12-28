// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/loop-items/{item_id}` — one loop item.
//!
//! Mirrors `app.api.endpoints.deliveries.get_loop_item`:
//! `external_loop_item_provider.is_external_item(db, item_id)` selects the
//! provider branch; otherwise `loop_item_service.get_detail_values` reads the
//! local task row (`_get_item_row` + `_require_item_access`) and projects it
//! through `loop_item_service.detail_values` (`response_values` plus the
//! related-issue projection).
//!
//! The provider branch runs `_visible_issue`: resolve the project again,
//! authorize `Viewer`, fetch the issue, project it, and map an invisible issue
//! to `404 "TODO not found"`.
use brz_http_server::StatusCode;

use super::auth::{FlexibleUser, TransactionFlexibleUser};
use super::http_error::HttpError;
use super::item_access::{
    default_issue_security, project_task_provider, project_visibility, require_item_access,
};
use super::item_response::{
    LoopItemDetailResponse, LoopItemResponse, ProjectFacts, coordination_header, detail_values,
    project_questions,
};
use super::loop_repository::{LoopItemRepository, split_external_item_id};
use crate::ProjectState;
use crate::board_snapshot::external_provider::{
    issue_get_url, provider_repository, request_json, resolve_provider_config,
};
use crate::board_snapshot::repository::BoardSnapshotRepository;
use crate::http_compat::FastApiError;
use crate::loop_item_pages::PageIssue;
use crate::loop_item_pages::projection::visible_issue_response;

/// GET /api/v1/loop-items/{item_id}: the loop-item free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/v1/loop-items/:item_id", group = project_coordination)]
async fn get_loop_item(
    #[inject(state)] state: &ProjectState,
    item_id: &str,
    #[auth] principal: TransactionFlexibleUser,
) -> Result<LoopItemDetailResponse, FastApiError> {
    // Only a verified user session sets request.state.user_session_id.
    let (current_user, session) = match principal {
        TransactionFlexibleUser::Session(name) => (
            FlexibleUser(
                crate::auth::active_user_by_name(&state.mysql, &name)
                    .await
                    .map_err(crate::auth::session_auth_error)?,
            ),
            true,
        ),
        TransactionFlexibleUser::Resolved(user) => (FlexibleUser(user), false),
    };
    get_loop_item_body(state, item_id, &current_user, session).await
}

/// Handler body for `GET /api/v1/loop-items/{item_id}`.
async fn get_loop_item_body(
    state: &ProjectState,
    item_id: &str,
    current_user: &FlexibleUser,
    session: bool,
) -> Result<LoopItemDetailResponse, FastApiError> {
    let repository = LoopItemRepository::new(&state.mysql);

    // `external_loop_item_provider.is_external_item(db, item_id)`: ids shaped
    // `KEY-number` whose project is github/gitlab backed.
    if let Some(project) = repository
        .find_external_project(item_id)
        .await
        .map_err(HttpError::internal)?
    {
        let ctx = brz_http_server::Context::current();
        let http = state.attachment_http.with_context(&ctx);
        let item = external_item(
            &state.external_issue_reads(&http),
            &project,
            item_id,
            &current_user.0,
            true,
        )
        .await?;
        return Ok(LoopItemDetailResponse {
            item,
            edit_context: None,
            related_issues: Vec::new(),
        });
    }

    // `loop_item_service.get`: `_get_item_row` then `_require_item_access`.
    let item = repository
        .get_task_item_entity(item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    let reads = crate::LoopItemReads {
        mysql: &state.mysql,
        user_reader: state.user_reader.as_ref(),
    };
    if item.cloud_project_id.is_empty() {
        if !session {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        return super::item_response::unlinked_detail(&reads, &item, &current_user.0)
            .await
            .map_err(HttpError::into_fastapi);
    }
    let project_number: i64 = item
        .cloud_project_id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;
    let access = require_item_access(&state.mysql, &item, current_user.id).await?;
    let project = access.project;

    // `detail_values` passes the access it already resolved into
    // `response_values`, so the projection must not read the access again.
    let role = access.role.as_deref().filter(|_| !access.invited_only);
    let visibility = project_visibility(&project);
    let provider = project_task_provider(&project);
    let facts = ProjectFacts {
        number: project_number,
        visibility: &visibility,
        provider_is_local: provider == "local",
        // Not selected by the `db.get(CloudProject, ...)` entity read; the
        // projection does not consume it.
        default_issue_security: default_issue_security(&project),
    };
    detail_values(&reads, item, &current_user.0, &facts, role, session)
        .await
        .map_err(HttpError::into_fastapi)
}

/// `external_loop_item_provider.get`: `_visible_issue` for one provider issue.
pub async fn external_item(
    state: &crate::ExternalIssueReads<'_>,
    project: &crate::board_snapshot::repository::ProjectRow,
    item_id: &str,
    current_user: &wegent_identity::auth::UserRow,
    with_detail: bool,
) -> Result<super::item_response::LoopItemResponse, FastApiError> {
    let (key, number) = split_external_item_id(item_id).ok_or_else(HttpError::todo_not_found)?;
    if project.project_key.as_deref() != Some(key) || item_id != format!("{key}-{number}") {
        return Err(HttpError::todo_not_found().into());
    }
    let project_number: i64 = project
        .id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;

    // `require_cloud_project_role(db, project.id, user_id, Viewer)`.
    let access = BoardSnapshotRepository::new(state.mysql)
        .require_cloud_project_role(project_number, current_user.id)
        .await
        .map_err(HttpError::internal)?;
    let invited = !access
        .as_ref()
        .is_some_and(|a| super::loop_repository::has_permission(&a.role, "Developer"))
        && super::issue_invitation::permits_read(state.mysql, item_id, current_user.id)
            .await
            .map_err(HttpError::internal)?;
    let role = if invited {
        "Developer"
    } else {
        &access
            .as_ref()
            .ok_or_else(HttpError::cloud_project_not_found)?
            .role
    };

    // `_get_issue(project, number)`.
    let task_provider = project.task_provider();
    let (config, token) =
        resolve_provider_config(state.jwt_key, project).map_err(provider_config_error)?;
    let repository_name = provider_repository(&config).map_err(provider_config_error)?;
    let url = issue_get_url(&task_provider, &config, &repository_name, number);
    let value = request_json(state.attachment_http, &token, &task_provider, &url)
        .await
        .map_err(|error| error.into_fastapi())?;
    let issue: PageIssue = serde_json::from_value(value).map_err(|error| {
        tracing::error!(%error, "provider issue body is not an object");
        FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
    })?;

    if issue.number() != number {
        return Err(HttpError::todo_not_found().into());
    }
    let response = visible_issue_response(
        state.mysql,
        project,
        role,
        (current_user.id, &current_user.user_name),
        &issue,
        invited,
        with_detail,
    )
    .await
    .map_err(HttpError::internal)?;
    if !response.can_view_detail() {
        return Err(HttpError::todo_not_found().into());
    }
    let mut item = response.into_loop_items();
    if invited {
        item.invited_only = true;
        item.permissions = super::item_response::Permissions {
            edit_content: true,
            comment: true,
            assign: false,
            execute: false,
        };
    }
    if with_detail {
        let shadow = if item.permissions.execute
            && item.assignee_user_id == Some(current_user.id)
            && issue.assigned_only_to(current_user.id)
        {
            let (shadow, binding) = super::human_task_binding::external_assignee_detail(
                state.mysql,
                &item.cloud_project_id,
                &item.id,
                current_user.id,
            )
            .await?;
            item.human_task_binding = binding;
            shadow
        } else {
            super::loop_repository::item_metadata_for_ids_on(
                &mut &*state.mysql,
                std::slice::from_ref(&item.id),
            )
            .await
            .map_err(HttpError::internal)?
            .remove(&item.id)
            .flatten()
        };
        if let Some(shadow) = shadow {
            enrich_external_detail(state.mysql, &mut item, &shadow, current_user.id).await?;
        }
    }
    Ok(item)
}

// The provider controls current ownership. Its group label must still match
// the local assignment before using any private coordination state.
fn apply_external_shadow(
    item: &mut LoopItemResponse,
    shadow: &serde_json::Value,
) -> Option<String> {
    item.badges = super::item_response::issue_badges_value(shadow.get("badges"));
    let group = item.assignee_group_id.as_deref()?;
    crate::loop_item_pages::projection::fill_group_name(
        &mut item.assignee_group_name,
        group,
        shadow,
    );
    if !item.permissions.execute
        || group != crate::project_group_access::member_id(&shadow["collaboration_group"])
    {
        return None;
    }
    crate::project_group_access::current_dispatch_id(shadow)
}

/// Read badges and dispatch identity from the same shadow snapshot after
/// provider visibility checks. A list needs only the active questions, never
/// per-Issue assignment or delivery queries.
pub(crate) async fn enrich_external_list(
    mysql: &impl brz_mysql::Mysql,
    items: &mut [LoopItemResponse],
) -> brz_mysql::MysqlResult<()> {
    use crate::project_group_access::coordination_key;
    use brz_mysql::Json;
    use serde_json::Value;
    use std::collections::HashMap;

    let ids = items
        .iter()
        .filter(|item| item.can_view_detail)
        .map(|item| item.id.clone())
        .collect::<Vec<_>>();
    let shadows = super::loop_repository::item_metadata_for_ids_on(&mut &*mysql, &ids).await?;
    let mut roots = HashMap::new();
    for item in items.iter_mut().filter(|item| item.can_view_detail) {
        let Some(Some(shadow)) = shadows.get(&item.id) else {
            continue;
        };
        let Some(dispatch) = apply_external_shadow(item, shadow) else {
            continue;
        };
        if matches!(item.status.as_str(), "completed" | "cancelled" | "archived") {
            continue;
        }
        let key = coordination_key(
            "issue_coordination",
            &[&item.cloud_project_id, &item.id, &dispatch],
        );
        roots.insert(key, (item, dispatch));
    }
    drop(shadows);
    if roots.is_empty() {
        return Ok(());
    }
    let ids = roots.keys().cloned().collect::<Vec<_>>();
    let params = vec!["?"; ids.len()].join(",");
    let sql = crate::loop_item_executions::list_questions_sql(&params);
    let rows: Vec<(String, Json<Value>)> = mysql.fetch_all(sql, ids).await?;
    for (key, Json(root)) in rows {
        if let Some((item, dispatch)) = roots.remove(&key) {
            let questions = root["member_questions"]
                .as_array()
                .map_or(&[][..], Vec::as_slice);
            if root["pending_reply"].is_null() && questions.is_empty() {
                continue;
            }
            let mut view = coordination_header(&root, &dispatch, false);
            if project_questions(&mut view, &root, questions) {
                item.coordination = Some(view);
            }
        }
    }
    Ok(())
}

async fn enrich_external_detail(
    mysql: &impl brz_mysql::Mysql,
    item: &mut LoopItemResponse,
    shadow: &serde_json::Value,
    viewer: i32,
) -> Result<(), HttpError> {
    if let Some(dispatch) = apply_external_shadow(item, shadow) {
        item.coordination = super::item_response::coordination_view(
            mysql,
            &item.cloud_project_id,
            &item.id,
            &dispatch,
            super::item_response::CoordinationViewer {
                id: viewer,
                execute: item.permissions.execute,
                active_only: true,
                item_status: &item.status,
            },
        )
        .await?;
    }
    Ok(())
}

/// `_config`'s credential/repository failures: `409` with the source message.
fn provider_config_error(error: String) -> FastApiError {
    FastApiError::detail(brz_http_server::StatusCode::CONFLICT, error)
}

#[cfg(test)]
mod tests {
    use crate::{
        board_snapshot::repository::ProjectRow,
        cloud_projects::members::{approved_membership, workspace_kind},
        loop_item_pages::projection::issue_response_with_on,
        sql_test_support::KindQueryCapture,
    };

    #[tokio::test]
    async fn external_detail_only_exposes_current_group_progress_to_executors() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        use serde_json::json;
        let project = ProjectRow::with_task_provider("gitlab");
        let issue = serde_json::from_value(json!({
            "iid": 6, "labels": ["wegent:assignee:group:42","wegent:status:in_progress"]
        }))
        .unwrap();
        let mut detail = super::visible_issue_response(
            &KindQueryCapture::default(),
            &project,
            "Maintainer",
            (5, "owner"),
            &issue,
            false,
            true,
        )
        .await
        .unwrap()
        .into_loop_items();
        let shadow = json!({"collaboration_group":{"id":42,"name":"Bug team"},"collaboration_group_assignment_key":"current"});
        let snapshot = |status: &'static str| {
            MysqlRows::start_results(move |sql| {
                let row = if sql.contains("project_chat_messages_status") {
                    vec![("project_chat_messages_status",Cell::Text(status.into())),
                     ("project_chat_messages_metadata",Cell::Text(json!({
                        "group":{"leader":{"kind":"agent","id":"7"}}, "round":2,"last_batch":"batch",
                        "pending_reply":{
                            "thread":"thread","message_id":"question","question_id":60,
                            "recipients":[9,5],"recipient_names":{"5":"Sam","9":"Lee","8":"private"},
                            "waiting_since":"2026-11-08T02:00:00Z","execution_id":99
                        }
                     }).to_string()))]
                } else if sql.contains("project_chat_messages") {
                    let agent = |id: i64, name| {
                        vec![
                            ("entry_data", Cell::Text(json!({
                                "assignment_id":name,"assignee_type":"agent","execution_id":id
                            }).to_string())),
                            ("id",Cell::I64(id+10)),
                            ("status",Cell::Text("completed".into())),
                        ]
                    };
                    let human = vec![
                        ("entry_data",Cell::Text(json!({
                            "assignment_id":"review","assignee_type":"human","human_assignment_id":"human"
                        }).to_string())),
                        ("id",Cell::Null),("status",Cell::Null),
                    ];
                    return (
                        agent(0, ""),
                        vec![agent(665, "dev"), agent(666, "qa"), human],
                    );
                } else if sql.contains("loop_item_executions") {
                    let evidence = |id| {
                        vec![
                            ("id", Cell::I64(id)),
                            (
                                "evidence",
                                Cell::Text(json!({"result":"private"}).to_string()),
                            ),
                        ]
                    };
                    return (evidence(0), vec![evidence(675), evidence(676)]);
                } else {
                    vec![
                        ("assignment", Cell::Text("human".into())),
                        ("delivery", Cell::Text("reviewed".into())),
                    ]
                };
                (row.clone(), vec![row])
            })
        };
        let db = snapshot("active").await;
        detail.permissions.execute = false;
        super::enrich_external_detail(&db.mysql, &mut detail, &shadow, 5)
            .await
            .unwrap();
        assert_eq!(detail.assignee_group_name.as_deref(), Some("Bug team"));
        detail.assignee_group_name = Some("Renamed team".into());
        super::enrich_external_detail(&db.mysql, &mut detail, &shadow, 5)
            .await
            .unwrap();
        assert_eq!(detail.assignee_group_name.as_deref(), Some("Renamed team"));
        detail.assignee_group_name = None;
        detail.permissions.execute = true;
        let mut stale = shadow.clone();
        stale["collaboration_group"]["id"] = json!(43);
        super::enrich_external_detail(&db.mysql, &mut detail, &stale, 5)
            .await
            .unwrap();
        assert!(db.queries().is_empty() && detail.coordination.is_none());
        assert!(detail.assignee_group_name.is_none());
        let closed = snapshot("completed").await;
        super::enrich_external_detail(&closed.mysql, &mut detail, &shadow, 5)
            .await
            .unwrap();
        assert!(detail.coordination.is_none());
        super::enrich_external_detail(&db.mysql, &mut detail, &shadow, 5)
            .await
            .unwrap();
        let view = detail.coordination.take().unwrap();
        assert_eq!(view["dispatchId"], "collaboration-group:42:current");
        assert_eq!(view["waitingForMembers"], false);
        assert_eq!(view["canCoordinate"], false);
        assert_eq!(
            view["pendingReply"],
            json!({
                "threadId":"thread", "questionId":"question",
                "recipients":[{"id":9,"name":"Lee"},{"id":5,"name":"Sam"}],
                "waitingSince":"2026-11-08T02:00:00Z"
            })
        );
        assert!(detail.human_requests.is_empty());
        assert_eq!(view["assignments"][1]["executionId"], 676);
        assert!(view["assignments"][0].get("result").is_none());
        assert!(view["assignments"][2].get("deliveryId").is_none());
        // One root, one coherent round snapshot and one human-delivery query.
        assert_eq!(db.queries().len(), 3);
        let (_, outcomes) = crate::loop_item_executions::manager_round_outcomes(
            &db.mysql,
            &detail.cloud_project_id,
            &detail.id,
            "batch",
        )
        .await
        .unwrap();
        assert_eq!(outcomes[0]["result"], "private");
        assert_eq!(outcomes[2]["deliveryId"], "reviewed");
        detail.status = "completed".into();
        super::enrich_external_detail(&db.mysql, &mut detail, &shadow, 5)
            .await
            .unwrap();
        assert!(detail.coordination.unwrap().get("pendingReply").is_none());
    }

    #[tokio::test]
    async fn external_lists_batch_only_current_executable_questions() {
        use crate::project_group_access::coordination_key;
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        use serde_json::json;

        for count in [1, 8] {
            let project = ProjectRow::with_task_provider("github");
            let mut items = Vec::new();
            for n in 1..=count + 3 {
                let issue = serde_json::from_value(json!({
                    "number":n,"labels":["wegent:assignee:group:42","wegent:status:in_progress"]
                }))
                .unwrap();
                let item = issue_response_with_on(
                    &mut &KindQueryCapture::default(),
                    &project,
                    "Developer",
                    5,
                    &issue,
                    n % 2 == 0,
                    false,
                    None,
                )
                .await
                .unwrap()
                .into_loop_items();
                items.push(item);
            }
            items[count].permissions.execute = false;
            items[count + 1].assignee_group_id = Some("43".into());
            items[count + 2].status = "completed".into();
            let db = MysqlRows::start_results(move |sql| {
                let row = |n| {
                    let id = format!("WEWORK-{n}");
                    if sql.contains("FROM loop_items") {
                        let shadow = json!({
                            "collaboration_group":{"id":42},
                            "collaboration_group_assignment_key":"current",
                            "badges":[{"id":"badge","label":"Review"}]
                        });
                        return vec![
                            ("loop_items_id", Cell::Text(id)),
                            ("loop_items_metadata", Cell::Text(shadow.to_string())),
                        ];
                    }
                    let key = coordination_key(
                        "issue_coordination",
                        &["1", &id, "collaboration-group:42:current"],
                    );
                    let mut root = json!({
                        "group":{"leader":{"kind":"agent","id":"7"}}, "round":2,
                        "pending_reply":{"thread":"thread","message_id":id,"question_id":60,
                            "recipients":[5],"recipient_names":{"5":"Sam","8":"private"},
                            "waiting_since":"2026-11-08T02:00:00Z","execution_id":99}
                    });
                    if n % 2 == 0 {
                        let first = root["pending_reply"].take();
                        root["member_questions"] = json!([first, {
                            "thread":"other","message_id":"another","question_id":61,
                            "recipients":[9],"recipient_names":{"9":"Lee"},
                            "waiting_since":"2026-11-08T02:01:00Z","execution_id":100
                        }]);
                    }
                    vec![
                        ("message_id", Cell::Text(key)),
                        ("root", Cell::Text(root.to_string())),
                    ]
                };
                (row(1), (1..=count + 3).rev().map(row).collect())
            })
            .await;
            super::enrich_external_list(&db.mysql, &mut items)
                .await
                .unwrap();
            let queries = db.queries();
            assert_eq!(queries.len(), 2);
            // The wire log also includes the connection setup statements.
            let requests = db.requests();
            let roots = requests.iter().find(|q| q.sql == queries[1]).unwrap();
            assert_eq!(roots.args, count);
            for (index, item) in items[..count].iter().enumerate() {
                let view = item.coordination.as_ref().unwrap();
                let reply = if index % 2 == 0 {
                    assert!(view.get("pendingMemberReplies").is_none());
                    &view["pendingReply"]
                } else {
                    assert!(view.get("pendingReply").is_none());
                    let members = view["pendingMemberReplies"].as_array().unwrap();
                    assert_eq!(members.len(), 2);
                    assert_eq!(members[1]["threadId"], "other");
                    assert_eq!(members[1]["recipients"], json!([{"id":9,"name":"Lee"}]));
                    &members[0]
                };
                assert_eq!(reply["questionId"], item.id);
                assert_eq!(reply["recipients"], json!([{"id":5,"name":"Sam"}]));
                assert_eq!(view["canCoordinate"], false);
                assert!(reply.get("execution_id").is_none());
            }
            assert!(
                items[count..]
                    .iter()
                    .all(|item| item.coordination.is_none())
            );
            assert!(items.iter().all(|item| item.badges[0]["id"] == "badge"));
        }
    }

    #[tokio::test]
    async fn invited_detail_keeps_body_and_participant_check_skips_enrichment() {
        let mysql = KindQueryCapture::default();
        let project = ProjectRow::with_task_provider("gitlab");
        let issue = serde_json::from_value(serde_json::json!({
            "iid": 6, "description": "body", "labels": ["wegent:security:related"]
        }))
        .unwrap();
        let check = super::visible_issue_response(
            &mysql,
            &project,
            "Developer",
            (5, "guest"),
            &issue,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(check.can_view_detail());
        assert!(mysql.queries().is_empty());
        let detail = super::visible_issue_response(
            &mysql,
            &project,
            "Developer",
            (5, "guest"),
            &issue,
            true,
            true,
        )
        .await
        .unwrap();
        assert_eq!(detail.into_loop_items().description, "body");
    }

    #[tokio::test]
    async fn external_issue_access_and_execution_use_the_build_projection() {
        let mysql = KindQueryCapture::default();
        let project = ProjectRow::with_task_provider("gitlab");
        let issue = serde_json::from_value(serde_json::json!({
            "iid": 6, "title": "One", "description": "body", "labels": ["wegent:assignee:user:5"]
        }))
        .unwrap();
        async {
            workspace_kind(&mysql, Some(11)).await.unwrap();
            for (kind, id) in [("Workspace", 11), ("CloudProject", 1)] {
                approved_membership(&mysql, kind, id, 5).await.unwrap();
            }
            issue_response_with_on(
                &mut &mysql,
                &project,
                "Developer",
                5,
                &issue,
                true,
                true,
                Some((5, "owner")),
            )
            .await
            .unwrap();
        }
        .await;
        let queries = mysql.queries();
        assert_eq!(queries.len(), 5);
        for (query, field) in queries.iter().zip([
            "kinds.updated_at AS kinds_updated_at",
            "resource_members.updated_at AS resource_members_updated_at",
            "resource_members.updated_at AS resource_members_updated_at",
            "loop_item_executions.next_dispatch_at AS loop_item_executions_next_dispatch_at",
        ]) {
            assert!(!query.sql.contains(field), "{field}");
        }
        assert!(queries[4].sql.starts_with(
            "SELECT loop_items.id AS loop_items_id, loop_items.metadata AS loop_items_metadata FROM loop_items"
        ));
    }
}
