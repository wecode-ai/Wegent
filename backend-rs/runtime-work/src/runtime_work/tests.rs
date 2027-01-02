// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use brz_redis::RedisService;
use brz_redis::resp::{ParseResult, parse_reply};
use brz_redis::types::Value as RedisValue;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use wegent_backend_config::RedisConfig;

use crate::runtime_work_projection::{
    LocalTaskSummary, iter_runtime_workspaces, local_task_summary, normalize_workspace_path,
    runtime_task_kind_fields, runtime_workspace_kind_fields, task_workspace_path,
};

fn map(value: Value) -> Map<String, Value> {
    value.as_object().expect("object").clone()
}

#[tokio::test]
async fn concurrent_create_timings_match_their_own_executor_requests() {
    let transport = TestTransport::start(HashMap::new(), |_| Some(json!([{"success":true}]))).await;
    let create = |method: &'static str| {
        let services = transport.services();
        observe_create_rpc(Instant::now(), None, method, async move {
            let reply = call_runtime_method_envelope(
                services,
                1,
                method,
                json!({"method":method,"payload":{}}),
                2,
            )
            .await
            .unwrap();
            assert_eq!(reply["success"], true);
            RPC_WAIT.with(Cell::take).unwrap().request_id.unwrap()
        })
    };
    let (first, second) = tokio::join!(
        create("runtime.tasks.create"),
        create("runtime.tasks.create_from_intent")
    );
    assert_ne!(first, second);
    for _ in 0..2 {
        let emit = transport.fake.next_published().await;
        let request = &emit["data"][0];
        let expected = if request["method"] == "runtime.tasks.create" {
            &first
        } else {
            &second
        };
        assert_eq!(request["request_id"].as_str(), Some(expected.as_str()));
    }
}

#[test]
fn rpc_envelopes_carry_a_fresh_uuid4_request_id() {
    // `runtime_rpc_service.call` stamps `request_id` after the payload.
    let mut request = json!({"method": "runtime.tasks.transcript", "payload": {}});
    stamp_request_id(&mut request);
    let id = request["request_id"]
        .as_str()
        .expect("request_id is a string");
    assert_eq!(id.len(), 32);
    assert!(id.bytes().all(|byte| byte.is_ascii_hexdigit()));
    assert_eq!(id.chars().nth(12), Some('4'));
    assert!(matches!(id.chars().nth(16), Some('8' | '9' | 'a' | 'b')));
    let last_key = request
        .as_object()
        .and_then(|object| object.keys().next_back())
        .map(String::as_str);
    assert_eq!(last_key, Some("request_id"));
    let mut other = json!({"method": "m", "payload": {}});
    stamp_request_id(&mut other);
    assert_ne!(other["request_id"], request["request_id"]);
}

fn task(value: Value) -> LocalTaskSummary {
    local_task_summary(&map(value), "/work/project").expect("task validates")
}

#[test]
fn normalize_workspace_path_matches_the_source() {
    assert_eq!(
        normalize_workspace_path(" /a/b/ "),
        Some("/a/b".to_string())
    );
    assert_eq!(normalize_workspace_path("/"), Some("/".to_string()));
    assert_eq!(normalize_workspace_path("///"), Some("/".to_string()));
    assert_eq!(normalize_workspace_path("   "), None);
}

#[test]
fn kind_fields_derive_from_the_processed_path() {
    assert_eq!(
        runtime_workspace_kind_fields("/home/.wegent-executor/workspace/chats"),
        ("chat".to_string(), None)
    );
    assert_eq!(
        runtime_workspace_kind_fields("/home/worktrees/enable-test/wegent"),
        ("worktree".to_string(), Some("enable-test".to_string()))
    );
    assert_eq!(
        runtime_workspace_kind_fields("/home/wegent"),
        ("workspace".to_string(), None)
    );
    // A worktree token must be a plain path segment.
    assert_eq!(
        runtime_workspace_kind_fields("/home/worktrees/bad id/wegent"),
        ("workspace".to_string(), None)
    );
}

#[test]
fn task_kind_fields_prefer_the_reported_kind() {
    let object = map(json!({
        "workspaceKind": "worktree",
        "worktreeId": " wt-1 ",
    }));
    assert_eq!(
        runtime_task_kind_fields(&object, "/home/wegent"),
        ("worktree".to_string(), Some("wt-1".to_string()))
    );
    let chat = map(json!({"workspaceKind": "chat", "worktreeId": "ignored"}));
    assert_eq!(
        runtime_task_kind_fields(&chat, "/home/wegent"),
        ("chat".to_string(), None)
    );
    let fallback = map(json!({"workspaceKind": "unknown"}));
    assert_eq!(
        runtime_task_kind_fields(&fallback, "/home/worktrees/wt/wegent"),
        ("worktree".to_string(), Some("wt".to_string()))
    );
}

#[test]
fn task_projection_copies_model_selection_from_the_runtime_handle() {
    let summary = task(json!({
        "taskId": "runtime-1",
        "title": "title",
        "runtime": "codex",
        "runtimeHandle": {"modelSelection": {"modelName": "gpt", "modelType": "runtime"}},
        "extra": "ignored",
    }));
    let value = crate::json_contract_tests::serialized(summary).unwrap();
    assert_eq!(value["taskId"], "runtime-1");
    assert_eq!(value["modelSelection"]["modelName"], "gpt");
    assert_eq!(value["modelSelection"]["options"], json!({}));
    assert!(value.get("runtimeHandle").is_none());
    assert!(value.get("extra").is_none());
    assert_eq!(value["workspacePath"], "/work/project");
    assert_eq!(value["workspaceKind"], "workspace");
    assert_eq!(value["children"], json!([]));
    assert_eq!(value["running"], false);
}

#[test]
fn task_projection_rejects_invalid_contract_values() {
    assert!(local_task_summary(&map(json!({"title": "t", "runtime": "codex"})), "/p").is_err());
    assert!(
        local_task_summary(
            &map(json!({"taskId": "1", "title": "t", "runtime": "other"})),
            "/p"
        )
        .is_err()
    );
    assert!(
        local_task_summary(
            &map(json!({"taskId": "1", "title": "t", "runtime": "codex", "queuePosition": 0})),
            "/p"
        )
        .is_err()
    );
    assert!(
        local_task_summary(
            &map(json!({"taskId": "1", "title": "t", "runtime": "codex", "modelSelection": {}})),
            "/p"
        )
        .is_err()
    );
}

#[test]
fn task_workspace_path_prefers_the_task_reported_path() {
    let object = map(json!({"workspacePath": "/task/path/"}));
    assert_eq!(
        task_workspace_path(&object, "/workspace").unwrap(),
        "/task/path"
    );
    let object = map(json!({"workspacePath": ""}));
    assert_eq!(
        task_workspace_path(&object, "/workspace").unwrap(),
        "/workspace"
    );
    let object = map(json!({"workspacePath": "   "}));
    assert!(task_workspace_path(&object, "/workspace").is_err());
}

#[test]
fn owner_projects_share_a_path_and_replace_remote_projections_in_either_order() {
    let direct = map(json!({"workspaces":[
        {"workspacePath":"/same/", "projectKey":" alpha ", "tasks":[]},
        {"workspacePath":"/same", "projectKey":"beta", "tasks":[]}
    ]}));
    let remote = map(json!({"workspaces":[
        {"workspacePath":"/same", "workspaceSource":"remote", "remoteHostId":"app-record-7","projectKey":"hidden","tasks":[]},
        {"workspacePath":"/other", "workspaceSource":"remote", "remoteHostId":"app-record-7","projectKey":"hidden","tasks":[]}
    ]}));
    for reverse in [false, true] {
        let mut grouped = WorkspaceGroups::default();
        let mut reports = [("app-record-7", &direct), ("relay", &remote)];
        if reverse {
            reports.reverse();
        }
        for (device, result) in reports {
            for (key, listing) in project_workspaces(device, result).unwrap() {
                grouped.insert(key, listing);
            }
        }
        let mut entries = grouped.into_entries();
        entries.sort_by_key(|e| workspace_order_key(e, &HashMap::new()));
        let refs: Vec<_> = entries
            .into_iter()
            .map(|((device, path, key), _)| {
                serde_json::to_value(RuntimeProjectRef::from_workspace(&device, &path, None, key))
                    .unwrap()
            })
            .collect();
        assert_eq!(refs.len(), 3);
        assert_eq!(refs[0]["key"], "app-record-7:project:alpha");
        assert_eq!(refs[0]["ownerProjectKey"], "alpha");
        assert_eq!(refs[1]["key"], "app-record-7:/other");
        assert!(refs[1].get("ownerProjectKey").is_none());
        assert_eq!(refs[2]["ownerProjectKey"], "beta");
    }
}

#[test]
fn explicit_workspace_kind_takes_precedence_and_acp_tasks_are_preserved() {
    let result = map(json!({"workspaces":[
        {"workspacePath":"/work","workspaceKind":"workspace","tasks":[
            {"taskId":"test","runtime":"acp","title":"demo","workspaceKind":"chat"}
        ]},
        {"workspacePath":"/other","workspace_kind":"chat","tasks":[]}
    ]}));
    let entries = project_workspaces("device", &result).unwrap();
    assert_eq!(
        serde_json::to_value(&entries[0].1.tasks).unwrap()[0]["runtime"],
        "acp"
    );
    for (((_, path, _), listing), expected) in entries.iter().zip(["workspace", "chat"]) {
        assert_eq!(
            runtime_workspace_kind_fields_from_tasks(
                path,
                &listing.tasks,
                listing.workspace_kind.as_deref()
            ),
            (expected.into(), None)
        );
    }
}

#[test]
fn workspace_iteration_skips_malformed_entries() {
    let result = map(json!({
        "workspaces": [
            {"workspacePath": " /a ", "tasks": [], "label": " a ", "workspaceSource": " LOCAL "},
            {"workspacePath": "", "tasks": []},
            {"workspacePath": "/b"},
            {"tasks": []},
            "ignored",
        ],
    }));
    let workspaces = iter_runtime_workspaces(&result);
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0].workspace_path, " /a ");
    assert_eq!(workspaces[0].label.as_deref(), Some("a"));
    assert_eq!(workspaces[0].workspace_source.as_deref(), Some("local"));
}

#[test]
fn ack_argument_unwraps_a_single_positional_value() {
    assert_eq!(
        ack_argument(json!([{"success": true}])),
        json!({"success": true})
    );
    assert_eq!(ack_argument(json!([])), json!([]));
}

#[test]
fn compressed_rpc_responses_are_decompressed() {
    let payload = json!({"success": true, "workspaces": []});
    let raw = serde_json::to_vec(&payload).unwrap();
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    std::io::Write::write_all(&mut encoder, &raw).unwrap();
    let compressed = encoder.finish().unwrap();
    let envelope = json!({
        "__runtimeRpcEncoding": "gzip+base64+json",
        "payload": base64::engine::general_purpose::STANDARD.encode(compressed),
    });
    assert_eq!(decode_runtime_rpc_response(envelope).unwrap(), payload);
}

const TEST_USER_ID: i64 = 42;

type PublishHook = dyn Fn(&Value) -> Option<Value> + Send + Sync;

struct FakeRedis {
    address: SocketAddr,
    state: Arc<FakeRedisState>,
    published: tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>,
    server: tokio::task::JoinHandle<()>,
}

struct FakeRedisState {
    online: Mutex<HashMap<String, String>>,
    subscribers: Mutex<Vec<mpsc::UnboundedSender<Vec<u8>>>>,
    subscribed: watch::Sender<usize>,
    published: mpsc::UnboundedSender<Value>,
    on_publish: Box<PublishHook>,
}

impl FakeRedis {
    async fn start(
        online: HashMap<String, String>,
        on_publish: impl Fn(&Value) -> Option<Value> + Send + Sync + 'static,
    ) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let (published, published_receiver) = mpsc::unbounded_channel();
        let (subscribed, _) = watch::channel(0_usize);
        let state = Arc::new(FakeRedisState {
            online: Mutex::new(online),
            subscribers: Mutex::new(Vec::new()),
            subscribed,
            published,
            on_publish: Box::new(on_publish),
        });
        let accept_state = Arc::clone(&state);
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let connection_state = Arc::clone(&accept_state);
                tokio::spawn(async move {
                    handle_fake_redis_connection(stream, connection_state).await;
                });
            }
        });
        Self {
            address,
            state,
            published: tokio::sync::Mutex::new(published_receiver),
            server,
        }
    }

    fn redis_config(&self) -> RedisConfig {
        RedisConfig {
            host: self.address.ip().to_string(),
            port: self.address.port(),
            db: 0,
            password: None,
            slave: None,
        }
    }

    async fn redis_service(&self) -> RedisService {
        // brz-net starts its process-wide DNS resolver on the first client's
        // runtime. Keep that runtime alive across concurrent fixture setup.
        static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
        let runtime = RUNTIME.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .enable_all()
                .build()
                .unwrap()
        });
        runtime
            .spawn(RedisService::single(self.address.to_string()))
            .await
            .unwrap()
            .unwrap()
    }

    async fn wait_subscribed(&self) {
        let mut subscribed = self.state.subscribed.subscribe();
        while *subscribed.borrow_and_update() < 1 {
            if subscribed.changed().await.is_err() {
                break;
            }
        }
    }

    async fn next_published(&self) -> Value {
        tokio::time::timeout(Duration::from_secs(2), self.published.lock().await.recv())
            .await
            .expect("published message was observed")
            .expect("published channel is open")
    }
}

impl Drop for FakeRedis {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn handle_fake_redis_connection(mut stream: TcpStream, state: Arc<FakeRedisState>) {
    let (push_tx, mut push_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let mut subscribed = false;
    let mut buffer = bytes::BytesMut::new();
    let mut chunk = [0_u8; 4096];
    loop {
        tokio::select! {
            biased;
            frame = push_rx.recv(), if subscribed => {
                let Some(frame) = frame else {
                    return;
                };
                if stream.write_all(&frame).await.is_err() {
                    return;
                }
            }
            read = stream.read(&mut chunk) => {
                let read = match read {
                    Ok(0) | Err(_) => return,
                    Ok(read) => read,
                };
                buffer.extend_from_slice(&chunk[..read]);
                loop {
                    let Ok(ParseResult::Complete { value, consumed }) =
                        parse_reply(&bytes::Bytes::copy_from_slice(&buffer))
                    else {
                        break;
                    };
                    let _ = buffer.split_to(consumed);
                    let RedisValue::Array(items) = value else {
                        continue;
                    };
                    let parts = items
                        .iter()
                        .map(|item| match item {
                            RedisValue::BulkString(bytes) => bytes.to_vec(),
                            RedisValue::SimpleString(text) => text.as_bytes().to_vec(),
                            _ => Vec::new(),
                        })
                        .collect::<Vec<_>>();
                    let Some(command) = parts.first() else {
                        continue;
                    };
                    let command = command.to_ascii_uppercase();
                    let reply = match command.as_slice() {
                        b"SUBSCRIBE" => {
                            subscribed = true;
                            state.subscribed.send_modify(|count| *count += 1);
                            state
                                .subscribers
                                .lock()
                                .unwrap()
                                .push(push_tx.clone());
                            b"*3\r\n$9\r\nsubscribe\r\n$8\r\nsocketio\r\n:1\r\n".to_vec()
                        }
                        b"GET" => {
                            let key = String::from_utf8_lossy(
                                parts.get(1).map(Vec::as_slice).unwrap_or_default(),
                            )
                            .to_string();
                            let value = state.online.lock().unwrap().get(&key).cloned();
                            match value {
                                Some(value) => {
                                    format!("${}\r\n{value}\r\n", value.len()).into_bytes()
                                }
                                None => b"$-1\r\n".to_vec(),
                            }
                        }
                        b"PUBLISH" => {
                            let body = String::from_utf8_lossy(
                                parts.get(2).map(Vec::as_slice).unwrap_or_default(),
                            )
                            .to_string();
                            let emit =
                                serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
                            let _ = state.published.send(emit.clone());
                            if let Some(ack_args) = (state.on_publish)(&emit) {
                                push_fake_callback(&state, &emit, ack_args);
                            }
                            b":1\r\n".to_vec()
                        }
                        b"PING" => b"+PONG\r\n".to_vec(),
                        _ => b"+OK\r\n".to_vec(),
                    };
                    if stream.write_all(&reply).await.is_err() {
                        return;
                    }
                }
            }
        }
    }
}

fn push_fake_callback(state: &FakeRedisState, emit: &Value, args: Value) {
    let Some(callback) = emit.get("callback").and_then(Value::as_array) else {
        return;
    };
    let (Some(sid), Some(namespace), Some(id), Some(host_id)) = (
        callback.first().and_then(Value::as_str),
        callback.get(1).and_then(Value::as_str),
        callback.get(2).and_then(Value::as_u64),
        emit.get("host_id").and_then(Value::as_str),
    ) else {
        return;
    };
    let message = json!({
        "method": "callback",
        "host_id": host_id,
        "sid": sid,
        "namespace": namespace,
        "id": id,
        "args": args,
    });
    let payload = serde_json::to_string(&message).unwrap();
    let frame = format!(
        "*3\r\n$7\r\nmessage\r\n$8\r\nsocketio\r\n${}\r\n{payload}\r\n",
        payload.len()
    )
    .into_bytes();
    state
        .subscribers
        .lock()
        .unwrap()
        .retain(|sender| sender.send(frame.clone()).is_ok());
}

struct TestTransport {
    fake: FakeRedis,
    redis: RedisService,
    rpc: Arc<crate::socketio_rpc::SocketIoRpc>,
}

impl TestTransport {
    async fn start(
        online: HashMap<String, String>,
        on_publish: impl Fn(&Value) -> Option<Value> + Send + Sync + 'static,
    ) -> Self {
        let fake = FakeRedis::start(online, on_publish).await;
        let redis = fake.redis_service().await;
        let rpc = crate::socketio_rpc::SocketIoRpc::start(&fake.redis_config());
        fake.wait_subscribed().await;
        Self { fake, redis, rpc }
    }

    fn services(&self) -> RuntimeRpcServices<'_> {
        RuntimeRpcServices {
            redis: Some(&self.redis),
            publish_redis: Some(&self.redis),
            socketio_rpc: Some(self.rpc.as_ref()),
        }
    }
}

fn test_identity(runtime_id: &str) -> RuntimeRouteIdentity {
    RuntimeRouteIdentity {
        logical_device_id: format!("logical-{runtime_id}"),
        device_type: RouteDeviceType::Local,
        runtime_device_id: runtime_id.to_string(),
        app_device_id: None,
        runtime_instance_id: Some(format!("instance-{runtime_id}")),
    }
}

fn seed_online(entries: &[(&str, &str, &str)]) -> HashMap<String, String> {
    entries
        .iter()
        .map(|(runtime_id, socket_id, status)| {
            let document = json!({
                "socket_id": socket_id,
                "status": status,
                "runtime_instance_id": format!("instance-{runtime_id}"),
            });
            (
                crate::device_online_state::online_key(TEST_USER_ID, runtime_id),
                document.to_string(),
            )
        })
        .collect()
}

#[test]
fn runtime_list_budget_is_short_and_other_rpc_budgets_keep_the_ack_grace() {
    assert_eq!(runtime_list_wait(), Duration::from_secs(3));
    assert_eq!(runtime_method_wait(30), Duration::from_secs(35));
    assert_eq!(runtime_method_wait(15), Duration::from_secs(20));
    assert_eq!(runtime_method_wait(3), Duration::from_secs(8));
}

#[tokio::test]
async fn runtime_work_list_projects_workspace_tasks_from_an_acknowledgement() {
    let runtime_id = "rt-ok";
    let socket_id = "sid-ok";
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = Arc::clone(&requests);
    let transport = TestTransport::start(
        seed_online(&[(runtime_id, socket_id, "online")]),
        move |emit| {
            recorded.lock().unwrap().push(json!({
                "event": emit["event"],
                "namespace": emit["namespace"],
                "request": emit["data"][0],
            }));
            Some(json!([{
                "success": true,
                "deviceId": runtime_id,
                "workspaces": [{
                    "workspacePath": "/work/project",
                    "workspaceKind": "workspace",
                    "tasks": [{
                        "taskId": "task-1",
                        "title": "hello",
                        "runtime": "codex",
                        "parent": {"taskId":"source","threadId":"thread","lastTurnId":"turn"},
                    }, {
                        "taskId": "task-2",
                        "title": "import",
                        "runtime": "codex",
                        "parent": {"taskId":"other","deviceId":"remote"},
                    }],
                }],
            }]))
        },
    )
    .await;
    let services = transport.services();
    let identity = test_identity(runtime_id);
    let targets = [RuntimeListTarget {
        device_id: "logical-rt-ok",
        identity: Some(&identity),
    }];

    let started = Instant::now();
    let groups = list_runtime_work_targets(services, TEST_USER_ID, &targets, ListMode::Aggregate)
        .await
        .expect("runtime work list succeeds");
    assert!(started.elapsed() < Duration::from_secs(1));
    let entries = groups.into_entries();
    assert_eq!(entries.len(), 1);
    let ((device_id, path, _), listing) = &entries[0];
    assert_eq!(device_id, "logical-rt-ok");
    assert_eq!(path, "/work/project");
    assert_eq!(listing.tasks.len(), 2);
    let imported = serde_json::to_value(&listing.tasks[1]).unwrap();
    assert_eq!(imported["parent"]["deviceId"], "remote");
    let task = serde_json::to_value(&listing.tasks[0]).unwrap();
    assert_eq!(task["taskId"], "task-1");
    assert_eq!(task["title"], "hello");
    assert!(task["parent"].is_null());

    let groups = list_runtime_work_targets(services, TEST_USER_ID, &targets, ListMode::Pending)
        .await
        .expect("pending-only list succeeds");
    assert_eq!(groups.into_entries().len(), 1);

    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    for recorded in requests.iter() {
        assert_eq!(recorded["event"], "runtime:rpc");
        assert_eq!(recorded["namespace"], LOCAL_EXECUTOR_NAMESPACE);
        assert_eq!(recorded["request"]["method"], "runtime.tasks.list");
        assert_eq!(
            recorded["request"]["request_id"].as_str().map(str::len),
            Some(32)
        );
    }
    assert_eq!(requests[0]["request"]["payload"], json!({}));
    assert_eq!(
        requests[1]["request"]["payload"],
        json!({"pendingOnly": true})
    );
}

#[tokio::test]
async fn selected_device_distinguishes_rpc_rejection_from_empty_work() {
    for accepted in [false, true] {
        let transport = TestTransport::start(
            seed_online(&[("rt-list", "sid-list", "online")]),
            move |_| Some(json!([{"success": accepted, "workspaces": []}])),
        )
        .await;
        let identity = test_identity("rt-list");
        let targets = [RuntimeListTarget {
            device_id: "logical-list",
            identity: Some(&identity),
        }];
        let result = list_runtime_work_targets(
            transport.services(),
            TEST_USER_ID,
            &targets,
            ListMode::Selected,
        )
        .await;
        assert_eq!(result.is_ok(), accepted);
    }
}

#[tokio::test]
async fn runtime_work_list_skips_offline_devices_without_dispatching() {
    let transport = TestTransport::start(
        seed_online(&[("rt-offline", "sid-offline", "offline")]),
        |_| None,
    )
    .await;
    let services = transport.services();
    let missing = test_identity("rt-missing");
    let offline = test_identity("rt-offline");
    let targets = [
        RuntimeListTarget {
            device_id: "logical-missing",
            identity: Some(&missing),
        },
        RuntimeListTarget {
            device_id: "logical-offline",
            identity: Some(&offline),
        },
    ];

    let started = Instant::now();
    let groups = list_runtime_work_targets(services, TEST_USER_ID, &targets, ListMode::Aggregate)
        .await
        .expect("offline devices are skipped");
    assert!(groups.into_entries().is_empty());
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(
        tokio::time::timeout(Duration::from_millis(200), transport.fake.next_published())
            .await
            .is_err()
    );

    let error = match list_runtime_work_targets(services, TEST_USER_ID, &targets, ListMode::Pending)
        .await
    {
        Ok(_) => panic!("pending-only fails when a device is offline"),
        Err(error) => error,
    };
    assert_eq!(
        error.detail_message(),
        Some("Failed to read pending runtime work")
    );
}

#[tokio::test]
async fn runtime_work_list_times_out_an_unacknowledged_device_after_the_short_budget() {
    let transport =
        TestTransport::start(seed_online(&[("rt-hang", "sid-hang", "online")]), |_| None).await;
    let services = transport.services();
    let identity = test_identity("rt-hang");
    let targets = [RuntimeListTarget {
        device_id: "logical-hang",
        identity: Some(&identity),
    }];

    let started = Instant::now();
    let error = tokio::time::timeout(
        Duration::from_secs(6),
        list_runtime_work_targets(services, TEST_USER_ID, &targets, ListMode::Selected),
    )
    .await
    .expect("unacknowledged device must not wait for the 35s generic RPC budget")
    .err()
    .expect("a failed selected device is not an empty inventory");
    let elapsed = started.elapsed();
    assert_eq!(
        error.detail_message(),
        Some("Failed to read device runtime work")
    );
    assert!(
        elapsed >= Duration::from_millis(2_500),
        "elapsed={elapsed:?}"
    );
    assert!(elapsed < Duration::from_secs(5), "elapsed={elapsed:?}");

    let emit = transport.fake.next_published().await;
    assert_eq!(emit["room"], "sid-hang");
    assert_eq!(emit["event"], "runtime:rpc");
    assert!(
        transport.fake.published.lock().await.is_empty(),
        "unexpected retry"
    );
}

#[tokio::test]
async fn runtime_work_list_fails_fast_when_the_route_is_already_closed() {
    let transport = TestTransport::start(
        seed_online(&[("rt-closed", "sid-closed", "online")]),
        |_| None,
    )
    .await;
    transport.rpc.disconnect(
        "sid-closed",
        LOCAL_EXECUTOR_NAMESPACE,
        Duration::from_secs(90),
    );
    let services = transport.services();
    let identity = test_identity("rt-closed");
    let targets = [RuntimeListTarget {
        device_id: "logical-closed",
        identity: Some(&identity),
    }];

    let started = Instant::now();
    let groups = tokio::time::timeout(
        Duration::from_secs(2),
        list_runtime_work_targets(services, TEST_USER_ID, &targets, ListMode::Aggregate),
    )
    .await
    .expect("closed route fails fast")
    .expect("closed device is skipped");
    let elapsed = started.elapsed();
    assert!(groups.into_entries().is_empty());
    assert!(elapsed < Duration::from_secs(1), "elapsed={elapsed:?}");
    assert!(
        tokio::time::timeout(Duration::from_millis(200), transport.fake.next_published())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn runtime_work_list_cancels_when_the_route_closes_while_pending() {
    let transport =
        TestTransport::start(seed_online(&[("rt-mid", "sid-mid", "online")]), |_| None).await;
    let identity = test_identity("rt-mid");
    let targets = [RuntimeListTarget {
        device_id: "logical-mid",
        identity: Some(&identity),
    }];
    let services = transport.services();

    let started = Instant::now();
    let list = list_runtime_work_targets(services, TEST_USER_ID, &targets, ListMode::Aggregate);
    let disconnect = async {
        let _ = transport.fake.next_published().await;
        transport
            .rpc
            .disconnect("sid-mid", LOCAL_EXECUTOR_NAMESPACE, Duration::from_secs(90));
    };
    let (groups, ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(list, disconnect)
    })
    .await
    .expect("closed route cancels the pending list call");
    assert!(
        groups
            .expect("closed device is skipped")
            .into_entries()
            .is_empty()
    );
    let elapsed = started.elapsed();
    assert!(elapsed < Duration::from_secs(1), "elapsed={elapsed:?}");
}

#[tokio::test]
async fn runtime_work_list_fans_out_concurrently_and_keeps_healthy_devices() {
    let transport = TestTransport::start(
        seed_online(&[
            ("rt-one", "sid-rt-one", "busy"),
            ("rt-hang-a", "sid-rt-hang-a", "online"),
            ("rt-hang-b", "sid-rt-hang-b", "online"),
        ]),
        |emit| {
            if emit["room"].as_str() == Some("sid-rt-one") {
                Some(json!([{
                    "success": true,
                    "workspaces": [{
                        "workspacePath": "/healthy",
                        "workspaceKind": "workspace",
                        "tasks": [{
                            "taskId": "healthy-1",
                            "title": "ready",
                            "runtime": "codex",
                        }],
                    }],
                }]))
            } else {
                None
            }
        },
    )
    .await;
    let identities = [
        test_identity("rt-one"),
        test_identity("rt-hang-a"),
        test_identity("rt-hang-b"),
    ];
    let targets = [
        RuntimeListTarget {
            device_id: "device-one",
            identity: Some(&identities[0]),
        },
        RuntimeListTarget {
            device_id: "device-hang-a",
            identity: Some(&identities[1]),
        },
        RuntimeListTarget {
            device_id: "device-hang-b",
            identity: Some(&identities[2]),
        },
    ];

    let started = Instant::now();
    let groups = tokio::time::timeout(
        Duration::from_secs(6),
        list_runtime_work_targets(
            transport.services(),
            TEST_USER_ID,
            &targets,
            ListMode::Aggregate,
        ),
    )
    .await
    .expect("fan-out is bounded by one short budget")
    .expect("healthy devices still return work");
    let elapsed = started.elapsed();
    let entries = groups.into_entries();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].0.0, "device-one");
    assert_eq!(entries[0].1.tasks.len(), 1);
    let task = serde_json::to_value(&entries[0].1.tasks[0]).unwrap();
    assert_eq!(task["taskId"], "healthy-1");
    assert!(
        elapsed >= Duration::from_millis(2_500),
        "elapsed={elapsed:?}"
    );
    assert!(elapsed < Duration::from_secs(5), "elapsed={elapsed:?}");

    let mut rooms = Vec::new();
    for _ in 0..3 {
        let emit = transport.fake.next_published().await;
        rooms.push(emit["room"].as_str().unwrap().to_string());
    }
    rooms.sort();
    assert_eq!(rooms, ["sid-rt-hang-a", "sid-rt-hang-b", "sid-rt-one"]);
}

#[tokio::test]
async fn other_runtime_rpc_calls_keep_their_existing_budget_and_close_semantics() {
    let transport =
        TestTransport::start(seed_online(&[("rt-other", "sid-other", "online")]), |_| {
            None
        })
        .await;
    transport.rpc.disconnect(
        "sid-other",
        LOCAL_EXECUTOR_NAMESPACE,
        Duration::from_secs(90),
    );

    let started = Instant::now();
    let result = call_runtime_rpc(
        transport.services(),
        TEST_USER_ID,
        "sid-other",
        LOCAL_EXECUTOR_NAMESPACE,
        "runtime.tasks.transcript",
        json!({}),
        Duration::from_millis(100),
    )
    .await;
    assert!(matches!(result, Err(RuntimeCallError::Timeout)));
    assert!(started.elapsed() >= Duration::from_millis(80));
    assert!(started.elapsed() < Duration::from_secs(1));
    let emit = transport.fake.next_published().await;
    assert_eq!(emit["room"], "sid-other");
    assert_eq!(runtime_method_wait(30), Duration::from_secs(35));
}
