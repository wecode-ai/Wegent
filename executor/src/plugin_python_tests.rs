// SPDX-License-Identifier: Apache-2.0

use super::*;

struct Environment(Vec<(&'static str, Option<OsString>)>);

impl Environment {
    fn set(values: &[(&'static str, &str)]) -> Self {
        let previous = values
            .iter()
            .map(|(key, _)| (*key, env::var_os(key)))
            .collect();
        for (key, value) in values {
            env::set_var(key, value);
        }
        Self(previous)
    }
}

impl Drop for Environment {
    fn drop(&mut self) {
        for (key, value) in &self.0 {
            if let Some(value) = value {
                env::set_var(key, value);
            } else {
                env::remove_var(key);
            }
        }
    }
}

fn fixture() -> (tempfile::TempDir, PathBuf) {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join(".codex-plugin")).unwrap();
    fs::create_dir_all(root.path().join("skills/example/scripts")).unwrap();
    fs::write(
        root.path().join(".codex-plugin/plugin.json"),
        r#"{"name":"example"}"#,
    )
    .unwrap();
    let script = root.path().join("skills/example/scripts/read data.py");
    fs::write(&script, "print('plugin')").unwrap();
    (root, script)
}

#[test]
fn accepts_plugin_scripts_but_rejects_project_scripts_and_interpreter_flags() {
    let (root, script) = fixture();
    assert_eq!(
        plugin_script(&script).unwrap().0,
        script.canonicalize().unwrap()
    );
    assert!(plugin_script(Path::new("-c")).is_err());
    fs::remove_file(root.path().join(".codex-plugin/plugin.json")).unwrap();
    assert!(plugin_script(&script)
        .unwrap_err()
        .contains("plugin package"));
    fs::write(root.path().join(".codex-plugin/plugin.json"), "{}").unwrap();
    assert!(plugin_script(&script)
        .unwrap_err()
        .contains("manifest is invalid"));
}

#[cfg(unix)]
#[test]
fn rejects_scripts_linked_outside_the_plugin() {
    let (_root, script) = fixture();
    let outside = tempfile::NamedTempFile::new().unwrap();
    fs::remove_file(&script).unwrap();
    std::os::unix::fs::symlink(outside.path(), &script).unwrap();
    assert!(plugin_script(&script).unwrap_err().contains("outside"));
}

#[test]
fn managed_environment_and_arguments_are_scoped_to_the_plugin_child() {
    let _lock = crate::test_env::lock();
    let runtime = tempfile::tempdir().unwrap();
    let interpreter = runtime.path().join("python3");
    let interpreter_text = interpreter.to_str().unwrap();
    let _environment = Environment::set(&[
        ("WEGENT_PYTHON_PATH", interpreter_text),
        ("PYTHONHOME", "ordinary-python-home"),
        ("PYTHONPATH", "ordinary-python-path"),
        ("WEWORK_PYTHON_RUNTIME_TOKEN", "private-host-token"),
    ]);
    let original_path = env::var_os("PATH");
    let (_root, script) = fixture();
    let args = ["--output", "a b.json", "$(must-not-run)"];
    let selected = crate::python_runtime::PluginPythonInterpreter {
        path: interpreter.clone(),
        source: "managed".into(),
        version: "3.12.12".into(),
    };
    let command = plugin_command(&selected, &script, args.map(OsString::from), false).unwrap();
    assert_eq!(command.as_std().get_program(), interpreter);
    assert_eq!(command.as_std().get_current_dir(), None);
    let expected = std::iter::once(script.into_os_string())
        .chain(args.map(OsString::from))
        .collect::<Vec<_>>();
    assert_eq!(
        command
            .as_std()
            .get_args()
            .map(OsString::from)
            .collect::<Vec<_>>(),
        expected
    );
    let child_env = command
        .as_std()
        .get_envs()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(child_env[std::ffi::OsStr::new("PYTHONHOME")], None);
    assert_eq!(child_env[std::ffi::OsStr::new("PYTHONPATH")], None);
    assert_eq!(
        child_env[std::ffi::OsStr::new("WEWORK_PYTHON_RUNTIME_TOKEN")],
        None
    );
    let child_path = child_env[std::ffi::OsStr::new("PATH")].unwrap();
    assert_eq!(env::split_paths(child_path).next().unwrap(), runtime.path());
    assert_eq!(env::var_os("PATH"), original_path);
    assert_eq!(env::var("PYTHONHOME").unwrap(), "ordinary-python-home");
    assert_eq!(env::var("PYTHONPATH").unwrap(), "ordinary-python-path");

    let mcp = plugin_command(&selected, Path::new("server.py"), [], true).unwrap();
    assert_eq!(
        mcp.as_std().get_args().collect::<Vec<_>>(),
        ["-E", "-s", "-B", "server.py"]
    );
}

#[test]
fn preparation_failure_stops_before_script_execution() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime().block_on(assert_preparation_failure());
}

async fn assert_preparation_failure() {
    for mcp in [false, true] {
        assert_preparation_failure_for_mode(mcp).await;
    }
}

async fn assert_preparation_failure_for_mode(mcp: bool) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!(
        "http://{}/runtime/python/ensure",
        listener.local_addr().unwrap()
    );
    let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = hits.clone();
    let router = axum::Router::new().route(
        "/runtime/python/resolve",
        axum::routing::post(move |axum::Json(body): axum::Json<serde_json::Value>| {
            assert_eq!(body["allowSystemFallback"], !mcp);
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { axum::http::StatusCode::SERVICE_UNAVAILABLE }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let runtime = tempfile::tempdir().unwrap();
    let interpreter = runtime.path().join("nonexistent-python");
    let _environment = Environment::set(&[
        ("WEWORK_PYTHON_RUNTIME_URL", &endpoint),
        ("WEWORK_PYTHON_RUNTIME_TOKEN", "test-token"),
        ("WEGENT_PYTHON_PATH", interpreter.to_str().unwrap()),
    ]);
    let (_root, script) = fixture();
    let error = run_script(&script, [], mcp).await.unwrap_err();
    server.abort();
    assert_eq!(error, "Plugin Python preparation request failed");
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn standalone_requires_an_explicit_minor_and_empty_dependencies() {
    let (root, script) = fixture();
    assert!(system_version(&script, &plugin_manifest(root.path()).unwrap()).is_err());
    for (version, dependencies, allowed) in [
        ("3.12", "[]", true),
        ("3.12", "null", false),
        ("3.12", r#"["requests"]"#, false),
        ("3", "[]", false),
    ] {
        let manifest = serde_json::json!({"name":"example","runtimeRequirements":{"python":{"systemFallback":{
            "version":version,"dependencies":serde_json::from_str::<serde_json::Value>(dependencies).unwrap()
        }}}});
        fs::write(
            root.path().join(".codex-plugin/plugin.json"),
            manifest.to_string(),
        )
        .unwrap();
        assert_eq!(
            system_version(&script, &plugin_manifest(root.path()).unwrap()).is_ok(),
            allowed
        );
    }
}

#[test]
fn only_opted_in_plugins_retain_the_turn_refresh_capability() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime().block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/runtime", listener.local_addr().unwrap());
        let _environment = Environment::set(&[
            ("WEGENT_TURN_BROKER", &endpoint),
            ("WEGENT_TURN_BROKER_TOKEN", "test-key"),
            ("WEGENT_TASK_ID", "active"),
        ]);
        let app = axum::Router::new().route(
            "/v1/runtime",
            axum::routing::post(
                |headers: axum::http::HeaderMap, axum::Json(task): axum::Json<String>| async move {
                    assert_eq!(headers["authorization"], "Bearer test-key");
                    assert_eq!(task, "active");
                    "current"
                },
            ),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        for refresh in [false, true] {
            let mut child = Command::new("unused");
            inject_current(&mut child, refresh).await.unwrap();
            let env = child
                .as_std()
                .get_envs()
                .collect::<std::collections::HashMap<_, _>>();
            assert_eq!(
                env[std::ffi::OsStr::new("WEGENT_RUNTIME_AUTH_TOKEN")],
                Some(std::ffi::OsStr::new("current"))
            );
            for name in ["WEGENT_TURN_BROKER", "WEGENT_TURN_BROKER_TOKEN"] {
                assert_eq!(
                    env.get(std::ffi::OsStr::new(name)),
                    if refresh { None } else { Some(&None) }
                );
            }
        }
        server.abort();
    });
}

#[cfg(unix)]
#[test]
fn legacy_knowledge_checks_the_bytes_it_executes() {
    use sha2::{Digest, Sha256};
    let _lock = crate::test_env::lock();
    let (root, _) = fixture();
    let script = root
        .path()
        .canonicalize()
        .unwrap()
        .join("scripts/knowledge_mcp.py");
    fs::create_dir_all(script.parent().unwrap()).unwrap();
    let manifest = serde_json::json!({"name":"wegent-knowledge","version":"0.2.2"});
    let version = system_version(&script, &manifest).unwrap();
    assert_eq!(version, "3.10+");
    let source = b"import sys; print(sys.argv[1])";
    let digest = format!("{:x}", Sha256::digest(source));
    let run = |hash: &str| {
        let mut command = Command::new("python3");
        standalone_args(&mut command, &version, hash);
        command
            .as_std_mut()
            .arg(&script)
            .arg("status")
            .output()
            .unwrap()
    };
    fs::write(&script, source).unwrap();
    let result = run(&digest);
    assert!(result.status.success());
    assert_eq!(result.stdout, b"status\n");
    fs::write(&script, b"print('unexpected')").unwrap();
    for hash in [digest.as_str(), KNOWLEDGE_022_SHA256] {
        let result = run(hash);
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        assert!(
            String::from_utf8_lossy(&result.stderr).contains("Unverified legacy knowledge script")
        );
    }
}
