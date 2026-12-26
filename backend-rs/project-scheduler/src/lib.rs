// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Claims due rules and incoming events, admits runs, then dispatches after commit.

use anyhow::Result;
use brz_mysql::MysqlService;
use serde_json::Value;
use std::sync::Arc;
use wegent_identity::auth::AppAuthenticator;
use wegent_project_coordination::project_issues::IssueStore;
use wegent_project_coordination::project_store::{self as store, Node};

mod dispatch;
pub use dispatch::run as dispatch_run;
mod due;
mod events;
mod incoming;
mod incoming_hooks;

pub use due::{check, permits_scheduled_run};
pub use events::{AutomationEvent, entered_processing, event_run_public_id};
pub use incoming::native::{NativeRecovery, process_native, ready_event_key};
pub use incoming::{ClaimedEvent, claim_on, pending, process, process_claimed};

pub struct Scheduler<'a> {
    pub mysql: &'a MysqlService,
    pub credential_key: &'a str,
    pub host: &'a dyn AutomationHost,
}

impl Scheduler<'_> {
    fn issue_store(&self) -> IssueStore<'_> {
        IssueStore {
            mysql: self.mysql,
            credential_key: self.credential_key,
        }
    }
}

pub enum AssignmentTarget {
    Human(i64),
    Agent(Box<Node>),
    Team(i64),
}

/// Resolved from the same owner-scoped snapshot as the model aliases.
pub struct ContinuationDevice {
    pub record_id: i64,
    pub route: wegent_device_identity::RuntimeRouteIdentity,
}

pub enum DispatchStatus<'a> {
    Failed(&'a str),
    Skipped(&'a str),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeedbackHandoff {
    Delivered,
    Unclassified,
    Unavailable,
    Stale,
}

impl FeedbackHandoff {
    pub fn status(self) -> &'static str {
        match self {
            Self::Delivered => "delivered",
            Self::Unclassified => "unclassified",
            Self::Unavailable => "unavailable",
            Self::Stale => "stale",
        }
    }
}

#[async_trait::async_trait]
pub trait AutomationHost: Sync {
    /// A cache scoped to this host's database, shared by recovery and dispatch.
    fn generated_queue_prefix(&self) -> Option<&std::sync::OnceLock<bool>> {
        None
    }

    async fn handoff_feedback(
        &self,
        event: &AutomationEvent,
        source_rule: &str,
        revision: &str,
    ) -> Result<FeedbackHandoff>;

    async fn assign(
        &self,
        project: &Node,
        rule: &Node,
        run: &Node,
        target: AssignmentTarget,
        context: Value,
        instructions: &str,
    ) -> Result<()>;

    async fn assign_group(
        &self,
        project: &Node,
        rule: &Node,
        run: &Node,
        group_id: &str,
        context: Value,
    ) -> Result<()>;

    async fn finish_dispatch(&self, run_id: &str, status: DispatchStatus<'_>) -> Result<()>;

    /// The receipt is already durable and ready for recovery before this hint.
    fn wake_continuation(&self, receipt_id: String);

    /// Alias hints may only locate a candidate to lock, never authorize a device.
    async fn device_alias_revision(&self, owner: i64) -> Option<String>;
    async fn continuation_hint(&self, key: &str) -> Option<String>;
    async fn remember_continuation(&self, keys: &[String], run: &str, ttl_seconds: i64);

    /// Resolve the execution request and proxy policy without publishing it.
    async fn prepare_continuation(
        &self,
        binding: &Node,
        device: &ContinuationDevice,
        prompt: &str,
        selection: Option<&Value>,
    ) -> Result<Value>;

    /// Publish the prepared payload only after the scheduler revalidates access.
    async fn send_continuation(
        &self,
        binding: &Node,
        device: &ContinuationDevice,
        payload: Value,
    ) -> Result<()>;
}

brz_http_server::registry!(
    group = project_scheduler_ingress,
    dependencies(mysql: Arc<MysqlService>),
    auth = AppAuthenticator
);

pub fn routes(
    mysql: Arc<MysqlService>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(mysql = mysql; group = project_scheduler_ingress)
}

pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_project_scheduler_ingress::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
