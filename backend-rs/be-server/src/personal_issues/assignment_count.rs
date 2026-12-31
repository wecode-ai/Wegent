//! Lightweight badge for outstanding human Issue assignments.
use super::*;
use brz_mysql::MysqlService;
use brz_redis::Redis;
use brz_redis::RedisService;

#[derive(Deserialize, Default)]
pub(super) struct CountQuery {
    #[serde(default)]
    pub(super) unlinked: bool,
    pub(super) assigned_after_ms: Option<i64>,
}

#[brz_http_server::get("/api/v1/me/issue-assignment-count")]
pub(super) async fn assignment_count(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    query: Query<CountQuery>,
) -> Result<Value, FastApiError> {
    let user_id = user.0.id;
    // The desktop already projects project assignments from live My Work pages.
    let projects = if query.unlinked {
        String::new()
    } else {
        let visible = crate::cloud_projects::project_access_statement(user_id, None, None);
        format!("OR issue.cloud_project_id IN (SELECT loop_items_id FROM ({visible}) AS visible)")
    };
    let invited = collaborator_exists("issue.id", "?");
    let after = query.assigned_after_ms.filter(|_| query.unlinked);
    // Both assignment writers emit UTC with six fractional digits and a Z or +00:00
    // suffix. Legacy creation timestamps use the database's UTC+8 clock.
    let assigned_ms = if query.unlinked {
        "TIMESTAMPDIFF(MICROSECOND, '1970-01-01', COALESCE(
            CAST(LEFT(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(issue.metadata,'$.assigned_at')),'null'),26) AS DATETIME(6)),
            DATE_SUB(issue.created_at, INTERVAL 8 HOUR)
        )) DIV 1000"
    } else {
        "NULL"
    };
    let (count, latest): (i64, Option<i64>) = mysql.fetch_one(
        format!(
            "SELECT COUNT(*) AS count, MAX({assigned_ms}) AS latest_assigned_ms
             FROM loop_items AS issue
             WHERE issue.assignee_user_id=? AND issue.resource_type='task'
             AND (issue.deleted_at IS NULL OR issue.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
             AND issue.status NOT IN ('completed','cancelled','archived')
             AND (
                 ((issue.cloud_project_id IS NULL OR issue.cloud_project_id='') AND
                  COALESCE(JSON_UNQUOTE(JSON_EXTRACT(issue.metadata,'$.archived')),'false')='false' AND
                  (issue.created_by_user_id=? OR {invited}))
                 {projects}
             )
             AND (? IS NULL OR {assigned_ms} > ?)"
        ),
        (user_id, user_id, user_id, after, after),
    ).await.map_err(internal)?;
    // Distinct fields prevent older servers' totals being added to project counts.
    Ok(if query.unlinked {
        json!({"unlinked_count": count, "latest_assigned_ms": latest})
    } else {
        json!({"count": count})
    })
}

pub(super) async fn invalidate(optional_redis: Option<&RedisService>, user_id: i32) {
    use crate::socketio_emit::SOCKETIO_CHANNEL;

    let room = format!("wework-runtime:user:{user_id}");
    let frame = json!({"event":"wework.issue.assignments.changed","payload":{"userId":user_id}});
    crate::socketio::runtime::deliver_local_emit(
        "/wework-runtime",
        "runtime:event",
        &room,
        None,
        &frame,
    )
    .await;
    if let Some(redis) = optional_redis {
        let message = crate::socketio_emit::emit_message(
            "runtime:event",
            &serde_json::to_string(&json!([frame])).expect("JSON value"),
            "/wework-runtime",
            &room,
        );
        if let Err(error) = redis.publish(SOCKETIO_CHANNEL, message).await {
            tracing::warn!(%error, "Issue assignment count invalidation failed");
        }
    }
}
