// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Resources for creating, dispatching and resuming execution turns.

use std::sync::Arc;

use crate::AppState;
use crate::internal_callback::recovery::RecoveryMode;
use crate::responses::create::callback_source::CallbackSubscriptions;
use crate::shutdown_state::ShutdownState;
use crate::task_view_state::CompletionHooks;

pub struct DispatchResources {
    pub(crate) requests: Arc<wegent_execution_request::RequestServices>,
    pub(crate) hooks: Arc<CompletionHooks>,
    pub(crate) recovery_mode: RecoveryMode,
    pub(crate) shutdown: Arc<ShutdownState>,
    pub(crate) interactive_form: crate::InteractiveFormRegistry,
    pub(crate) video: Arc<wegent_video_jobs::VideoJobs>,
    pub(crate) callback_subscriptions: Option<Arc<dyn CallbackSubscriptions>>,
}

impl AppState {
    pub fn dispatch_resources(&self) -> &Arc<DispatchResources> {
        self.dispatch_resources.get_or_init(|| {
            Arc::new(DispatchResources {
                requests: self.execution_requests().clone(),
                hooks: self.completion_hooks().clone(),
                recovery_mode: self.recovery_mode,
                shutdown: self.shutdown.clone(),
                interactive_form: self.interactive_form.clone(),
                video: Arc::new(crate::background_jobs::video::services(self)),
                callback_subscriptions: self.callback_subscriptions.clone(),
            })
        })
    }
}
