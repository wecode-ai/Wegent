// SPDX-License-Identifier: Apache-2.0
//! Project deletion must fence new executions and confirm the device closed its session.
use super::{Lease, Outcome, TaskMutationsState};
use brz_mysql::MysqlResult;
use brz_redis::{Redis, RedisBytes, RedisService, SetExpiration, SetOptions};
use serde_json::Value;
use std::{future::Future, pin::Pin, time::Duration};
use wegent_device_identity::{
    DeviceKindRow, device_connection_route_id, device_identity_ids, kinds_device_query,
    record_id_from_route, resolve_device_alias,
};
use wegent_socket_events::socketio_emit::{SOCKETIO_CHANNEL, emit_message_with_callback};

const NAMESPACE: &str = "/local-executor";
const RELEASE: &str = "
        local value = redis.call('GET', KEYS[1])
        if not value then return 1 end
        if cjson.decode(value)[ARGV[1]] ~= ARGV[2] then return 0 end
        return redis.call('DEL', KEYS[1])
        ";

pub(super) struct Target {
    current: Option<String>,
    finished: bool,
    running_devices: Option<Vec<String>>,
}

impl Target {
    pub(super) fn from_payload(payload: &Value) -> Self {
        Self {
            current: payload["spec"]["device_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            finished: matches!(
                payload["status"]["status"].as_str(),
                Some("COMPLETED" | "FAILED" | "CANCELLED" | "DELETE")
            ),
            running_devices: None,
        }
    }

    pub(super) fn has_live_device(&self) -> bool {
        if let Some(devices) = &self.running_devices {
            return !devices.is_empty();
        }
        !self.finished && self.current.is_some()
    }

    pub(super) fn is_finished(&self) -> bool {
        self.finished
    }

    pub(super) fn mark_run_finished(&mut self) {
        self.finished = true;
    }

    pub(super) fn use_running_device_refs(&mut self, devices: Vec<String>) {
        self.running_devices = Some(devices);
    }

    fn lookups<'a>(&'a self, devices: &'a [String]) -> Vec<&'a str> {
        let mut ids: Vec<_> = devices.iter().map(String::as_str).collect();
        if self.running_devices.is_none() && !self.finished {
            ids.extend(self.current.as_deref());
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    fn needs_confirmation(&self, device: &str) -> bool {
        if let Some(devices) = &self.running_devices {
            return devices.iter().any(|id| id == device);
        }
        !self.finished
            && self
                .current
                .as_deref()
                .is_none_or(|current| current == device)
    }
}

fn supported_socket(info: &Value) -> Option<&str> {
    if info["runtime_features"]["projectTaskClose"].as_bool() != Some(true) {
        return None;
    }
    info["socket_id"].as_str().filter(|s| !s.is_empty())
}

fn decode(bytes: &RedisBytes) -> Value {
    serde_json::from_slice(bytes.as_ref()).unwrap_or(Value::Null)
}

fn online_key(owner: i64, id: &str) -> String {
    format!("device:online:{owner}:{id}")
}

async fn read(redis: &RedisService, owner: i64, id: &str) -> Result<Value, Outcome> {
    Ok(redis
        .get::<_, RedisBytes>(online_key(owner, id))
        .await
        .map_err(|_| Outcome::Unavailable)?
        .as_ref()
        .map(decode)
        .unwrap_or(Value::Null))
}

#[derive(Default)]
pub(super) struct Routes(Option<DeviceAliases>);

enum DeviceAliases {
    Loading(Pin<Box<dyn Future<Output = MysqlResult<Vec<DeviceKindRow>>> + Send>>),
    Loaded(MysqlResult<Vec<DeviceKindRow>>),
}

impl DeviceAliases {
    async fn rows(&mut self) -> Result<&[DeviceKindRow], Outcome> {
        if let Self::Loading(query) = self {
            // A per-task timeout must not discard the batch's alias query.
            *self = Self::Loaded(query.as_mut().await);
        }
        match self {
            Self::Loaded(rows) => rows.as_deref().map_err(|_| Outcome::Failed),
            Self::Loading(_) => unreachable!("alias query completed"),
        }
    }
}

impl Routes {
    async fn online(
        &mut self,
        state: &TaskMutationsState,
        redis: &RedisService,
        owner: i64,
        id: &str,
    ) -> Result<Value, Outcome> {
        let info = read(redis, owner, id).await?;
        if info.as_object().is_some_and(|o| !o.is_empty()) || record_id_from_route(id).is_some() {
            return Ok(info);
        }
        // Snapshot the owner's historical aliases only on the first legacy miss.
        let aliases = self.0.get_or_insert_with(|| {
            let mysql = state.views.mysql.clone();
            DeviceAliases::Loading(Box::pin(async move {
                mysql.fetch_all(kinds_device_query(owner), ()).await
            }))
        });
        let rows = aliases.rows().await?;
        if let Some(row) = resolve_device_alias(rows, id) {
            let route = device_connection_route_id(row);
            if route != id {
                return read(redis, owner, &route).await;
            }
        } else {
            let mut keys: Vec<_> = rows
                .iter()
                .filter(|row| device_identity_ids(row).iter().any(|x| x == id))
                .map(|row| online_key(owner, &device_connection_route_id(row)))
                .collect();
            if keys.len() > 1 {
                keys.sort_unstable();
                keys.dedup();
                let candidates = redis
                    .mget::<_, RedisBytes>(keys)
                    .await
                    .map_err(|_| Outcome::Unavailable)?;
                if candidates
                    .iter()
                    .flatten()
                    .any(|b| supported_socket(&decode(b)).is_some())
                {
                    return Err(Outcome::Failed);
                }
            }
        }
        Ok(Value::Null)
    }

    pub(super) async fn close(
        &mut self,
        state: &TaskMutationsState,
        owner: i64,
        id: i64,
        lease: &Lease,
        devices: &[String],
    ) -> Result<(), Outcome> {
        let redis = state.views.redis.as_ref().ok_or(Outcome::Unavailable)?;
        let fence = format!("task:delete-fence:{id}");
        let claim = serde_json::json!({"claim":lease.token}).to_string();
        let options = SetOptions::default().with_expiration(SetExpiration::Seconds(900));
        if !redis
            .set_with(fence.as_str(), claim, options)
            .await
            .map_err(|_| Outcome::Unavailable)?
        {
            return Err(Outcome::Unavailable);
        }
        let mut sockets = Vec::new();
        for device in lease.target.lookups(devices) {
            let online = self.online(state, redis, owner, device).await?;
            if let Some(socket) = supported_socket(&online) {
                if devices.iter().any(|x| x == device) && !sockets.iter().any(|s| s == socket) {
                    sockets.push(socket.to_owned());
                }
            } else if lease.target.needs_confirmation(device) {
                return release(redis, &fence, &lease.token).await;
            }
        }
        for (index, socket) in sockets.iter().enumerate() {
            match request(state, redis, socket, id).await {
                Err(Outcome::Queued) if index == 0 => {
                    return release(redis, &fence, &lease.token).await;
                }
                Err(Outcome::Queued) => return Err(Outcome::QueuedAfterClose),
                result => result?,
            }
        }
        Ok(())
    }
}

async fn release(redis: &RedisService, fence: &str, token: &str) -> Result<(), Outcome> {
    match redis
        .eval::<_, _, _, i64>(RELEASE, [fence], ["claim", token])
        .await
    {
        Ok(1) => Err(Outcome::Queued),
        _ => Err(Outcome::Unavailable),
    }
}

fn message(socket: &str, id: i64, callback: u64) -> String {
    let args = format!(
        r#"[{{"task_id": "{id}", "require_close_confirmation": true, "project_task_close": true}}]"#
    );
    emit_message_with_callback(
        "task:close-session",
        &args,
        NAMESPACE,
        socket,
        Some((socket, callback)),
    )
}

async fn request(
    state: &TaskMutationsState,
    redis: &RedisService,
    socket: &str,
    id: i64,
) -> Result<(), Outcome> {
    let rpc = state.socketio_rpc.as_ref().ok_or(Outcome::Unavailable)?;
    let call = rpc
        .begin_ignoring_peer_close(socket, NAMESPACE)
        .map_err(|_| Outcome::Failed)?;
    if redis
        .publish(SOCKETIO_CHANNEL, message(socket, id, call.id()))
        .await
        .map_err(|_| Outcome::Unavailable)?
        == 0
    {
        return Err(Outcome::Unavailable);
    }
    let args = call
        .wait(Duration::from_secs(5))
        .await
        .map_err(|_| Outcome::Failed)?;
    classify(&args[0])
}

fn classify(ack: &Value) -> Result<(), Outcome> {
    match (
        ack["success"].as_bool(),
        ack["closed"].as_bool(),
        ack["queued"].as_bool(),
    ) {
        (Some(true), Some(true), Some(false)) => Ok(()),
        (Some(false), Some(false), Some(true)) => Err(Outcome::Queued),
        _ => Err(Outcome::Failed),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn running_device_refs_require_confirmation_even_with_a_terminal_parent() {
        let mut target = super::Target::from_payload(&serde_json::json!({
            "spec": {"device_id":"old-route"},
            "status": {"status":"COMPLETED"},
        }));
        target.use_running_device_refs(vec!["live-device".into()]);
        assert!(target.has_live_device());
        assert!(target.needs_confirmation("live-device"));
        assert!(!target.needs_confirmation("old-route"));
        assert_eq!(target.lookups(&["live-device".into()]), ["live-device"]);
    }

    #[test]
    fn finished_confirmation_boundary_ignores_only_the_stale_current_device() {
        let mut target = super::Target::from_payload(&serde_json::json!({
            "spec": {"device_id":"previous-stage"},
            "status": {"status":"PENDING_CONFIRMATION"},
        }));
        assert!(target.has_live_device());
        target.mark_run_finished();
        assert!(!target.has_live_device());
        let pending = ["known-device".into()];
        assert_eq!(target.lookups(&pending), ["known-device"]);
        assert!(!target.needs_confirmation("previous-stage"));
    }

    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cancelled_task_wait_does_not_discard_the_alias_query() {
        use std::{future::poll_fn, pin::pin, task::Poll};

        let (complete, result) = tokio::sync::oneshot::channel();
        let mut aliases = DeviceAliases::Loading(Box::pin(async move {
            result.await.expect("the alias query is still being polled");
            Ok(Vec::new())
        }));
        {
            let mut first_task = pin!(aliases.rows());
            poll_fn(|cx| {
                assert!(first_task.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
        }
        complete.send(()).unwrap();
        assert!(aliases.rows().await.unwrap().is_empty());
        assert!(aliases.rows().await.unwrap().is_empty());
    }

    #[test]
    fn close_call_targets_one_socket_with_string_id_and_confirmation() {
        let frame: Value = serde_json::from_str(&message("peer", 48, 3)).unwrap();
        assert_eq!(frame["room"], "peer");
        assert_eq!(frame["callback"], json!(["peer", "/local-executor", 3]));
        assert_eq!(frame["event"], "task:close-session");
        assert_eq!(
            frame["data"],
            json!([{"task_id":"48","require_close_confirmation":true,"project_task_close":true}])
        );
        assert_eq!(
            frame["host_id"],
            wegent_socket_events::socketio_emit::host_id()
        );
    }

    #[test]
    fn only_an_explicit_close_ack_allows_deletion() {
        assert!(classify(&json!({"closed":true,"success":true,"queued":false})).is_ok());
        assert!(matches!(
            classify(&json!({"closed":false,"success":false,"queued":true})),
            Err(Outcome::Queued)
        ));
        for ack in [
            Value::Null,
            json!({"closed":true,"success":true}),
            json!({"closed":true,"success":true,"queued":true}),
            json!({"closed":1,"success":true,"queued":false}),
        ] {
            assert!(matches!(classify(&ack), Err(Outcome::Failed)));
        }
    }

    #[test]
    fn current_device_must_confirm_unfinished_work_even_without_executor_ref() {
        let refs = vec!["z".into(), "b".into()];
        let mut payload = json!({"spec":{"device_id":"a"},"status":{"status":"RUNNING"}});
        let target = Target::from_payload(&payload);
        assert!(target.has_live_device());
        assert_eq!(target.lookups(&refs), ["a", "b", "z"]);
        assert!(target.needs_confirmation("a"));
        assert!(!target.needs_confirmation("z"));
        payload["status"]["status"] = json!("COMPLETED");
        let finished = Target::from_payload(&payload);
        assert_eq!(finished.lookups(&refs), ["b", "z"]);
        assert!(!finished.needs_confirmation("b"));
        assert!(Target::from_payload(&json!({})).needs_confirmation("z"));
    }

    #[test]
    fn older_devices_cannot_supply_confirmation() {
        for (feature, expected) in [
            (json!(true), Some("peer")),
            (json!(1), None),
            (json!(false), None),
        ] {
            let info = json!({"socket_id":"peer","runtime_features":{"projectTaskClose":feature}});
            assert_eq!(supported_socket(&info), expected);
        }
        assert!(
            supported_socket(&json!({"socket_id":"","runtime_features":{"projectTaskClose":true}}))
                .is_none()
        );
    }
}
