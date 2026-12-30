// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Runner policy checks shared by project Agent bindings and Bot edits.
use super::{
    internal_error,
    runner_selection::{native_shell, policy},
};
use crate::{
    RunnerCloudModels,
    http_compat::FastApiError,
    loop_item_executions::{
        queue_targets::visible_environment_ids, runner_annotation::device_candidates,
        runner_eligibility::supports_model,
    },
};
use brz_http_server::StatusCode;
use brz_mysql::Mysql;
use serde_json::{Value, json};
use wegent_identity::auth::UserRow;
use wegent_python_compat::py_set_order::SetOrder;

fn routing(code: &str, message: &str) -> FastApiError {
    FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({"detail":{"error_code":code,"message":message}}),
    )
}

/// Standalone Bot edits use the editor's own visible devices and model grants.
pub async fn validate_bot_policies(
    mysql: &impl Mysql,
    cloud_models: &dyn RunnerCloudModels,
    user: &UserRow,
    meta: &mut Value,
    runtime: &str,
) -> Result<(), FastApiError> {
    policy(&mut meta["execution_policy"], true)?;
    policy(&mut meta["model_policy"], false)?;
    let authorized = visible_environment_ids(mysql, user.id, None)
        .await
        .map_err(internal_error)?;
    validate(
        mysql,
        cloud_models,
        user,
        meta,
        &json!(runtime),
        &authorized,
    )
    .await
}

pub(super) async fn validate(
    mysql: &impl Mysql,
    cloud_models: &dyn RunnerCloudModels,
    user: &UserRow,
    meta: &Value,
    runtime: &Value,
    authorized: &SetOrder,
) -> Result<(), FastApiError> {
    let policy = &meta["execution_policy"];
    let model_policy = &meta["model_policy"];
    if policy.is_null() && model_policy.is_null() {
        return Ok(());
    }
    if policy.is_null() || model_policy.is_null() {
        return Err(routing(
            "RUNNER_CONFIGURATION_REQUIRED",
            "Configure both environment and model policies",
        ));
    }
    if native_shell(runtime).is_none() {
        return Err(routing(
            "RUNNER_RUNTIME_MISMATCH",
            "Runner policies require a native executor",
        ));
    }
    let candidates = device_candidates(mysql, authorized, policy, user.id, true)
        .await
        .map_err(internal_error)?;
    let fixed = policy["mode"] == "fixed";
    if fixed && candidates.is_empty() {
        return Err(routing(
            "RUNNER_ENVIRONMENT_UNAVAILABLE",
            "The selected environment is not authorized",
        ));
    }
    if model_policy["mode"] != "fixed" {
        return Ok(());
    }
    let model = &model_policy["model"];
    if model["runtime"] != *runtime {
        return Err(routing(
            "RUNNER_RUNTIME_MISMATCH",
            "The selected model does not support the executor",
        ));
    }
    if model["source"] == "cloud" {
        cloud_models
            .require_cloud_model(user.id, model, Some(user), None)
            .await
            .map_err(|e| match e {
                crate::CloudModelDenial::Denied => {
                    routing("RUNNER_MODEL_UNAVAILABLE", "Cloud model is unavailable")
                }
                crate::CloudModelDenial::Internal(_) => FastApiError::internal(),
            })?;
        if !fixed {
            return Ok(());
        }
    }
    if (model["source"] == "native" || model["runtime"] == "acp") && !fixed {
        return Err(routing(
            "RUNNER_MODEL_UNAVAILABLE",
            "Local models require a fixed environment",
        ));
    }
    if !candidates.iter().any(|v| supports_model(v, model)) {
        return Err(routing(
            "RUNNER_MODEL_UNAVAILABLE",
            "No authorized environment supports the selected model; select another model",
        ));
    }
    Ok(())
}
