// SPDX-License-Identifier: Apache-2.0

//! Retry an entire Issue comment transaction once on a pre-commit MySQL deadlock.
//! Publication IDs and delivery of notifications stay outside the retry boundary.
use super::{FastApiError, internal_error};
use brz_mysql::{MysqlError, MysqlTransactionService};

use wegent_identity::{
    auth::UserRow,
    flexible_auth::{DeferredFlexibleUser, DeferredUserError, deferred_user_in_transaction},
};

#[derive(Debug)]
pub(super) enum WriteError {
    Database(MysqlError),
    Request(FastApiError),
}

impl From<MysqlError> for WriteError {
    fn from(error: MysqlError) -> Self {
        Self::Database(error)
    }
}
impl From<FastApiError> for WriteError {
    fn from(error: FastApiError) -> Self {
        Self::Request(error)
    }
}

impl WriteError {
    pub(super) fn retryable(&self, retried: bool) -> bool {
        !retried && matches!(self, Self::Database(error) if error.database_code() == Some(1213))
    }
    pub(super) fn into_http(self) -> FastApiError {
        match self {
            Self::Database(error) => internal_error(error),
            Self::Request(error) => error,
        }
    }
}

pub(super) async fn resolve_user(
    tx: &mut MysqlTransactionService,
    principal: DeferredFlexibleUser,
) -> Result<UserRow, WriteError> {
    match deferred_user_in_transaction(tx, principal).await {
        Ok(user) => Ok(user),
        Err(DeferredUserError::Unauthorized) => {
            Err(FastApiError::unauthorized("Could not validate credentials").into())
        }
        Err(DeferredUserError::Mysql(error)) => Err(error.into()),
    }
}

// Keep the operation within its request's concrete borrow lifetimes.
macro_rules! persist {
    ($mysql:expr, $principal:expr, async |$tx:ident, $user:ident| $body:block) => {{
        use crate::project_activity_comments::{internal_detail, write};
        use wegent_backend_persistence::transaction_outcome::{self, Completion};
        async {
            let mut retried = false;
            loop {
                let result = transaction_outcome::run(
                    $mysql,
                    async |$tx| {
                        let $user = &write::resolve_user($tx, $principal.clone()).await?;
                        let result: Result<_, write::WriteError> = async $body.await;
                        result.map(Completion::Commit)
                    },
                    || internal_detail().into(),
                )
                .await;
                match result {
                    Err(error) if error.retryable(retried) => {
                        tracing::warn!("Retrying Issue comment transaction after MySQL deadlock");
                        retried = true;
                    }
                    other => break other.map_err(write::WriteError::into_http),
                }
            }
        }
    }};
}
pub(super) use persist;

#[cfg(test)]
mod tests {
    use super::*;

    fn failure(code: u16) -> WriteError {
        MysqlError::Database {
            code: Some(code),
            sql_state: None,
            message: "test".into(),
        }
        .into()
    }

    #[test]
    fn retries_only_the_first_deadlock() {
        assert!(failure(1213).retryable(false));
        assert!(!failure(1213).retryable(true));
        assert!(!failure(1205).retryable(false));
        assert!(!WriteError::Request(FastApiError::internal()).retryable(false));
    }
}
