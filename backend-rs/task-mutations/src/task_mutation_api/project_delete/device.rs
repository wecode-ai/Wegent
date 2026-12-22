// SPDX-License-Identifier: Apache-2.0
//! Project deletion must fence new executions and confirm the device closed its session.
use super::{Lease, Outcome, TaskMutationsState};
use brz_redis::{Redis, RedisBytes, RedisService, SetExpiration, SetOptions};
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;
use tokio::task::JoinHandle;
use wegent_device_identity::{
    DeviceKindRow, historical_device_routes, kinds_device_query, record_id_from_route,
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
        }
    }

    pub(super) fn has_live_device(&self) -> bool {
        !self.finished && self.current.is_some()
    }

    fn lookups<'a>(&'a self, devices: &'a [String]) -> Vec<&'a str> {
        let mut ids: Vec<_> = devices.iter().map(String::as_str).collect();
        if !self.finished {
            ids.extend(self.current.as_deref());
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    fn needs_confirmation(&self, device: &str) -> bool {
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

type Aliases = HashMap<String, Vec<String>>;

#[derive(Default)]
enum AliasSnapshot {
    #[default]
    Empty,
    Loading(JoinHandle<Result<Aliases, Outcome>>),
    Ready(Result<Aliases, Outcome>),
}

impl AliasSnapshot {
    async fn routes(
        &mut self,
        load: impl Future<Output = Result<Aliases, Outcome>> + Send + 'static,
        id: &str,
    ) -> Result<&[String], Outcome> {
        if matches!(self, Self::Empty) {
            *self = Self::Loading(tokio::spawn(load));
        }
        if let Self::Loading(query) = self {
            // Await by reference so a timed-out cleanup does not lose the shared read.
            *self = Self::Ready(query.await.unwrap_or(Err(Outcome::Failed)));
        }
        match self {
            Self::Ready(Ok(aliases)) => Ok(aliases.get(id).map(Vec::as_slice).unwrap_or_default()),
            Self::Ready(Err(_)) => Err(Outcome::Failed),
            _ => unreachable!("alias load finished before resolving routes"),
        }
    }
}

impl Drop for AliasSnapshot {
    fn drop(&mut self) {
        if let Self::Loading(query) = self {
            query.abort();
        }
    }
}

#[derive(Default)]
pub(super) struct Routes(AliasSnapshot);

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
        let mysql = state.views.mysql.clone();
        let load = async move {
            let rows: Vec<DeviceKindRow> = mysql
                .fetch_all(kinds_device_query(owner), ())
                .await
                .map_err(|_| Outcome::Failed)?;
            Ok(historical_device_routes(&rows))
        };
        match self.0.routes(load, id).await? {
            [] => Ok(Value::Null),
            [route] if route != id => read(redis, owner, route).await,
            [_] => Ok(Value::Null),
            routes => {
                let mut keys: Vec<_> = routes
                    .iter()
                    .map(|route| online_key(owner, route))
                    .collect();
                keys.sort_unstable();
                keys.dedup();
                let candidates = redis
                    .mget::<_, RedisBytes>(keys)
                    .await
                    .map_err(|_| Outcome::Unavailable)?;
                let mut legacy = Value::Null;
                for candidate in candidates.iter().flatten().map(decode) {
                    if supported_socket(&candidate).is_some() {
                        return Err(Outcome::Failed);
                    }
                    if legacy.is_null() && candidate.as_object().is_some_and(|o| !o.is_empty()) {
                        legacy = candidate;
                    }
                }
                Ok(legacy)
            }
        }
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
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cancelling_a_waiter_keeps_the_alias_load_for_the_next_task() {
        let (send, receive) = tokio::sync::oneshot::channel();
        let mut snapshot = AliasSnapshot::default();
        let first = tokio::time::timeout(
            Duration::ZERO,
            snapshot.routes(
                async move {
                    receive.await.unwrap();
                    Ok(HashMap::from([
                        ("first".into(), vec!["route-1".into()]),
                        ("second".into(), vec!["route-2".into()]),
                    ]))
                },
                "first",
            ),
        )
        .await;
        assert!(first.is_err());
        send.send(()).unwrap();
        assert_eq!(
            snapshot
                .routes(async { panic!("must reuse the ongoing read") }, "second")
                .await
                .ok(),
            Some(["route-2".to_owned()].as_slice()),
        );
        assert!(
            snapshot
                .routes(
                    async { panic!("must reuse the completed snapshot") },
                    "unknown"
                )
                .await
                .ok()
                .unwrap()
                .is_empty()
        );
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
