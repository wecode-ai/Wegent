// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::background_jobs::project::AutomationGateway;
use crate::user_reader::UserByIdReader;
use std::sync::Arc;

pub(crate) async fn create_board(
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    http: &brz_http::RequestHttp<'_>,
    project_id: i64,
    principal: Creator,
    body: Value,
) -> Result<Response, FastApiError> {
    let response = create_board_item(
        automation,
        user_reader,
        issue_notices,
        http,
        project_id,
        principal,
        body,
    )
    .await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&response).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

#[derive(serde::Serialize)]
#[serde(untagged)]
pub(crate) enum BoardItem {
    External(Value),
    Local(Box<LoopItemResponse>),
}

pub(crate) async fn create_board_item(
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    http: &brz_http::RequestHttp<'_>,
    project_id: i64,
    principal: Creator,
    body: Value,
) -> Result<BoardItem, FastApiError> {
    let queue = &automation.queue;
    let input = Input::decode(body)?;
    let first = create_once(
        queue.resource_lookup(),
        &queue.auth,
        &queue.erp,
        &automation.issue_page_cache,
        http,
        project_id,
        principal.clone(),
        &input,
    )
    .await?;
    let (created, event) = match first {
        Err(error) if error.database_code() == Some(1213) => {
            tracing::warn!(
                project_id,
                "Restarting local Issue creation after MySQL deadlock"
            );
            create_once(
                queue.resource_lookup(),
                &queue.auth,
                &queue.erp,
                &automation.issue_page_cache,
                http,
                project_id,
                principal,
                &input,
            )
            .await?
        }
        result => result,
    }
    .map_err(|error| {
        issue_number_conflict(&error).unwrap_or_else(|| HttpError::internal(error).into())
    })?;
    let mut saved = match created {
        Created::External(mut value, notices, user) => {
            notices.deliver(queue, issue_notices).await;
            automation::dispatch(automation, event).await;
            if !input.is_local_human_assignment() {
                let id = value["id"]
                    .as_str()
                    .ok_or_else(FastApiError::internal)?
                    .to_owned();
                value = transaction_outcome::run(
                    &queue.mysql,
                    async |tx| {
                        external::refresh(&queue.mysql, &queue.auth, http, tx, &id, &user)
                            .await
                            .map(Completion::Rollback)
                    },
                    FastApiError::internal,
                )
                .await?;
            }
            return Ok(BoardItem::External(value));
        }
        Created::Local(saved) => saved,
    };
    if let Some(effects) = saved.effects.take() {
        effects.deliver(queue, &project_id.to_string()).await;
    }
    if event.is_some() {
        automation::dispatch(automation, event).await;
        // Inline automation may have reassigned the Issue after the original write.
        *saved.item = Box::pin(queue.mysql.with_transaction(async |tx| {
            crate::issue_assignment::refresh_on(&mut &mut *tx, &saved.item.id).await
        }))
        .await
        .map_err(HttpError::internal)?;
    }
    let response = response_body(
        &queue.mysql,
        queue.redis.as_ref(),
        user_reader,
        queue.socketio_redis.as_ref(),
        issue_notices,
        project_id,
        &mut saved,
    )
    .await?;
    Ok(BoardItem::Local(Box::new(response)))
}

#[test]
fn issue_creation_futures_fit_worker_stack_budget() {
    fn bytes7<A, B, C, D, E, F, G, Fut: Future>(
        _: impl FnOnce(A, B, C, D, E, F, G) -> Fut,
    ) -> usize {
        size_of::<Fut>()
    }
    fn bytes8<A, B, C, D, E, F, G, H, Fut: Future>(
        _: impl FnOnce(A, B, C, D, E, F, G, H) -> Fut,
    ) -> usize {
        size_of::<Fut>()
    }

    for (name, size) in [
        ("create_board", bytes7(create_board)),
        ("create_board_item", bytes7(create_board_item)),
        ("create_once", bytes8(create_once)),
    ] {
        eprintln!("{name}: {size} bytes");
        assert!(size <= 16 * 1024, "{name} retains {size} bytes");
    }
}
