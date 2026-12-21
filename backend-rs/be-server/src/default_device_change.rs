// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_redis::Redis;

#[async_trait::async_trait]
impl wegent_backend_users::state::DefaultDeviceNotifier for crate::AppState {
    async fn changed(&self, user_id: i32, target: &str) {
        if let Some(redis) = &self.redis
            && let Err(error) = redis.del(format!("channel:user_device:{user_id}")).await
        {
            tracing::warn!(%error, user_id, "failed to clear IM device selection");
        }
        let cloud = target == "cloud";
        let name = if cloud {
            None
        } else {
            match wegent_devices::devices::list_all_devices(&self.devices_state(), user_id, None)
                .await
            {
                Ok(devices) => devices
                    .iter()
                    .find(|device| device.device_id() == target)
                    .map(|device| device.name().to_owned()),
                Err(_) => {
                    tracing::warn!(user_id, "failed to resolve IM device name");
                    None
                }
            }
        };
        crate::default_device_notification::notify(self, user_id, cloud, name.as_deref()).await;
    }
}

impl crate::AppState {
    pub(crate) fn im_channel_running(&self, channel_id: i64, channel_type: &str) -> bool {
        channel_type == "dingtalk"
            && self
                .dingtalk_channels
                .get()
                .is_some_and(|channels| channels.is_running(channel_id))
    }
}
