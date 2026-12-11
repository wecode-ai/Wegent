// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::stand_in::settings_error;
use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) async fn collect_assistant_message_inbox(&self) -> Result<(), AppIpcError> {
        let Some(connection) = self.verified_grant_connection().await? else {
            return Ok(());
        };
        let Some(user) = connection.authenticated_user_id else {
            return Ok(());
        };
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if !settings["lifecycle"]["status"].is_null() {
            return Ok(());
        }
        let device = self.cloud_device_id()?;
        let cursor = store
            .assistant_delivery_cursor(user, &connection.backend_url, &device)
            .map_err(settings_error)?;
        let encoded = url::form_urlencoded::byte_serialize(device.as_bytes()).collect::<String>();
        // Fetch one bounded page per tick; persisted work remains deliverable when fetch fails.
        let fetched = Self::runtime_http_on(
            &connection,
            reqwest::Method::GET,
            &format!("/v1/assistant-messages?after={cursor}&deviceId={encoded}"),
            None,
        )
        .await;
        self.check_assistant_inbox_account(&connection)?;
        let fetch_result = fetched.and_then(|page| {
            let events = page["events"].as_array().ok_or_else(|| {
                AppIpcError::new(
                    "cloud_response_invalid",
                    "Assistant message events are missing",
                )
            })?;
            store
                .stage_assistant_deliveries(user, &connection.backend_url, &device, events)
                .map_err(settings_error)
        });
        let due_at = now_ms();
        {
            self.check_assistant_inbox_account(&connection)?;
            let events = store
                .due_assistant_deliveries(user, &connection.backend_url, &device, due_at)
                .map_err(settings_error)?;
            for event in events {
                let sequence = event["sequence"].as_i64().ok_or_else(|| {
                    AppIpcError::new(
                        "cloud_response_invalid",
                        "Assistant message sequence is missing",
                    )
                })?;
                let result = self
                    .deliver_assistant_inbox_event(&connection, &device, &event)
                    .await;
                let retry_at = if let Err(error) = result {
                    log_executor_event(
                        "Assistant inbox delivery deferred",
                        &[("sequence", sequence.to_string()), ("code", error.code)],
                    );
                    Some(due_at.saturating_add(30_000))
                } else {
                    None
                };
                store
                    .finish_assistant_delivery(
                        user,
                        &connection.backend_url,
                        &device,
                        sequence,
                        retry_at,
                    )
                    .map_err(settings_error)?;
            }
        }
        fetch_result
    }

    fn check_assistant_inbox_account(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<(), AppIpcError> {
        if self
            .backend_connection_snapshot()?
            .as_ref()
            .is_none_or(|current| {
                super::runtime_owner::connection_owner_key(current)
                    != super::runtime_owner::connection_owner_key(connection)
            })
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "The connected account changed",
            ));
        }
        Ok(())
    }

    async fn deliver_assistant_inbox_event(
        &self,
        connection: &ConnectionConfig,
        device: &str,
        event: &Value,
    ) -> Result<(), AppIpcError> {
        self.check_assistant_inbox_account(connection)?;
        self.stand_in_assistant_message(event["payload"].clone())
            .await?;
        let ack = Self::runtime_http_on(
            connection,
            reqwest::Method::POST,
            "/v1/assistant-messages/ack",
            Some(&json!({"sequence":event["sequence"],"deviceId":device})),
        )
        .await?;
        if ack["acknowledged"] != true {
            return Err(AppIpcError::new(
                "cloud_response_invalid",
                "Assistant message acknowledgement was rejected",
            ));
        }
        Ok(())
    }
}
