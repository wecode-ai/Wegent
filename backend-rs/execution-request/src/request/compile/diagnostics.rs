// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) fn compilation_mysql_error(
    input: &BuildExecutionRequestInput<'_>,
    step: &'static str,
    error: &brz_mysql::MysqlError,
) -> FastApiError {
    tracing::warn!(
        task_id = input.task_id,
        subtask_id = input.assistant_subtask_id,
        request_id = input.request_id,
        step,
        reason = wegent_execution_preparation::mysql_failure_kind(error),
        mysql_code = error.database_code(),
        "execution request database step failed"
    );
    FastApiError::internal()
}

pub(super) fn compilation_model_error(
    input: &BuildExecutionRequestInput<'_>,
    step: &'static str,
    error: ModelResolutionError,
) -> FastApiError {
    match error {
        ModelResolutionError::Mysql(error) => compilation_mysql_error(input, step, &error),
        ModelResolutionError::Invalid(_) => {
            tracing::warn!(
                task_id = input.task_id,
                subtask_id = input.assistant_subtask_id,
                request_id = input.request_id,
                step,
                reason = "invalid_model_binding",
                "execution request model lookup failed"
            );
            model_resolution_error(error)
        }
    }
}
