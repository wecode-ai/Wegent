use crate::state::AppState;
use std::sync::Arc;
use wegent_project_participation::ParticipationState;

impl AppState {
    pub(crate) fn participation_state(&self) -> ParticipationState {
        ParticipationState {
            mysql: self.mysql.clone(),
            redis: self.redis.clone(),
            local_emit: Arc::new(crate::background_jobs::project::notifications::GatewayEmit),
            task_store: Arc::clone(&self.task_store),
            attachment_http: self.attachment_http.clone(),
            credential_key: self.auth.jwt_key.clone(),
        }
    }
}

#[cfg(test)]
mod mysql_tests {
    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL; invoked by Backend Rust CI"]
    async fn reads_execution_sources_from_the_deployed_schema() -> anyhow::Result<()> {
        crate::migrations::mysql_tests::isolated(async |mysql| {
            crate::migrations::mysql_tests::seed_collaboration(mysql).await?;
            wegent_project_participation::test_support::assert_execution_sources(mysql).await
        })
        .await
    }
}
