// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Post-commit delivery of best-effort participation notices.

use std::sync::{Arc, OnceLock};

use tokio::sync::mpsc;
use wegent_project_notifications::Pending;

use crate::{background_jobs::project::notifications, state::AppState};

const CAPACITY: usize = 64;

pub(crate) type Queue = OnceLock<mpsc::Sender<Pending>>;

pub(crate) fn start(state: &Arc<AppState>) {
    let (sender, mut receiver) = mpsc::channel::<Pending>(CAPACITY);
    if state.issue_creation_notices.set(sender).is_err() {
        return;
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
