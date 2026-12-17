// SPDX-License-Identifier: Apache-2.0

//! Socket.IO carries invalidations only. No app data crosses a room boundary.
use super::{sessions::LIVE, *};
use brz_mysql::MysqlService;

#[async_trait::async_trait]
pub trait WorkbenchPublisher: Send + Sync {
    async fn invalidate(&self, channel: String);
}

pub(super) fn channel(kind: &str, id: impl std::fmt::Display) -> String {
    format!("workbench:{kind}:{:x}", Sha256::digest(id.to_string()))
}

pub(crate) async fn invalidate_project(state: &ProjectState, id: i64) {
    state
        .workbench_events
        .invalidate(channel("project", id))
        .await;
}

pub(super) async fn invalidate_release(state: &ProjectState, id: &str) {
    state
        .workbench_events
        .invalidate(channel("release", id))
        .await;
}

pub(super) async fn invalidate_data(state: &ProjectState, id: &str) {
    state.workbench_events.invalidate(channel("data", id)).await;
}

#[derive(FromMysqlRow)]
struct Scope {
    project_id: i64,
    release_id: String,
    installation_id: String,
}

/// Resolve room names from a live, user-owned session. Never join client-provided rooms.
pub async fn workbench_channels(mysql: &MysqlService, user: i32, id: &str) -> Option<[String; 3]> {
    if !super::enabled() || id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let row: Scope = mysql
        .fetch_optional(
            format!(
                "SELECT i.project_id, i.release_id COLLATE utf8mb4_unicode_ci AS release_id, i.id COLLATE utf8mb4_unicode_ci AS installation_id {LIVE}
            WHERE s.id=? AND s.user_id=? AND s.expires_at>UNIX_TIMESTAMP()"
            ),
            (id, user),
        )
        .await
        .ok()??;
    let access = authorized_project_on(&mut &*mysql, user, row.project_id)
        .await
        .ok()??;
    if !access
        .sources
        .iter()
        .any(|s| matches!(s["type"].as_str(), Some("workspace" | "direct")))
    {
        return None;
    }
    Some([
        channel("project", row.project_id),
        channel("release", row.release_id),
        channel("data", row.installation_id),
    ])
}
