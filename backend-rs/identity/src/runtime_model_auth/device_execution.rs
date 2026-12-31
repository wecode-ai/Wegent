// SPDX-License-Identifier: Apache-2.0

//! A claim's signed routing constraints never confer access by themselves.
//! Keep both proofs in one Authorization value so losing one cannot turn
//! project inference into an unrestricted personal model request.

use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceExecution {
    pub id: i64,
    pub claim: i64,
    pub project: String,
    pub issue: String,
    pub actor: i64,
    pub owner: i64,
    pub device: String,
    pub instance: String,
    pub runner: i64,
    pub task: String,
    pub resume: Option<ManagerActivity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<DeviceTurn>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceTurn {
    pub task: String,
    pub nonce: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManagerActivity {
    pub message: String,
    pub task: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceModelBinding {
    pub execution: DeviceExecution,
    pub model_kind_id: i64,
    pub model_user_id: i32,
    pub model_user_name: String,
    pub project_model_grant: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DeviceGrant {
    pub binding: DeviceModelBinding,
    key_hash: String,
}

impl DeviceModelBinding {
    /// A routing proof is not a user credential. Its consumer must authenticate
    /// the device and match the original account, task and runner separately.
    pub fn verify_scope(config: &AuthConfig, value: &str) -> Option<Self> {
        crate::jwt_compat::decode_jose(
            value.strip_prefix(wegent_protocol::collaboration::DEVICE_MODEL_BINDING_PREFIX)?,
            crate::auth::decoding_keys(config),
            crate::auth::algorithm(config)?,
        )
    }
}

pub(super) fn principal(config: &AuthConfig, value: &str) -> Option<TransactionRuntimeModelUser> {
    let (proof, key) = value.split_once('~')?;
    if !key.starts_with("wg-") || key.len() <= 3 {
        return None;
    }
    let binding = DeviceModelBinding::verify_scope(config, proof)?;
    let run = &binding.execution;
    if run.runner <= 0
        || run.id <= 0
        || run.claim <= 0
        || run.owner <= 0
        || run.actor <= 0
        || run.device.is_empty()
        || run.task.is_empty()
        || run.instance.is_empty()
        || run.project.is_empty()
        || run.issue.is_empty()
        || binding.model_kind_id <= 0
        || binding.model_user_id <= 0
        || binding.model_user_name.is_empty()
        || binding.project_model_grant.is_some_and(|id| id <= 0)
        || (binding.project_model_grant.is_none() && run.actor != i64::from(binding.model_user_id))
    {
        return None;
    }
    Some(TransactionRuntimeModelUser::Inference(
        binding.model_user_name.clone(),
        binding.model_kind_id,
        Some(InferenceGrant::Device(std::sync::Arc::new(DeviceGrant {
            binding,
            key_hash: hex_sha256(key.as_bytes()),
        }))),
    ))
}

impl DeviceGrant {
    pub(super) async fn model_user(
        &self,
        tx: &mut impl brz_mysql::MysqlTransaction,
        name: &str,
    ) -> Result<UserRow, FastApiError> {
        let owner = verify_personal_api_key_on(tx, &self.key_hash)
            .await
            .map_err(|_| FastApiError::unhandled())?
            .filter(|user| i64::from(user.id) == self.binding.execution.owner)
            .ok_or_else(|| FastApiError::unauthorized("Device account unavailable"))?;
        let user = if owner.id == self.binding.model_user_id {
            owner
        } else {
            crate::auth::user_by_name_in_transaction(tx, name)
                .await
                .map_err(crate::auth::session_auth_error)?
        };
        if user.id != self.binding.model_user_id || user.user_name != name {
            return Err(FastApiError::forbidden("Model account changed"));
        }
        Ok(user)
    }
}
