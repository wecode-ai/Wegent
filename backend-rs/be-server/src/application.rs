// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Public application assembly and the common result consumed by the server.
use crate::{auth::AppAuthenticator, startup, state::AppState};
use anyhow::Result;
use brz_http_server::Router;
use std::sync::Arc;

pub struct Application {
    /// Only listener assembly needs the deployment's complete configuration.
    pub(crate) state: Arc<AppState>,
    pub routes: Router<AppAuthenticator>,
    pub background_jobs: crate::background_jobs::BackgroundJobRegistry,
}

impl Application {
    /// Assemble public routes from a state already created by either entrypoint.
    pub async fn build(state: Arc<AppState>) -> Result<Self> {
        let routes = match startup::routes::build(&state).await {
            Ok(routes) => routes,
            Err(error) => {
                state.mysql.close().await;
                return Err(error);
            }
        };
        let mut background_jobs = crate::background_jobs::BackgroundJobRegistry::default();
        let observations = crate::config::env_or_dotenv("WEGENT_RS_RUNTIME_OBSERVATIONS_ENABLED")
            .is_some_and(|value| value.eq_ignore_ascii_case("true"));
        crate::background_jobs::register_public_jobs(&mut background_jobs, &state, observations)?;
        crate::internal_callback::recovery::start(state.dispatch_resources());
        crate::cloud_projects::issue_creation::delivery::start(
            &state.issue_creation_notices,
            state.automation(),
        );
        crate::background_jobs::project::incoming::start(
            &state.background_jobs,
            state.redis.as_ref(),
            &state.shutdown,
            &state.issue_automation_events,
        );
        Ok(Self {
            state,
            routes,
            background_jobs,
        })
    }

    /// Extend public routes without introducing a dependency on private state.
    pub fn with_routes(self, routes: Router<AppAuthenticator>) -> Self {
        Self {
            routes: self.routes.merge(routes),
            ..self
        }
    }

    /// Register distribution-owned jobs before the shared runtime starts.
    pub fn with_background_jobs(
        mut self,
        register: impl FnOnce(&mut crate::background_jobs::BackgroundJobRegistry) -> Result<()>,
    ) -> Result<Self> {
        register(&mut self.background_jobs)?;
        Ok(self)
    }
}
