//! Real SDK business failures retain the used generation and never replay writes.
use super::*;
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;
use wegent_executor::plugin_account_auth::{ExecutionRequest, PluginAuthTransport};

#[derive(Clone)]
struct FailureTransport {
    calls: Arc<Mutex<Vec<(String, Value)>>>,
    requested: Arc<Notify>,
}

impl PluginAuthTransport for FailureTransport {
    fn exchange<'a>(
        &'a self,
        operation: &'a str,
        payload: Value,
        _: Duration,
    ) -> TestFuture<'a, Value> {
        self.calls
            .lock()
            .unwrap()
            .push((operation.to_owned(), payload.clone()));
        Box::pin(async move {
            match operation {
                "plugin.auth.execute" => Ok(json!({"success":true,
                    "connection_id":"c".repeat(64),"credential_generation":7,
                    "package":{"installed_plugin_id":42,"connector_slug":"mail",
                        "checksum":format!("sha256:{}", "a".repeat(64)),"auth_definition":definition()},
                    "credential":json!({"username":"alice","password":"synthetic-native-secret"}).to_string()})),
                "plugin.auth.recovery" => {
                    assert_eq!(payload["action"], "request");
                    self.requested.notify_one();
                    Ok(json!({"success":true,"state":"pending"}))
                }
                _ => panic!("A failed business command must not be replayed or export a source"),
            }
        })
    }
}

#[tokio::test]
async fn sdk_run_401_queues_used_generation_and_403_remains_a_permission_error() {
    for code in [
        "plugin_auth_reconnect_required",
        "plugin_auth_permission_denied",
    ] {
        let root = fixture();
        let home = managed_fixture(root.path(), &format!("sha256:{}", "a".repeat(64)));
        let script = home.join("capabilities/store/plugins/mail-42/scripts/account-auth.py");
        let source = fs::read_to_string(&script).unwrap().replace("def execute(value, args):",
            &format!("def execute(value, args):\n    from wegent_plugin_auth import AuthError\n    with Path('business-writes.txt').open('a') as output: output.write('executed\\n')\n    print('partial business output', end='')\n    raise AuthError({code:?})"));
        fs::write(script, source).unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let requested = Arc::new(Notify::new());
        let transport = FailureTransport {
            calls: calls.clone(),
            requested: requested.clone(),
        };
        let result = wegent_executor::plugin_account_auth::execute(
            transport,
            &home,
            ExecutionRequest {
                installed_plugin_id: 42,
                connector_slug: "mail".into(),
                account_id: None,
                args: vec!["read".into()],
                working_directory: Some(workspace.path().to_owned()),
            },
        )
        .await;
        assert_eq!(result.unwrap_err(), AuthError(code));
        if code == "plugin_auth_reconnect_required" {
            tokio::time::timeout(Duration::from_secs(2), requested.notified())
                .await
                .unwrap();
            let requests = calls.lock().unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(requests[1].1["connection_id"], "c".repeat(64));
            assert_eq!(requests[1].1["credential_generation"], 7);
            assert!(requests[1].1.get("args").is_none());
        } else {
            assert_eq!(calls.lock().unwrap().len(), 1);
        }
        assert_eq!(
            fs::read_to_string(workspace.path().join("business-writes.txt"))
                .unwrap()
                .lines()
                .map(str::to_owned)
                .collect::<Vec<_>>(),
            vec!["executed"]
        );
    }
}
