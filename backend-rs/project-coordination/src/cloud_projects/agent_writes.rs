// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Project chat definitions and their project-owned resources.
mod agreements;
mod binding;
mod models;
mod persistence;
mod request;
mod team;
mod view;

use super::runner_selection::native_shell;
use super::{cloud_project_not_found, internal_error, members, parse_project_id};
use crate::{
    ProjectState,
    board_snapshot::{
        agents, permissions,
        repository::{AgentRow, BoardSnapshotRepository, has_permission},
    },
    http_compat::FastApiError,
    loop_item_executions::{
        PendingCancellations, TransactionView, revoke_unauthorized_project_work,
        runner_eligibility::ChatAgentRow,
    },
    loop_node_storage::{LoopNodeSchema, json_literal},
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{
    FromMysqlRow, Json, Mysql, MysqlResult, MysqlTransaction, MysqlTransactionService, RequestMysql,
};
use request::Input;
use serde_json::{Value, json};
use std::future::Future;
use std::sync::Arc;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as quote,
    transaction_outcome::{self, Completion},
};
use wegent_identity::auth::{
    TransactionSessionUser, UserRow, session_auth_error, session_user_in_transaction,
};
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

fn unprocessable(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}
fn revoked() -> FastApiError {
    unprocessable("Agent resource authorization is revoked or unavailable")
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/chat-agents",group=project_coordination)]
async fn create_project_chat_agent(
    #[inject(state)] state: &Arc<ProjectState>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    write(state, &mysql, project_id, None, principal, body).await
}

#[brz_http_server::post("/api/v1/projects/:project_id/chat-agents",group=project_coordination)]
async fn create_project_chat_agent_alias(
    #[inject(state)] state: &Arc<ProjectState>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    create_project_chat_agent(state, mysql, project_id, principal, body).await
}

#[brz_http_server::patch("/api/v1/cloud-projects/:project_id/chat-agents/:agent_id",group=project_coordination)]
async fn update_project_chat_agent(
    #[inject(state)] state: &Arc<ProjectState>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    agent_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    write(state, &mysql, project_id, Some(agent_id), principal, body).await
}

#[brz_http_server::patch("/api/v1/projects/:project_id/chat-agents/:agent_id",group=project_coordination)]
async fn update_project_chat_agent_alias(
    #[inject(state)] state: &Arc<ProjectState>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    agent_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    update_project_chat_agent(state, mysql, project_id, agent_id, principal, body).await
}

struct Scope<'a> {
    state: &'a ProjectState,
    user: &'a UserRow,
    project_id: i64,
    workspace_id: Option<i64>,
}

#[derive(Debug)]
enum WriteError {
    Response(FastApiError),
    Deadlock(brz_mysql::MysqlError),
}

impl From<FastApiError> for WriteError {
    fn from(error: FastApiError) -> Self {
        Self::Response(error)
    }
}

impl From<WriteError> for FastApiError {
    fn from(error: WriteError) -> Self {
        match error {
            WriteError::Response(error) => error,
            WriteError::Deadlock(error) => internal_error(error),
        }
    }
}

fn write_mysql_error(error: brz_mysql::MysqlError) -> WriteError {
    if error.database_code() == Some(1213) {
        WriteError::Deadlock(error)
    } else {
        WriteError::Response(internal_error(error))
    }
}

fn write_transaction_error() -> WriteError {
    WriteError::Response(FastApiError::internal())
}

async fn write<M>(
    state: &Arc<ProjectState>,
    mysql: &M,
    project_id: &str,
    agent_id: Option<&str>,
    principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError>
where
    M: Mysql<Transaction = MysqlTransactionService>,
{
    let project_id = parse_project_id(project_id)?;
    let create = agent_id.is_none();
    let principal = &principal;
    let (user, id) = write_with_deadlock_retry(
        project_id,
        create,
        move || write_once(state, mysql, project_id, agent_id, principal, body.clone()),
        |pending| async move {
            if let Some(pending) = pending {
                pending.publish(state).await.map_err(internal_error)?;
            }
            Ok(())
        },
    )
    .await?;
    let owned = Arc::clone(state);
    let (body, lease) = transaction_outcome::run_until_response(
        &state.mysql,
        move |tx| {
            Box::pin(async move {
                let row = persistence::refresh(tx, &id)
                    .await
                    .map_err(internal_error)?;
                let query = TransactionView::new(tx, &owned.mysql);
                let scope = Scope {
                    state: &owned,
                    user: &user,
                    project_id,
                    workspace_id: None,
                };
                let view = view::render(&query, &scope, &row, create).await?;
                Ok(Completion::Rollback(
                    serde_json::to_vec(&view).map_err(|_| FastApiError::internal())?,
                ))
            })
        },
        FastApiError::internal,
    )
    .await;
    let status = if create {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok(Response::owned_bytes(status, lease.hold(body?)).content_type("application/json"))
}

const MAX_DEADLOCK_ATTEMPTS: usize = 3;

/// Retry a whole Agent write transaction after InnoDB deadlocks. Only the
/// successful attempt's outcome reaches the cancellation publisher.
async fn write_with_deadlock_retry<T, F, Fut, P, PFut>(
    project_id: i64,
    create: bool,
    mut attempt: F,
    publish: P,
) -> Result<T, FastApiError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<(T, Option<PendingCancellations>), WriteError>>,
    P: FnOnce(Option<PendingCancellations>) -> PFut,
    PFut: Future<Output = Result<(), FastApiError>>,
{
    let mut attempt_number = 0;
    let (outcome, pending) = loop {
        attempt_number += 1;
        match attempt().await {
            Ok((outcome, pending)) => break (outcome, pending),
            Err(WriteError::Deadlock(error)) if attempt_number < MAX_DEADLOCK_ATTEMPTS => {
                tracing::warn!(
                    project_id,
                    create,
                    attempt = attempt_number,
                    %error,
                    "Restarting project chat Agent write after MySQL deadlock"
                );
            }
            Err(WriteError::Deadlock(error)) => return Err(internal_error(error)),
            Err(WriteError::Response(error)) => return Err(error),
        }
    };
    publish(pending).await?;
    Ok(outcome)
}

async fn write_once<M>(
    state: &Arc<ProjectState>,
    mysql: &M,
    project_id: i64,
    agent_id: Option<&str>,
    principal: &TransactionSessionUser,
    body: Value,
) -> Result<((UserRow, String), Option<PendingCancellations>), WriteError>
where
    M: Mysql<Transaction = MysqlTransactionService>,
{
    let create = agent_id.is_none();
    transaction_outcome::run(
        mysql,
        async |tx| {
            let user = session_user_in_transaction(tx, &principal.user_name)
                .await
                .map_err(session_auth_error)?;
            let input = Input::parse(body, create)?;
            let query = TransactionView::new(tx, &state.mysql);
            let repository = BoardSnapshotRepository::new(&query);
            let access = repository
                .require_cloud_project_role(project_id, user.id)
                .await
                .map_err(write_mysql_error)?
                .ok_or_else(cloud_project_not_found)?;
            if !has_permission(&access.role, "Maintainer") {
                return Err(FastApiError::forbidden("Insufficient permission").into());
            }
            let (mut agent, editor) = match agent_id {
                None => (
                    persistence::new_agent(project_id, user.id, &input),
                    Some(user.id),
                ),
                Some(id) => persistence::existing(&query, project_id, id, user.id, &input).await?,
            };
            let previous = persistence::values(&agent, editor);
            let scope = Scope {
                state,
                user: &user,
                project_id,
                workspace_id: access.workspace_id,
            };
            let creator = agent.created_by_user_id == Some(user.id);
            let initial = agent
                .metadata
                .take()
                .map(|v| v.0)
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            let mut meta = input.metadata(initial.clone(), creator)?;
            if input.changes_policy() && meta["runtime"] != "wegent" {
                binding::validate_policies(&query, &scope, &meta, &meta["runtime"]).await?;
            }
            let team_backed = meta["runtime"] == "wegent";
            let project_only = meta["authorization_version"] == 3;
            if input.share_with_project && !project_only
                || project_only
                    && (input.share_with_workspace
                        || !team_backed
                        || meta["visibility"] == "private"
                        || (!create && meta["wegent_team_id"] != initial["wegent_team_id"]))
            {
                return Err(unprocessable("Invalid project Agent authorization scope").into());
            }
            if team_backed
                && (input.status.as_deref() != Some("archived") || input.changes_policy())
            {
                team::authorize(&query, &scope, user.id, &meta, &input, None).await?;
                // A workspace grant must not silently undo an owner's explicit departure.
                if let Some(team_id) = meta["wegent_team_id"].as_i64() {
                    let restricted: Option<(i64,)> = query
                        .fetch_optional(
                            agreements::records::restricted(),
                            (team_id, project_id.to_string(), user.id),
                        )
                        .await
                        .map_err(write_mysql_error)?;
                    if restricted.is_some() {
                        return Err(FastApiError::forbidden(
                            "Project invitation requires owner approval",
                        )
                        .into());
                    }
                }
                agent.device_id = None;
                agent.local_project_id = None;
            }
            binding::apply(&query, &scope, &input, &mut agent, &mut meta).await?;
            if let Some(name) = &input.name {
                agent.name = Some(name.clone());
                agent.title = Some(name.clone());
            }
            if let Some(description) = &input.capability_description {
                agent.description = Some(description.trim().to_string());
            }
            if let Some(status) = &input.status {
                agent.status = Some(status.clone());
            }

            agent.metadata = Some(Json(meta));
            drop(query);
            let pending = if create {
                persistence::insert(tx, &agent, user.id)
                    .await
                    .map_err(write_mysql_error)?;
                if !team_backed {
                    persistence::share(tx, &scope, &agent).await?;
                }
                None
            } else {
                if input.status.as_deref() == Some("active") {
                    if !team_backed && input.share_with_workspace {
                        persistence::share(tx, &scope, &agent).await?;
                    }
                    let query = TransactionView::new(tx, &state.mysql);
                    if team_backed {
                        team::binding(
                            &query,
                            scope.project_id,
                            scope.workspace_id,
                            team::get_supported(
                                &query,
                                agent.bot_config().wegent_team_id().ok_or_else(revoked)?,
                            )
                            .await?
                            .ok_or_else(revoked)?,
                            project_only,
                        )
                        .await?;
                    } else {
                        view::require_grant(&query, &agent, scope.workspace_id).await?;
                    }
                }
                persistence::update(tx, &mut agent, previous, &initial, user.id)
                    .await
                    .map_err(write_mysql_error)?;
                let current = ChatAgentRow {
                    id: agent.id.clone(),
                    cloud_project_id: agent.cloud_project_id.clone(),
                    status: agent.status.clone().unwrap_or_default(),
                    name: agent.name.clone(),
                    title: agent.title.clone(),
                    created_by_user_id: agent.created_by_user_id.map(i64::from),
                    deleted_at: agent.deleted_at,
                    metadata: agent.metadata.take(),
                };
                Some(
                    revoke_unauthorized_project_work(
                        tx,
                        state,
                        project_id,
                        user.id,
                        Some(&current),
                        None,
                    )
                    .await
                    .map_err(write_mysql_error)?,
                )
            };
            Ok(Completion::Commit(((user, agent.id), pending)))
        },
        write_transaction_error,
    )
    .await
}

#[cfg(test)]
pub(super) async fn create_project_binding(mysql: &brz_mysql::MysqlService, body: Value) -> String {
    let input = Input::parse(body, true).unwrap();
    let meta = input.metadata(json!({}), true).unwrap();
    let mut agent = persistence::new_agent(1001, 7, &input);
    mysql
        .with_transaction(async |tx| {
            let query = TransactionView::new(tx, mysql);
            team::authorize_binding(&query, 7, 1001, Some(2001), &meta, &input)
                .await
                .unwrap();
            drop(query);
            agent.metadata = Some(Json(meta.clone()));
            persistence::insert(tx, &agent, 7).await
        })
        .await
        .unwrap();
    agent.id
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_mysql::{
        FromMysqlRow, Mysql, MysqlArgs, MysqlError, MysqlExecution, MysqlResult, MysqlRouteKey,
        MysqlRouting, MysqlService, MysqlTransaction,
    };
    use std::collections::VecDeque;
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    fn deadlock() -> MysqlError {
        MysqlError::Database {
            code: Some(1213),
            sql_state: Some("40001".to_owned()),
            message: "Deadlock found when trying to get lock".to_owned(),
        }
    }

    #[derive(Clone, Default)]
    struct DeadlockMysql {
        executions: Arc<AtomicUsize>,
        failures: Arc<Mutex<VecDeque<MysqlError>>>,
        committed: Arc<Mutex<Vec<usize>>>,
    }

    struct DeadlockTransaction {
        staged: Vec<usize>,
        executions: Arc<AtomicUsize>,
        failures: Arc<Mutex<VecDeque<MysqlError>>>,
    }

    impl Mysql for DeadlockMysql {
        type Transaction = DeadlockTransaction;

        fn with_route<R: MysqlRouting + 'static>(&self, _: R) -> MysqlService {
            panic!("the unit test has no pool")
        }

        fn route<K: MysqlRouteKey>(&self, _: K) -> Self {
            self.clone()
        }

        async fn execute<S, A>(&self, _: S, _: A) -> MysqlResult<MysqlExecution>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
        {
            panic!("unexpected direct write")
        }

        async fn fetch_optional<S, A, T>(&self, _: S, _: A) -> MysqlResult<Option<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(None)
        }

        async fn fetch_one<S, A, T>(&self, _: S, _: A) -> MysqlResult<T>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Err(MysqlError::RowNotFound)
        }

        fn fetch<'service, S, A, T>(
            &'service self,
            _: S,
            _: A,
        ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'service
        where
            S: AsRef<str> + Send + 'service,
            A: MysqlArgs + Send + 'service,
            T: FromMysqlRow + Send + 'service,
        {
            futures_util::stream::empty()
        }

        async fn fetch_all<S, A, T>(&self, _: S, _: A) -> MysqlResult<Vec<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(Vec::new())
        }

        async fn with_transaction<T, F>(&self, operation: F) -> MysqlResult<T>
        where
            T: Send,
            F: for<'transaction> AsyncFnOnce(&'transaction mut Self::Transaction) -> MysqlResult<T>
                + Send,
        {
            let mut transaction = DeadlockTransaction {
                staged: Vec::new(),
                executions: Arc::clone(&self.executions),
                failures: Arc::clone(&self.failures),
            };
            let result = operation(&mut transaction).await;
            if result.is_ok() {
                self.committed.lock().unwrap().extend(transaction.staged);
            }
            result
        }
    }

    impl MysqlTransaction for DeadlockTransaction {
        async fn execute<S, A>(&mut self, _: S, _: A) -> MysqlResult<MysqlExecution>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
        {
            let staged = self.executions.fetch_add(1, Ordering::AcqRel) + 1;
            self.staged.push(staged);
            if let Some(error) = self.failures.lock().unwrap().pop_front() {
                return Err(error);
            }
            Ok(MysqlExecution {
                rows_affected: 1,
                last_insert_id: 0,
            })
        }

        async fn fetch_optional<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Option<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(None)
        }

        async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<T>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Err(MysqlError::RowNotFound)
        }

        fn fetch<'transaction, S, A, T>(
            &'transaction mut self,
            _: S,
            _: A,
        ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'transaction
        where
            S: AsRef<str> + Send + 'transaction,
            A: MysqlArgs + Send + 'transaction,
            T: FromMysqlRow + Send + 'transaction,
        {
            futures_util::stream::empty()
        }

        async fn fetch_all<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Vec<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(Vec::new())
        }
    }

    #[derive(Clone, Default)]
    struct WriteAttempt {
        mysql: DeadlockMysql,
        attempts: Arc<AtomicUsize>,
    }

    impl WriteAttempt {
        fn new(mysql: DeadlockMysql) -> Self {
            Self {
                mysql,
                attempts: Arc::new(AtomicUsize::new(0)),
            }
        }

        fn next(
            &self,
        ) -> impl Future<Output = Result<((), Option<PendingCancellations>), WriteError>> + 'static
        {
            let mysql = self.mysql.clone();
            let attempts = Arc::clone(&self.attempts);
            async move {
                attempts.fetch_add(1, Ordering::AcqRel);
                transaction_outcome::run(
                    &mysql,
                    async |tx| {
                        tx.execute("INSERT INTO kinds VALUES (1)", ())
                            .await
                            .map_err(write_mysql_error)?;
                        Ok(Completion::Commit((
                            (),
                            Some(PendingCancellations::default()),
                        )))
                    },
                    write_transaction_error,
                )
                .await
            }
        }
    }

    struct CountingPublisher {
        publishes: Arc<AtomicUsize>,
        attempts: Arc<AtomicUsize>,
        published_at: Arc<AtomicUsize>,
    }

    impl CountingPublisher {
        fn publish(
            &self,
            _: Option<PendingCancellations>,
        ) -> impl Future<Output = Result<(), FastApiError>> + 'static {
            let publishes = Arc::clone(&self.publishes);
            let attempts = Arc::clone(&self.attempts);
            let published_at = Arc::clone(&self.published_at);
            async move {
                published_at.store(attempts.load(Ordering::Acquire), Ordering::Release);
                publishes.fetch_add(1, Ordering::AcqRel);
                Ok(())
            }
        }
    }

    #[tokio::test]
    async fn write_retries_a_deadlock_and_publishes_only_the_committed_attempt() {
        let mysql = DeadlockMysql::default();
        mysql.failures.lock().unwrap().push_back(deadlock());
        let attempt = WriteAttempt::new(mysql.clone());
        let publishes = Arc::new(AtomicUsize::new(0));
        let published_at = Arc::new(AtomicUsize::new(0));
        let publisher = CountingPublisher {
            publishes: Arc::clone(&publishes),
            attempts: Arc::clone(&attempt.attempts),
            published_at: Arc::clone(&published_at),
        };

        write_with_deadlock_retry(
            1001,
            true,
            || attempt.next(),
            |pending| publisher.publish(pending),
        )
        .await
        .expect("the retried write commits");

        assert_eq!(attempt.attempts.load(Ordering::Acquire), 2);
        assert_eq!(publishes.load(Ordering::Acquire), 1);
        assert_eq!(
            published_at.load(Ordering::Acquire),
            2,
            "only the committed attempt may publish cancellations"
        );
        assert_eq!(
            *mysql.committed.lock().unwrap(),
            [2],
            "the deadlocked attempt's staged write must roll back"
        );
    }

    #[tokio::test]
    async fn write_deadlock_retries_are_bounded() {
        let mysql = DeadlockMysql::default();
        for _ in 0..MAX_DEADLOCK_ATTEMPTS {
            mysql.failures.lock().unwrap().push_back(deadlock());
        }
        let attempt = WriteAttempt::new(mysql.clone());
        let publishes = Arc::new(AtomicUsize::new(0));
        let published_at = Arc::new(AtomicUsize::new(0));
        let publisher = CountingPublisher {
            publishes: Arc::clone(&publishes),
            attempts: Arc::clone(&attempt.attempts),
            published_at: Arc::clone(&published_at),
        };

        let error = write_with_deadlock_retry(
            1001,
            true,
            || attempt.next(),
            |pending| publisher.publish(pending),
        )
        .await
        .expect_err("deadlocks beyond the retry budget fail");

        assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            attempt.attempts.load(Ordering::Acquire),
            MAX_DEADLOCK_ATTEMPTS
        );
        assert_eq!(publishes.load(Ordering::Acquire), 0);
        assert!(mysql.committed.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn write_ordinary_mysql_errors_are_not_retried() {
        let mysql = DeadlockMysql::default();
        mysql
            .failures
            .lock()
            .unwrap()
            .push_back(MysqlError::Database {
                code: Some(1146),
                sql_state: Some("42S02".to_owned()),
                message: "Table missing".to_owned(),
            });
        let attempt = WriteAttempt::new(mysql.clone());
        let publishes = Arc::new(AtomicUsize::new(0));
        let published_at = Arc::new(AtomicUsize::new(0));
        let publisher = CountingPublisher {
            publishes: Arc::clone(&publishes),
            attempts: Arc::clone(&attempt.attempts),
            published_at: Arc::clone(&published_at),
        };

        let error = write_with_deadlock_retry(
            1001,
            true,
            || attempt.next(),
            |pending| publisher.publish(pending),
        )
        .await
        .expect_err("non-deadlock failures fail immediately");

        assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(attempt.attempts.load(Ordering::Acquire), 1);
        assert_eq!(publishes.load(Ordering::Acquire), 0);
        assert!(mysql.committed.lock().unwrap().is_empty());
    }

    use crate::cloud_projects::WorkbenchPublisher;
    use crate::loop_item_executions::{CancellationPublication, ExecutionCancellations};
    use crate::project_execution::Execution;
    use crate::{CloudModelDenial, DevicePresence, RunnerCloudModels, TeamGroupRoles};
    use wegent_identity::auth::TransactionSessionUser;
    use wegent_identity::user_reader::PublicUserReader;

    #[derive(Default)]
    struct TestCancellations {
        published: Arc<AtomicUsize>,
        runtime: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl ExecutionCancellations for TestCancellations {
        async fn terminal_on(
            &self,
            _: &mut MysqlTransactionService,
            _: &Execution,
            _: &str,
        ) -> MysqlResult<CancellationPublication> {
            let published = Arc::clone(&self.published);
            Ok(Box::pin(async move {
                published.fetch_add(1, Ordering::AcqRel);
                Ok(())
            }))
        }

        async fn publish_runtime(&self, rows: &[Execution]) {
            self.runtime.fetch_add(rows.len(), Ordering::AcqRel);
        }
    }

    struct NoopWorkbench;

    #[async_trait::async_trait]
    impl WorkbenchPublisher for NoopWorkbench {
        async fn invalidate(&self, _: String) {}
    }

    struct NoopPresence;

    #[async_trait::async_trait]
    impl DevicePresence for NoopPresence {
        async fn online_statuses(&self, devices: &[(i32, String)]) -> Vec<Option<String>> {
            vec![None; devices.len()]
        }
    }

    struct NoopTeamRoles;

    #[async_trait::async_trait]
    impl TeamGroupRoles for NoopTeamRoles {
        async fn effective_roles(
            &self,
            _: i64,
            _: &[String],
        ) -> MysqlResult<Vec<(String, String)>> {
            Ok(Vec::new())
        }

        async fn effective_role(&self, _: i64, _: &str) -> MysqlResult<Option<String>> {
            Ok(None)
        }
    }

    struct NoopCloudModels;

    #[async_trait::async_trait]
    impl RunnerCloudModels for NoopCloudModels {
        async fn selection_options(
            &self,
            _: &TransactionView<'_>,
            _: &UserRow,
            _: &[i64],
            _: &std::collections::HashSet<i64>,
        ) -> Result<(Vec<Value>, Vec<Value>), FastApiError> {
            Ok((Vec::new(), Vec::new()))
        }

        async fn require_cloud_model(
            &self,
            _: i32,
            _: &Value,
            _: Option<&UserRow>,
            _: Option<i64>,
        ) -> Result<(), CloudModelDenial> {
            Ok(())
        }

        async fn require_cloud_model_on(
            &self,
            _: &mut MysqlTransactionService,
            _: &UserRow,
            _: &Value,
            _: bool,
        ) -> Result<(), CloudModelDenial> {
            Ok(())
        }
    }

    fn test_project_state(
        mysql: &MysqlService,
        cancellations: Arc<TestCancellations>,
    ) -> ProjectState {
        ProjectState {
            workbench_events: Arc::new(NoopWorkbench),
            execution_cancellations: cancellations,
            mysql: mysql.clone(),
            redis: None,
            device_presence: Arc::new(NoopPresence),
            attachment_http: brz_http::Client::new(),
            issue_page_cache: crate::loop_item_pages::IssuePageCache::default(),
            jwt_key: "test-jwt-key".to_owned(),
            user_reader: Arc::new(PublicUserReader::new(mysql.clone())),
            team_group_roles: Arc::new(NoopTeamRoles),
            cloud_models: Arc::new(NoopCloudModels),
        }
    }

    async fn create_write_tables(mysql: &MysqlService) {
        mysql
            .execute(
                "CREATE TABLE users (id BIGINT PRIMARY KEY, user_name VARCHAR(255), password_hash VARCHAR(255) NOT NULL DEFAULT '', email VARCHAR(255), git_info JSON NOT NULL DEFAULT (JSON_OBJECT()), is_active BOOLEAN, role VARCHAR(32), auth_source VARCHAR(32) NOT NULL DEFAULT '', preferences TEXT NOT NULL DEFAULT ('{}'), created_at DATETIME NOT NULL DEFAULT '2026-01-01 00:00:00', updated_at DATETIME NOT NULL DEFAULT '2026-01-01 00:00:00')",
                (),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "INSERT INTO users (id, user_name, is_active, role) VALUES (7, 'owner', true, 'user')",
                (),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "CREATE TABLE kinds (id BIGINT PRIMARY KEY AUTO_INCREMENT, user_id INT, kind VARCHAR(50), name VARCHAR(255), namespace VARCHAR(128), json JSON, is_active BOOL, created_at DATETIME, updated_at DATETIME)",
                (),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "INSERT INTO kinds (id, user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES (2001, 7, 'CollaborationWorkspace', 'Space', 'default', JSON_OBJECT(), true, now(), now())",
                (),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "CREATE TABLE resource_members (id BIGINT PRIMARY KEY AUTO_INCREMENT, resource_type VARCHAR(50), resource_id BIGINT, entity_type VARCHAR(50), entity_id VARCHAR(100), role VARCHAR(50), status VARCHAR(50), entity_display_name TEXT, user_id INT, invited_by_user_id INT, share_link_id INT, reviewed_by_user_id INT, reviewed_at DATETIME, copied_resource_id INT, requested_at DATETIME, created_at DATETIME, updated_at DATETIME, UNIQUE(resource_type, resource_id, entity_type, entity_id))",
                (),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, role, status) VALUES ('CloudProject', 1001, 'workspace', '2001', 'Owner', 'approved'), ('Workspace', 2001, 'user', '7', 'Maintainer', 'approved')",
                (),
            )
            .await
            .unwrap();

        let integers = [
            "sequence_number",
            "next_item_number",
            "created_by_user_id",
            "updated_by_user_id",
            "assignee_user_id",
            "user_id",
            "added_by_user_id",
            "task_user_id",
            "assignee_team_id",
            "local_project_id",
            "backend_task_id",
            "linked_by_user_id",
            "size_bytes",
            "current_delivery_id",
            "version",
        ];
        let dates = [
            "start_at",
            "due_at",
            "created_at",
            "updated_at",
            "completed_at",
            "delivered_at",
            "deleted_at",
            "linked_at",
            "unlinked_at",
        ];
        let columns: Vec<String> = crate::cloud_projects::LOOP_ITEMS_COLUMNS
            .split(", ")
            .map(|field| {
                let name = field
                    .split(" AS ")
                    .next()
                    .unwrap()
                    .trim_start_matches("loop_items.");
                let kind = if name == "id" {
                    "VARCHAR(64) PRIMARY KEY"
                } else if name == "metadata" {
                    "JSON"
                } else if integers.contains(&name) {
                    "BIGINT"
                } else if dates.contains(&name) {
                    "DATETIME(6)"
                } else {
                    "TEXT"
                };
                format!("{name} {kind}")
            })
            .collect();
        mysql
            .execute(
                format!(
                    "CREATE TABLE loop_items ({}) ENGINE=InnoDB",
                    columns.join(",")
                ),
                (),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "INSERT INTO loop_items (id, resource_type, name, status, metadata, version, created_by_user_id) VALUES ('1001', 'project', 'Project', 'active', JSON_OBJECT('membership_mode', 'inherit'), 1, 7)",
                (),
            )
            .await
            .unwrap();

        let execution_integers = [
            "id",
            "executor_owner_user_id",
            "team_id",
            "backend_task_id",
            "automation_run_id",
            "assigner_user_id",
            "priority_weight",
            "attempt_no",
            "previous_execution_id",
            "last_event_seq",
            "retry_attempt",
            "max_retries",
            "approved_by_user_id",
            "version",
        ];
        let execution_dates = [
            "queued_at",
            "started_at",
            "completed_at",
            "lease_expires_at",
            "heartbeat_at",
            "claimed_at",
            "start_requested_at",
            "observed_at",
            "cancel_requested_at",
            "approved_at",
            "created_at",
            "updated_at",
        ];
        let execution_columns: Vec<String> = crate::loop_tasks::loop_repository::EXECUTION_COLUMNS
            .split(", ")
            .map(|field| {
                let name = field
                    .split(" AS ")
                    .next()
                    .unwrap()
                    .trim_start_matches("loop_item_executions.");
                let kind = if name == "id" {
                    "BIGINT PRIMARY KEY"
                } else if execution_integers.contains(&name) {
                    "BIGINT"
                } else if execution_dates.contains(&name) {
                    "DATETIME(6)"
                } else {
                    "TEXT"
                };
                format!("{name} {kind}")
            })
            .collect();
        mysql
            .execute(
                format!(
                    "CREATE TABLE loop_item_executions ({}) ENGINE=InnoDB",
                    execution_columns.join(",")
                ),
                (),
            )
            .await
            .unwrap();
    }

    async fn create_fixture_agent(state: &Arc<ProjectState>, mysql: &MysqlService) -> String {
        write(
            state,
            mysql,
            "1001",
            None,
            TransactionSessionUser {
                user_name: "owner".to_owned(),
            },
            json!({"name": "Reviewer"}),
        )
        .await
        .expect("the create write commits");
        let (id,): (String,) = mysql
            .fetch_one(
                "SELECT id FROM loop_items WHERE resource_type = 'chat_agent' ORDER BY id LIMIT 1",
                (),
            )
            .await
            .unwrap();
        id
    }

    async fn seed_queued_execution(mysql: &MysqlService, agent_id: &str) {
        mysql
            .execute(
                "INSERT INTO loop_item_executions (id, loop_item_id, cloud_project_id, agent_id, status, assigner_user_id, version, queued_at, created_at, updated_at) VALUES (1, 'missing-issue', '1001', ?, 'queued', 7, 1, now(), now(), now())",
                (agent_id,),
            )
            .await
            .unwrap();
    }

    pub(super) async fn setup_agent_project(mysql: &MysqlService) -> ProjectState {
        create_write_tables(mysql).await;
        test_project_state(mysql, Arc::default())
    }

    pub(super) async fn with_agent_write_database<F, Fut>(verify: F)
    where
        F: FnOnce(MysqlService) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
            .expect("set disposable loopback MySQL fixture address")
            .parse()
            .unwrap();
        assert!(
            address.ip().is_loopback(),
            "use a disposable loopback fixture"
        );
        let url = |database: &str| format!("mysql://root@{address}/{database}?ssl-mode=disabled");
        let admin = MysqlService::connect(&url("mysql")).await.unwrap();
        let database = format!(
            "agent_write_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        admin
            .execute(format!("CREATE DATABASE {database}"), ())
            .await
            .unwrap();
        let mysql = MysqlService::connect_with_options(
            &url(&database),
            brz_mysql::MysqlServiceOptions::default().with_max_connections(1),
        )
        .await
        .unwrap();
        let test_mysql = mysql.clone();
        let result = tokio::spawn(async move { verify(test_mysql).await }).await;
        mysql.close().await;
        admin
            .execute(format!("DROP DATABASE {database}"), ())
            .await
            .unwrap();
        admin.close().await;
        result.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
    async fn write_handler_retries_a_deadlock_and_publishes_only_the_committed_attempt() {
        with_agent_write_database(|mysql| async move {
            create_write_tables(&mysql).await;
            let cancellations = Arc::new(TestCancellations::default());
            let state = Arc::new(test_project_state(&mysql, Arc::clone(&cancellations)));
            let agent_id = create_fixture_agent(&state, &mysql).await;
            seed_queued_execution(&mysql, &agent_id).await;
            mysql
                .execute("SET @agent_write_deadlock_once = NULL", ())
                .await
                .unwrap();
            mysql
                .execute(
                    "CREATE TRIGGER agent_write_deadlock_once BEFORE UPDATE ON loop_items FOR EACH ROW BEGIN IF @agent_write_deadlock_once IS NULL THEN SET @agent_write_deadlock_once = 1; SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'simulated deadlock'; END IF; END",
                    (),
                )
                .await
                .unwrap();

            write(
                &state,
                &mysql,
                "1001",
                Some(&agent_id),
                TransactionSessionUser {
                    user_name: "owner".to_owned(),
                },
                json!({"version": 1, "name": "Renamed"}),
            )
            .await
            .expect("the deadlocked update retries and commits");

            let agent: (String, i64) = mysql
                .fetch_one(
                    "SELECT name, version FROM loop_items WHERE id = ?",
                    (agent_id.as_str(),),
                )
                .await
                .unwrap();
            assert_eq!(agent, ("Renamed".to_owned(), 2));
            let execution: (String, i64) = mysql
                .fetch_one(
                    "SELECT status, version FROM loop_item_executions WHERE id = 1",
                    (),
                )
                .await
                .unwrap();
            assert_eq!(execution, ("cancelled".to_owned(), 2));
            assert_eq!(
                cancellations.published.load(Ordering::Acquire),
                1,
                "only the committed attempt publishes its terminal cancellation"
            );
            assert_eq!(cancellations.runtime.load(Ordering::Acquire), 0);
        })
        .await;
    }

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
    async fn write_deadlock_retries_are_bounded_and_ordinary_errors_do_not_retry() {
        with_agent_write_database(|mysql| async move {
            create_write_tables(&mysql).await;
            let cancellations = Arc::new(TestCancellations::default());
            let state = Arc::new(test_project_state(&mysql, Arc::clone(&cancellations)));
            let agent_id = create_fixture_agent(&state, &mysql).await;
            seed_queued_execution(&mysql, &agent_id).await;
            mysql
                .execute("SET @agent_write_attempts = 0", ())
                .await
                .unwrap();
            mysql
                .execute(
                    "CREATE TRIGGER agent_write_deadlock_always BEFORE UPDATE ON loop_items FOR EACH ROW BEGIN SET @agent_write_attempts = @agent_write_attempts + 1; SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'simulated deadlock'; END",
                    (),
                )
                .await
                .unwrap();
            let error = write(
                &state,
                &mysql,
                "1001",
                Some(&agent_id),
                TransactionSessionUser {
                    user_name: "owner".to_owned(),
                },
                json!({"version": 1, "name": "Renamed"}),
            )
            .await
            .expect_err("deadlocks beyond the retry budget fail");
            assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
            let attempts: (i32,) = mysql
                .fetch_one("SELECT @agent_write_attempts", ())
                .await
                .unwrap();
            assert_eq!(attempts.0, 3);
            let agent: (String, i64) = mysql
                .fetch_one(
                    "SELECT name, version FROM loop_items WHERE id = ?",
                    (agent_id.as_str(),),
                )
                .await
                .unwrap();
            assert_eq!(agent, ("Reviewer".to_owned(), 1));
            let execution: (String, i64) = mysql
                .fetch_one(
                    "SELECT status, version FROM loop_item_executions WHERE id = 1",
                    (),
                )
                .await
                .unwrap();
            assert_eq!(execution, ("queued".to_owned(), 1));
            assert_eq!(cancellations.published.load(Ordering::Acquire), 0);

            mysql
                .execute("DROP TRIGGER agent_write_deadlock_always", ())
                .await
                .unwrap();
            mysql
                .execute("SET @agent_write_attempts = 0", ())
                .await
                .unwrap();
            mysql
                .execute(
                    "CREATE TRIGGER agent_write_ordinary_error BEFORE UPDATE ON loop_items FOR EACH ROW BEGIN SET @agent_write_attempts = @agent_write_attempts + 1; SIGNAL SQLSTATE '42000' SET MYSQL_ERRNO = 1146, MESSAGE_TEXT = 'simulated missing table'; END",
                    (),
                )
                .await
                .unwrap();
            let error = write(
                &state,
                &mysql,
                "1001",
                Some(&agent_id),
                TransactionSessionUser {
                    user_name: "owner".to_owned(),
                },
                json!({"version": 1, "name": "Renamed"}),
            )
            .await
            .expect_err("ordinary database failures fail immediately");
            assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
            let attempts: (i32,) = mysql
                .fetch_one("SELECT @agent_write_attempts", ())
                .await
                .unwrap();
            assert_eq!(attempts.0, 1);
            assert_eq!(cancellations.published.load(Ordering::Acquire), 0);
        })
        .await;
    }

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
    async fn team_share_preserves_deadlocks_and_keeps_permission_failures_non_retryable() {
        with_agent_write_database(|mysql| async move {
            create_write_tables(&mysql).await;
            mysql
                .execute(
                    "INSERT INTO kinds (id, user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES (3001, 7, 'Team', 'Shared team', 'default', JSON_OBJECT(), true, now(), now())",
                    (),
                )
                .await
                .unwrap();
            mysql
                .execute("SET @team_share_deadlock = NULL", ())
                .await
                .unwrap();
            mysql
                .execute(
                    "CREATE TRIGGER team_share_deadlock_once BEFORE INSERT ON resource_members FOR EACH ROW BEGIN IF @team_share_deadlock IS NULL THEN SET @team_share_deadlock = 1; SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'simulated deadlock'; END IF; END",
                    (),
                )
                .await
                .unwrap();
            assert!(matches!(
                team::share(&mysql, 7, 1001, 2001, 3001, false).await,
                Err(WriteError::Deadlock(_))
            ));
            team::share(&mysql, 7, 1001, 2001, 3001, false)
                .await
                .expect("the retry commits the Team share");

            mysql
                .execute(
                    "DELETE FROM resource_members WHERE resource_type = 'Team' AND resource_id = 3001",
                    (),
                )
                .await
                .unwrap();
            mysql
                .execute("UPDATE kinds SET user_id = 9 WHERE id = 3001", ())
                .await
                .unwrap();
            let error = team::share(&mysql, 7, 1001, 2001, 3001, false)
                .await
                .expect_err("an unauthorized Team share is rejected");
            assert!(matches!(error, WriteError::Response(_)));
        })
        .await;
    }
}
