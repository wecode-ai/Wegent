// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Post-commit delivery of participation notices and durable Issue events.

use std::sync::{Arc, OnceLock, Weak};

use tokio::sync::mpsc;
use wegent_project_notifications::Pending;

use crate::{background_jobs::project::notifications, state::AppState};

const CAPACITY: usize = 64;

pub(crate) type Queue<T = Pending> = OnceLock<mpsc::Sender<T>>;

pub(crate) fn start(state: &Arc<AppState>) {
    let (sender, mut receiver) = mpsc::channel::<Pending>(CAPACITY);
    if state.issue_creation_notices.set(sender).is_err() {
        return;
    }
    let (events, inbox) = mpsc::channel(CAPACITY);
    if state.issue_automation_events.set(events).is_ok() {
        tokio::spawn(dispatch_events(Arc::downgrade(state), inbox));
    }
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        while let Some(work) = receiver.recv().await {
            let Some(state) = state.upgrade() else {
                break;
            };
            notifications::deliver(&state, work).await;
        }
    });
}

// An independent bounded lane keeps destination dispatches off the source
// request and prevents slow notification providers from delaying them.
pub(crate) async fn dispatch_events(state: Weak<AppState>, mut inbox: mpsc::Receiver<String>) {
    while let Some(id) = inbox.recv().await {
        let Some(state) = state.upgrade() else { break };
        super::automation::dispatch(&state, Some(id)).await;
    }
}

pub(super) fn submit_event(state: &AppState, id: String) {
    // Only the wake-up is best effort. When the worker is busy or unavailable,
    // the committed incoming_event remains 'received' for normal recovery.
    if let Some(sender) = state.issue_automation_events.get() {
        if let Err(error) = sender.try_send(id) {
            let queue_full = matches!(error, mpsc::error::TrySendError::Full(_));
            tracing::warn!(event_id = %error.into_inner(),queue_full, "Issue event deferred to durable recovery");
        }
    } else {
        tracing::warn!(event_id = %id, "Issue event worker is unavailable");
    }
}

pub(super) fn submit(state: &AppState, notice: Pending) {
    let Some(sender) = state.issue_creation_notices.get() else {
        tracing::warn!("Issue creation notification worker is unavailable");
        return;
    };
    if let Err(error) = sender.try_send(notice) {
        tracing::warn!(
            queue_full = matches!(error, mpsc::error::TrySendError::Full(_)),
            "Could not queue issue creation notification"
        );
    }
}
