// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Issue-room delivery revalidation for authenticated Runtime connections.

use brz_socket_io::extract::SocketRef;
use wegent_socket_adapter::IssueRoomAccess;

use crate::state::AppState;

pub(super) struct ProjectIssueRoomAccess(pub(super) std::sync::Weak<AppState>);

pub(super) fn invitation_room(room: &str) -> String {
    format!("invitation:{room}")
}

#[async_trait::async_trait]
impl IssueRoomAccess for ProjectIssueRoomAccess {
    /// Revalidate the captured recipients using their namespace-owned identity.
    async fn authorize(
        &self,
        room: &str,
        project_id: &str,
        issue_id: &str,
        sockets: Vec<SocketRef>,
    ) -> Vec<SocketRef> {
        let Some(state) = self.0.upgrade() else {
            return Vec::new();
        };
        let external =
            match crate::loop_tasks::loop_repository::LoopItemRepository::new(&state.mysql)
                .find_external_project(issue_id)
                .await
            {
                Ok(external) => external,
                Err(error) => {
                    tracing::warn!(%error, room, "Issue delivery scope is unavailable");
                    return Vec::new();
                }
            };
        if external
            .as_ref()
            .is_some_and(|project| project.id != project_id)
        {
            return Vec::new();
        }
        let invitation = invitation_room(room);
        let mut recipients = Vec::new();
        let mut pending = Vec::new();
        let mut guests = std::collections::HashSet::new();
        for socket in sockets {
            let rooms = socket.rooms();
            if !rooms.iter().any(|name| &**name == room) {
                continue;
            }
            if external.is_some() && !rooms.iter().any(|name| &**name == invitation.as_str()) {
                recipients.push(socket);
                continue;
            }
            let user_id = rooms.iter().find_map(|room| {
                room.strip_prefix("wework-runtime:user:")
                    .and_then(|id| id.parse::<i64>().ok())
            });
            let Some(user_id) = user_id else { continue };
            if external.is_some() {
                guests.insert(user_id);
            }
            pending.push((socket, user_id));
        }
        let invited = crate::loop_tasks::issue_invitation::invited_recipients(
            &state.mysql,
            issue_id,
            project_id,
            &guests,
        )
        .await;
        let Ok(invited) = invited else {
            return recipients;
        };
        let mut decisions = std::collections::HashMap::new();
        for (socket, user_id) in pending {
            let permitted = if invited.contains(&user_id) {
                true
            } else if let Some(permitted) = decisions.get(&user_id) {
                *permitted
            } else {
                let permitted = crate::socketio::project_chat_events::permits_comment(
                    &state, user_id, project_id, issue_id,
                )
                .await;
                decisions.insert(user_id, permitted);
                permitted
            };
            if permitted {
                recipients.push(socket);
            } else {
                socket.leave(room.to_owned());
                socket.leave(invitation.clone());
            }
        }
        recipients
    }
}
