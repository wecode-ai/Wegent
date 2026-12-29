// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project assistant participation and assignment reception receipts.

#![forbid(unsafe_code)]

use brz_mysql::MysqlService;
use std::sync::Arc;
use wegent_identity::auth::AppAuthenticator;
use wegent_project_coordination::project_issues::IssueStore;

pub mod assignment_index;
pub mod assignment_receipts;
mod assistant_participation;
mod external_shadow;
mod human_requests;
pub mod issue_access;

#[cfg(test)]
use wegent_backend_test_support as sql_test_support;

#[cfg(feature = "test-support")]
pub mod test_support {
    pub use super::assignment_receipts::test_support::*;
    pub use super::assistant_participation::test_support::*;
}

pub struct ParticipationState {
    pub mysql: MysqlService,
    pub redis: Option<brz_redis::RedisService>,
    pub local_emit: Arc<dyn wegent_project_notifications::LocalEmit>,
    pub task_store: Arc<dyn wegent_task_store::task_store::TaskStore>,
    pub attachment_http: brz_http::Client,
    pub credential_key: String,
}

impl ParticipationState {
    fn issues(&self) -> IssueStore<'_> {
        IssueStore {
            mysql: &self.mysql,
            credential_key: &self.credential_key,
        }
    }
}

brz_http_server::registry!(
    group = project_participation,
    dependencies(state: Arc<ParticipationState>),
    auth = AppAuthenticator
);

pub fn routes(
    state: Arc<ParticipationState>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(state = state; group = project_participation)
}

pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_project_participation::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
