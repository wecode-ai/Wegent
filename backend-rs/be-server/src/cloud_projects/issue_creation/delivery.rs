// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Post-commit delivery of participation notices and durable Issue events.

use std::sync::{Arc, OnceLock, Weak};

use futures_util::{StreamExt, stream};
use tokio::sync::mpsc;
use wegent_project_notifications::Pending;

use crate::{background_jobs::project::notifications, state::AppState};

const CAPACITY: usize = 64;
const ACTIVE_EVENTS: usize = 8;

pub(crate) type Queue<T = Pending> = OnceLock<mpsc::Sender<T>>;

pub(crate) fn start(state: &Arc<AppState>) {
    let (sender, mut receiver) = mpsc::channel::<Pending>(CAPACITY);
    if state.issue_creation_notices.set(sender).is_err() {
        return;
    }
    let (events, inbox) = mpsc::channel(CAPACITY);
    if state.issue_automation_events.sender.set(events).is_ok() {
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
pub(crate) async fn dispatch_events(state: Weak<AppState>, inbox: mpsc::Receiver<String>) {
    // Redis wake-ups, committed handoffs and recovery share one bounded queue.
    // Device acknowledgements must not block the subscription reader.
    // A busy task parks its receipt in MySQL and returns immediately.
    stream::unfold(inbox, |mut inbox| async move {
        inbox.recv().await.map(|id| (id, inbox))
    })
    .for_each_concurrent(ACTIVE_EVENTS, |id| {
        let state = state.upgrade();
        async move {
            if let Some(state) = state {
                crate::background_jobs::project::incoming::process(&state, &id).await;
            }
        }
    })
    .await;
}

pub(crate) fn submit_event(state: &AppState, id: String) -> bool {
    // Only the wake-up is best effort. When the worker is busy or unavailable,
    // the committed incoming_event stays queued for normal recovery.
    if let Some(sender) = state.issue_automation_events.sender.get() {
        match sender.try_send(id) {
            Ok(()) => return true,
            Err(mpsc::error::TrySendError::Full(_)) => return false,
            Err(mpsc::error::TrySendError::Closed(_)) => {}
        }
    }
    tracing::warn!("Issue event worker is unavailable");
    false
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
