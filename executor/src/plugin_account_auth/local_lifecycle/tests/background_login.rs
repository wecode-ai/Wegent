use super::*;
use crate::{plugin_account_auth::broker, runtime_work::local_connector_auth};

#[tokio::test]
async fn logout_fences_late_qr_start() {
    check_qr_logout(local_connector_auth::start).await;
}

#[tokio::test]
async fn logout_fences_late_qr_poll() {
    check_qr_logout(local_connector_auth::poll).await;
}

async fn check_qr_logout<F, E>(request: impl Fn(Value) -> F)
where
    F: Future<Output = Result<Value, E>>,
    E: std::fmt::Debug,
{
    let _guard = broker::test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    fs::create_dir(root.join(".codex-plugin")).unwrap();
    fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"name":"example","connectors":[{"slug":"mail","accountAuth":{},
            "localAuth":{"kind":"local_qr","health":["auth.sh"],
                "start":["auth.sh"],"poll":["auth.sh"]}}]})
        .to_string(),
    )
    .unwrap();
    fs::write(
        root.join("auth.sh"),
        r#": > entered
while [ ! -f release ]; do sleep 0.01; done
printf '{"status":"ok"}'"#,
    )
    .unwrap();
    let transport = Transport::default();
    *transport.1.lock().unwrap() = Some(json!({"user_id":42}));
    // Keep the owner signed in but offline to isolate queue admission from recovery.
    let _running = broker::start(
        transport,
        root.clone(),
        Arc::new(AtomicBool::new(false)),
        false,
    )
    .await
    .unwrap();
    let target = json!({"pluginKey":"example","connectorSlug":"mail","pluginRoot":root,
        "purpose":"local_with_sync","actionScope":"managed"});

    // Hold the real plugin command across the cancellation used by revoke.
    let logout = async {
        while !root.join("entered").is_file() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!login_pending(&root, "mail"));
        background::cancel(&root, "mail");
        fs::write(root.join("release"), []).unwrap();
    };
    let (late, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(request(target.clone()), logout)
    })
    .await
    .expect("QR command did not cross the logout barrier");
    assert_eq!(late.unwrap()["status"], "ok");
    assert!(!login_pending(&root, "mail"), "late success undid logout");

    // The current-thread runtime cannot run the delivery task until we yield.
    assert_eq!(request(target).await.unwrap()["status"], "ok");
    assert!(login_pending(&root, "mail"), "fresh login must still sync");
    background::cancel(&root, "mail");
}
