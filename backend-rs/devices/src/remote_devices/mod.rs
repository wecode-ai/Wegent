// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Remote Docker and native executor onboarding.

mod command;
pub use command::{DEFAULT_INSTALLER, DefaultProvider, Provider};

use crate::{DevicesState, http_compat::FastApiError};
use serde_json::{Value, json};
use wegent_identity::{personal_key, user_reader::users_projection};

fn container_name(body: Option<&Value>) -> Result<&str, FastApiError> {
    let error = |kind: &str, msg: &str, input: &Value, ctx: Value| {
        let mut detail = json!({"type":kind,"loc":["body"],"msg":msg,"input":input,
            "url":format!("https://errors.pydantic.dev/2.12/v/{kind}")});
        if kind != "model_attributes_type" {
            detail["loc"] = json!(["body", "container_name"]);
        }
        if !ctx.is_null() {
            detail["ctx"] = ctx;
        }
        FastApiError::request_validation(vec![detail])
    };
    let body = body.unwrap_or(&Value::Null);
    if !body.is_null() && !body.is_object() {
        return Err(error(
            "model_attributes_type",
            "Input should be a valid dictionary or object to extract fields from",
            body,
            Value::Null,
        ));
    }
    let Some(value) = body.get("container_name") else {
        return Ok("wegent-remote-device");
    };
    let name = value.as_str().ok_or_else(|| {
        error(
            "string_type",
            "Input should be a valid string",
            value,
            Value::Null,
        )
    })?;
    match name.chars().count() {
        0 => Err(error(
            "string_too_short",
            "String should have at least 1 character",
            value,
            json!({"min_length":1}),
        )),
        129.. => Err(error(
            "string_too_long",
            "String should have at most 128 characters",
            value,
            json!({"max_length":128}),
        )),
        _ => Ok(name),
    }
}

#[brz_http_server::post("/api/remote-devices/docker/start-command")]
async fn start_command(
    #[inject(state)] state: &DevicesState,
    #[header("host")] host: Option<&str>,
    #[header("x-forwarded-proto")] scheme: Option<&str>,
    body: Option<Value>,
    #[auth] user: wegent_identity::auth::DirectAccountSession,
) -> Result<Value, FastApiError> {
    let container = container_name(body.as_ref())?;
    let id = {
        let h = wegent_socket_events::socketio_emit::uuid4_hex();
        format!(
            "{}-{}-{}-{}-{}",
            &h[..8],
            &h[8..12],
            &h[12..16],
            &h[16..20],
            &h[20..]
        )
    };
    let name = format!(
        "{}-remote-{}",
        user.0.user_name,
        id.rsplit('-').next().unwrap_or_default()
    );
    let token = personal_key::generate();
    personal_key::insert(
        &state.mysql,
        user.0.id,
        &token,
        &format!("{}-remote-device", user.0.user_name),
        "Auto-generated for remote Docker device",
    )
    .await
    .map_err(|_| FastApiError::unhandled())?;
    // The key commit expires the ORM owner. Confirm the owner still exists before delivery.
    let owner: Option<brz_mysql::MysqlRow> = state
        .mysql
        .fetch_optional(
            format!(
                "SELECT {} \nFROM users \nWHERE users.id = {}",
                users_projection(),
                user.0.id
            ),
            (),
        )
        .await
        .map_err(|_| FastApiError::unhandled())?;
    owner.ok_or_else(FastApiError::unhandled)?;
    let origin = format!(
        "{}://{}",
        scheme.unwrap_or("http"),
        host.unwrap_or_default()
    );
    command::build(
        state.cloud_runtime_features.remote_device_provider(),
        container,
        &origin,
        &id,
        &name,
        &token,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn optional_body_validates_before_issuing_keys() {
        assert_eq!(container_name(None).ok(), Some("wegent-remote-device"));
        assert!(container_name(Some(&json!({"container_name":"界".repeat(128)}))).is_ok());
        for body in [
            json!([]),
            json!({"container_name":null}),
            json!({"container_name":""}),
            json!({"container_name":"a".repeat(129)}),
        ] {
            assert!(container_name(Some(&body)).is_err());
        }
    }
}
