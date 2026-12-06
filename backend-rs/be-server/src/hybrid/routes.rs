// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Route configuration loading for the hybrid listener.
//!
//! The route table is compiled once at startup by `brz-http-gateway` and is
//! shared by all requests. Paths containing `:name` or a terminal `*name`
//! are templates; every other path is exact.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::{BoxError, ExclusionRule, RouteRule, RouteTable, RoutesConfig};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    #[serde(default)]
    include: Vec<PathBuf>,
    #[serde(default)]
    routes: Vec<RouteRule>,
    #[serde(default)]
    exclude: Vec<ExclusionRule>,
}

pub(super) fn load(path: &Path) -> Result<RouteTable, BoxError> {
    Ok(RouteTable::compile(load_routes_config(path)?)?)
}

/// Loads route selection and exclusion rules, including child files.
///
/// # Errors
/// Returns an error for unreadable, invalid, cyclic or repeated route files.
pub fn load_routes_config(path: &Path) -> Result<RoutesConfig, BoxError> {
    let mut seen = HashSet::new();
    let mut config = RoutesConfig::default();
    load_rules(path, &mut seen, &mut config)?;
    Ok(config)
}

fn load_rules(
    path: &Path,
    seen: &mut HashSet<PathBuf>,
    rules: &mut RoutesConfig,
) -> Result<(), BoxError> {
    let canonical = path.canonicalize()?;
    if !seen.insert(canonical.clone()) {
        return Err(format!("route config included more than once: {}", path.display()).into());
    }
    let source = std::fs::read_to_string(&canonical)?;
    let config: FileConfig = toml::from_str(&source)?;
    for include in config.include {
        let child = canonical
            .parent()
            .expect("canonical file has a parent")
            .join(include);
        load_rules(&child, seen, rules)?;
    }
    rules.routes.extend(config.routes);
    rules.exclude.extend(config.exclude);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::Method;
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn plugin_sync_device_selects_the_registered_post_handler() {
        const PATH: &str = "/api/plugins/installed/sync-device";
        const POST: u16 = 1 << 5;
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).expect("route table loads");
        assert!(table.matches(&Method::POST, PATH));
        assert!(!table.matches(&Method::GET, PATH));
        assert!(!table.matches(&Method::POST, "/api/plugins/installed/71/sync-device"));
        assert_eq!(
            wegent_plugin_runtime::registered_routes()
                .into_iter()
                .filter(|(path, methods)| *path == PATH && methods & POST != 0)
                .count(),
            1
        );
    }

    #[test]
    fn workspace_list_route_table_selects_the_registered_get_handler() {
        const PATH: &str = "/api/v1/workspaces";
        const GET: u16 = 1 << 1;
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).expect("route table loads");
        assert!(table.matches(&Method::GET, PATH));
        assert!(!table.matches(&Method::POST, PATH));
        assert!(
            wegent_workspaces::registered_routes()
                .into_iter()
                .any(|(path, methods)| path == PATH && methods & GET != 0),
            "GET {PATH} must be registered by the router",
        );
    }

    #[test]
    fn deferred_smart_app_marketplace_keeps_its_rust_handler() {
        const PATH: &str = "/api/smart-apps/marketplace";
        const GET: u16 = 1 << 1;
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).expect("routes compile");
        assert!(!table.matches(&Method::GET, PATH));
        assert!(!table.matches(&Method::POST, PATH));
        assert!(
            wegent_smart_apps::registered_routes()
                .into_iter()
                .any(|(path, methods)| path == PATH && methods & GET != 0),
            "GET {PATH} must be registered by the router",
        );
    }

    #[test]
    fn deferred_resource_binding_routes_keep_python_ownership() {
        const GET: u16 = 1 << 1;
        const PUT: u16 = 1 << 6;
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let config = load_routes_config(&path).expect("the route file loads");
        let skill_binding = "/api/v1/kinds/skills/bindings/me";
        assert!(!config.routes.iter().any(|rule| {
            rule.path == skill_binding && rule.methods.iter().any(|method| method == "GET")
        }));
        let table = RouteTable::compile(config).expect("the route table compiles");
        let registered = wegent_resource_library::registered_routes();
        let agent_binding = "/api/resource-library/agents/:agent_id/bindings";
        let agent_request = "/api/resource-library/agents/195057/bindings";
        for (path, request, method, mask) in [
            (skill_binding, skill_binding, Method::GET, GET),
            (agent_binding, agent_request, Method::GET, GET),
            (agent_binding, agent_request, Method::PUT, PUT),
        ] {
            assert!(
                registered
                    .iter()
                    .any(|(route, methods)| { *route == path && methods & mask != 0 }),
                "{method} {path} must be registered"
            );
            assert!(!table.matches(&method, request));
        }
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "wegent-route-exclusions-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A declared literal wins dispatch for the methods it declares, and a
    /// template sibling keeps serving the methods the literal does not
    /// declare. This mirrors Starlette: the static route matches first for its
    /// own methods, and a request whose method it does not allow falls through
    /// to an earlier or later dynamic route that declares it.
    #[test]
    fn literal_routes_win_their_methods_and_templates_keep_the_rest() {
        let config = RoutesConfig {
            routes: vec![
                RouteRule {
                    methods: vec!["GET".to_owned()],
                    path: "/api/tasks/search".to_owned(),
                    admission: None,
                },
                RouteRule {
                    methods: vec!["GET".to_owned()],
                    path: "/api/tasks/:task_id".to_owned(),
                    admission: None,
                },
                RouteRule {
                    methods: vec!["PUT".to_owned()],
                    path: "/api/tasks/:task_id".to_owned(),
                    admission: None,
                },
            ],
            exclude: Vec::new(),
        };
        let table = RouteTable::compile(config).unwrap();
        assert!(table.matches(&Method::GET, "/api/tasks/search"));
        assert!(table.matches(&Method::GET, "/api/tasks/42"));
        // The literal does not declare PUT, so the dynamic sibling serves it.
        assert!(table.matches(&Method::PUT, "/api/tasks/search"));
        assert!(table.matches(&Method::PUT, "/api/tasks/42"));
    }

    #[test]
    fn includes_preserve_exclusions_from_both_parent_and_child_files() {
        let fixture = Fixture::new();
        let root = fixture.0.join("routes.toml");
        std::fs::write(
            &root,
            "include = [\"child.toml\"]\n[[routes]]\npath = \"/api/*path\"\n\
             [[exclude]]\npath = \"/api/private\"",
        )
        .unwrap();
        std::fs::write(
            fixture.0.join("child.toml"),
            "[[routes]]\npath = \"/health\"\n\
             [[exclude]]\nmethods = [\"GET\"]\npath = \"/api/events\"",
        )
        .unwrap();
        let config = load_routes_config(&root).unwrap();
        assert_eq!(config.routes.len(), 2);
        assert_eq!(config.exclude.len(), 2);
        let table = load(&root).unwrap();
        assert!(!table.matches(&Method::GET, "/api/events"));
        assert!(table.matches(&Method::POST, "/api/events"));
        assert!(!table.matches(&Method::POST, "/api/private"));
        assert!(table.matches(&Method::GET, "/health"));
        assert!(table.matches(&Method::GET, "/api/other"));
    }

    #[test]
    fn invalid_exclusions_in_included_files_fail_loading() {
        let fixture = Fixture::new();
        let root = fixture.0.join("routes.toml");
        std::fs::write(&root, "include = [\"child.toml\"]").unwrap();
        for source in [
            "[[exclude]]\nmethods = [\"BAD METHOD\"]\npath = \"/api/events\"",
            "[[exclude]]\npath = \"/api/*path/child\"",
            "[[exclude]]\npath = \"/api/events\"\nadmission = {}",
        ] {
            std::fs::write(fixture.0.join("child.toml"), source).unwrap();
            assert!(load(&root).is_err());
        }
    }

    /// Python declares these as `{group_name:path}`, so the group name may
    /// contain slashes. Expressing the member routes needs a nonterminal
    /// catch-all, which the gateway rejects during compilation. They must stay
    /// inactive: enabling one aborts target startup with `InvalidCatchAll`
    /// before the listener binds.
    #[test]
    fn nonterminal_catch_all_candidates_stay_on_python_fallback() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).expect("route file compiles");
        for (method, path) in [
            (Method::GET, "/api/groups/engineering/members"),
            (Method::PUT, "/api/groups/engineering/members/batch/roles"),
            (Method::GET, "/api/groups/engineering"),
        ] {
            assert!(
                !table.matches(&method, path),
                "{method} {path} must stay on the Python fallback"
            );
        }
    }

    #[test]
    fn public_route_file_selects_all_configured_methods() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let source = std::fs::read_to_string(&path).unwrap();
        let file: FileConfig = toml::from_str(&source).unwrap();
        assert!(file.include.is_empty());
        assert!(!file.routes.is_empty());
        assert!(file.routes.iter().all(|rule| !rule.methods.is_empty()));
        let table = load(&path).unwrap();
        let selected: BTreeSet<_> = file
            .routes
            .iter()
            .flat_map(|rule| {
                rule.methods
                    .iter()
                    .map(move |method| (method.to_owned(), rule.path.clone()))
            })
            .collect();
        assert_eq!(
            selected.len(),
            file.routes
                .iter()
                .map(|rule| rule.methods.len())
                .sum::<usize>(),
            "duplicate cutover rule"
        );
        assert!(selected.contains(&("GET".to_owned(), "/api/quota".to_owned())));
        assert!(selected.contains(&("GET".to_owned(), "/api/quota/*path".to_owned())));
        let mut registered = BTreeSet::new();
        const METHODS: [&str; 7] = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"];
        macro_rules! collect {
            ($group:ident) => {
                for entry in brz_http_server::__private::inventory::iter::<crate::$group::Entry> {
                    for route in (entry.0.routes)() {
                        for (bit, method) in METHODS.into_iter().enumerate() {
                            if route.methods & (1 << bit) != 0 {
                                registered.insert((method.to_owned(), route.path.to_owned()));
                            }
                        }
                    }
                }
            };
        }
        collect!(__http_registry_http_apis);
        let connector_routes = wegent_connector_apps::registered_routes();
        let connector_tools = "/api/connector-runtime/tools";
        assert!(table.matches(&Method::GET, connector_tools));
        assert_eq!(
            connector_routes
                .iter()
                .filter(|(path, _)| *path == connector_tools)
                .count(),
            1,
        );
        assert!(!registered.contains(&("GET".to_owned(), connector_tools.to_owned())));
        let connector_sse = "/api/mcp/connectors/sse";
        assert!(table.matches(&Method::GET, connector_sse));
        assert!(table.matches(&Method::POST, connector_sse));
        for (path, methods) in wegent_runtime_check::registered_routes()
            .into_iter()
            .chain(wegent_models::registered_routes())
            .chain(wegent_capabilities::registered_routes())
            .chain(wegent_resource_library::registered_routes())
            .chain(wegent_resource_readiness::registered_routes())
            .chain(wegent_backend_users::registered_routes())
            .chain(wegent_authentication::registered_routes())
            .chain(wegent_oidc::registered_routes())
            .chain(wegent_remote_workspace::registered_routes())
            .chain(wegent_sites::registered_routes())
            .chain(wegent_smart_apps::registered_routes())
            .chain(wegent_git_repositories::registered_routes())
            .chain(wegent_tasks::registered_routes())
            .chain(wegent_task_export_docx::registered_routes())
            .chain(wegent_wework_transcripts::registered_routes())
            .chain(wegent_workspaces::registered_routes())
            .chain(wegent_mcp_providers::registered_routes())
            .chain(wegent_teams::registered_routes())
            .chain(wegent_task_views::registered_routes())
            .chain(wegent_task_mutations::registered_routes())
            .chain(wegent_subscriptions::registered_routes())
            .chain(wegent_legacy_projects::registered_routes())
            .chain(wegent_runtime_work::registered_routes())
            .chain(wegent_devices::registered_routes())
            .chain(wegent_device_artifacts::registered_routes())
            .chain(wegent_workspace_archive::registered_routes())
            .chain(wegent_attachments::registered_routes())
            .chain(wegent_chat_history::registered_routes())
            .chain(wegent_responses_api::registered_routes())
            .chain(wegent_project_coordination::registered_routes())
            .chain(wegent_project_participation::registered_routes())
            .chain(wegent_project_scheduler::registered_routes())
            .chain(wegent_knowledge::registered_routes())
            .chain(wegent_admin_api::registered_routes())
            .chain(wegent_skill_market::registered_routes())
            .chain(wegent_notification_inbox::registered_routes())
            .chain(wegent_knowledge_mcp::registered_routes())
            .chain(wegent_model_decisions::registered_routes())
            .chain(wegent_git_inbox::registered_routes())
            .chain(wegent_web_content::registered_routes())
            .chain(connector_routes)
            .chain(wegent_plugin_catalog::registered_routes())
            .chain(wegent_plugin_runtime::registered_routes())
            .chain(wegent_runtime_observations::registered_routes())
        {
            for (bit, method) in METHODS.into_iter().enumerate() {
                if methods & (1 << bit) != 0 {
                    registered.insert((method.to_owned(), path.to_owned()));
                }
            }
        }
        // The LLM proxy route forwards dynamic `x-wegent-upstream-header-*`
        // headers through a hand-written handler merged into the router, so it
        // is not discoverable through the macro inventory. One handler serves
        // every physical path it owns.
        for path in [
            crate::llm_proxy::ROUTE_PATH,
            crate::llm_proxy::MESSAGES_ROUTE_PATH,
        ] {
            registered.insert(("POST".to_owned(), path.to_owned()));
        }
        // Socket.IO is one protocol service mounted on the loopback listener
        // instead of a macro-registered HTTP route, so the inventory cannot
        // discover it. `serve_hybrid_application_with_services` mounts the
        // server's configured path, and that mount serves the trailing-slash
        // alias plus both Engine.IO transports.
        let socketio = brz_socket_io::Config::default().path;
        for path in [socketio.clone(), format!("{socketio}/")] {
            for method in ["GET", "POST"] {
                registered.insert((method.to_owned(), path.clone()));
            }
        }
        assert!(
            selected.is_subset(&registered),
            "selected routes without a registered handler: {:?}",
            selected.difference(&registered).collect::<Vec<_>>()
        );
        // Registrations also serve deployments with their own route table.
        assert!(registered.contains(&("GET".to_owned(), "/api/admin/connector-apps".to_owned())));
        assert!(!table.matches(&Method::GET, "/api/admin/connector-apps"));
        let custom = Method::from_bytes(b"CUSTOM").unwrap();
        for (method, path) in &selected {
            let concrete = path
                .split('/')
                .map(|segment| {
                    if segment.starts_with(':') || segment.starts_with('*') {
                        "123"
                    } else {
                        segment
                    }
                })
                .collect::<Vec<_>>()
                .join("/");
            let method = Method::from_bytes(method.as_bytes()).unwrap();
            assert!(table.matches(&method, &concrete), "{method} {path}");
            assert!(!table.matches(&custom, &concrete));
            for sibling in METHODS {
                let expected = selected.iter().any(|(configured_method, configured_path)| {
                    configured_method == sibling
                        && brz_http_server::__private::match_route(&concrete, configured_path)
                            .is_some()
                });
                let sibling = Method::from_bytes(sibling.as_bytes()).unwrap();
                assert_eq!(
                    table.matches(&sibling, &concrete),
                    expected,
                    "{sibling} {path}"
                );
            }
        }
        // The cancel sibling is still a Python fallback.
        assert!(!table.matches(&Method::POST, "/api/v1/responses/resp_123/cancel"));
        assert!(!table.matches(&Method::GET, "/api/groups/engineering/members"));
        assert!(!table.matches(&Method::PUT, "/api/groups/engineering/members/batch/roles"));
        assert!(!table.matches(&Method::GET, "/api/tasks/123/unmigrated"));
    }

    #[test]
    fn responses_creation_uses_rust_without_changing_siblings() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();

        assert!(table.matches(&Method::POST, "/api/v1/responses"));
        assert!(!table.matches(&Method::POST, "/api/v1/responses/"));
        // `/socket.io/` is now Rust-owned for both transports; the collection
        // path without the trailing slash stays on the Python fallback.
        assert!(!table.matches(&Method::GET, "/socket.io"));
        assert!(!table.matches(&Method::POST, "/socket.io"));
        assert!(table.matches(&Method::GET, "/socket.io/"));
        assert!(table.matches(&Method::POST, "/socket.io/"));
        assert!(!table.matches(&Method::POST, "/api/v1/responses/resp_123/cancel"));
        assert!(table.matches(&Method::GET, "/api/v1/responses/resp_123"));
        assert!(table.matches(&Method::DELETE, "/api/v1/responses/resp_123"));
        assert!(table.matches(&Method::POST, "/api/internal/callback"));
    }

    /// The doubled-prefix skills download cutover must keep its Rust handler
    /// registered while every other method stays on the Python fallback.
    #[test]
    fn doubled_prefix_skills_download_selects_registered_handler() {
        const PATH: &str = "/api/api/v1/kinds/skills/:skill_id/download";
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();
        let concrete = "/api/api/v1/kinds/skills/125063/download";
        assert!(table.matches(&Method::GET, concrete));
        for other_method in [
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::HEAD,
            Method::OPTIONS,
        ] {
            assert!(
                !table.matches(&other_method, concrete),
                "unmigrated method selected: {other_method} {concrete}"
            );
        }

        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        let registered = wegent_resource_library::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & GET != 0);
        assert!(registered, "GET {PATH} must be registered by the router");
    }

    /// The recorded `POST /api/health` group addresses the source's GET-only
    /// route, so it must select the Rust handler that renders the framework
    /// `405` with `Allow: GET`. The independently verified GET handler must
    /// also select Rust and remain registered alongside the mismatch route.
    #[test]
    fn health_get_and_method_mismatch_cutovers_are_registered() {
        let table =
            crate::app_test_support::cutover_route_table(&[("/api/health", &["GET", "POST"])]);
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;
        for (method, method_bit) in [(Method::GET, GET), (Method::POST, POST)] {
            assert!(table.matches(&method, "/api/health"));
            let registered = brz_http_server::__private::inventory::iter::<
                crate::__http_registry_http_apis::Entry,
            >
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == "/api/health" && route.methods & method_bit != 0);
            assert!(
                registered,
                "{method} /api/health must be registered by the router"
            );
        }
    }

    #[test]
    fn metrics_get_cutover_selects_registered_handler() {
        let table = crate::app_test_support::cutover_route_table(&[("/metrics", &["GET"])]);
        assert!(table.matches(&Method::GET, "/metrics"));
        assert!(!table.matches(&Method::POST, "/metrics"));
        let registered =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == "/metrics" && route.methods & (1 << 1) != 0);
        assert!(
            registered,
            "GET /metrics must be registered in the shared group"
        );
    }

    /// The `GET /api/v1/kinds/skills/unified` cutover must serve only the
    /// recorded GET method and keep the handler registered.
    #[test]
    fn skills_unified_cutover_selects_registered_handler() {
        const PATH: &str = "/api/v1/kinds/skills/unified";
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();
        assert!(table.matches(&Method::GET, PATH));
        for other_method in [
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::HEAD,
            Method::OPTIONS,
        ] {
            assert!(
                !table.matches(&other_method, PATH),
                "unmigrated method selected: {other_method} {PATH}"
            );
        }

        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        let registered = wegent_capabilities::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & GET != 0);
        assert!(registered, "GET {PATH} must be registered by the router");
    }

    /// Both content methods stay Python-owned while their Rust handlers remain.
    #[test]
    fn knowledge_document_content_put_registration_keeps_python_ownership() {
        const PATH: &str = "/api/knowledge/documents/:document_id/content";
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();
        let concrete = "/api/knowledge/documents/43199/content";
        assert!(!table.matches(&Method::GET, concrete));
        assert!(!table.matches(&Method::PUT, concrete));
        assert!(!table.matches(&Method::POST, concrete));

        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const PUT: u16 = 1 << 6;
        let registered = wegent_knowledge::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & PUT != 0);
        assert!(registered, "PUT {PATH} must be registered by the router");
    }

    /// A low-volume scanner probe keeps Python ownership even with a registered handler.
    #[test]
    fn method_call_anon_get_policy_registration_keeps_python_ownership() {
        const PATH: &str = "/api/v1/method.callAnon/getPasswordPolicy";
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();
        assert!(!table.matches(&Method::POST, PATH));
        for other_method in [
            Method::GET,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::HEAD,
            Method::OPTIONS,
        ] {
            assert!(
                !table.matches(&other_method, PATH),
                "unmigrated method selected: {other_method} {PATH}"
            );
        }

        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const POST: u16 = 1 << 5;
        let registered =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == PATH && route.methods & POST != 0);
        assert!(registered, "POST {PATH} must be registered by the router");
    }

    /// A low-volume scanner probe keeps Python ownership even with a registered handler.
    #[test]
    fn method_call_anon_send_forgot_email_registration_keeps_python_ownership() {
        const PATH: &str = "/api/v1/method.callAnon/sendForgotPasswordEmail";
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();
        assert!(!table.matches(&Method::POST, PATH));
        for other_method in [
            Method::GET,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::HEAD,
            Method::OPTIONS,
        ] {
            assert!(
                !table.matches(&other_method, PATH),
                "unmigrated method selected: {other_method} {PATH}"
            );
        }

        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const POST: u16 = 1 << 5;
        let registered =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == PATH && route.methods & POST != 0);
        assert!(registered, "POST {PATH} must be registered by the router");
    }
    #[test]
    fn deferred_routes_keep_python_ownership() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();
        assert!(!table.matches(&Method::GET, "/api/knowledge-bases/123"));
        assert!(table.matches(&Method::GET, "/api/teams/default"));
        assert!(table.matches(&Method::GET, "/api/sites/app-types"));
        for path in [
            "/api/knowledge-bases/accessible",
            "/api/knowledge-bases/all-grouped",
            "/api/knowledge-bases/code-wiki-retrieval-profile",
            "/api/knowledge-bases/code-wikis",
            "/api/knowledge-bases/config",
            "/api/knowledge-bases/multimodal-default-prompts",
            "/api/knowledge-bases/organization-namespace",
            "/api/tasks/123/remote-workspace/file",
        ] {
            assert!(!table.matches(&Method::GET, path), "deferred GET {path}");
        }
        assert!(!table.matches(&Method::DELETE, "/api/tasks/123"));
        assert!(!table.matches(&Method::DELETE, "/api/tasks/bulk"));
        assert!(!table.matches(&Method::PUT, "/api/users/me"));
    }

    #[test]
    fn archived_task_listing_keeps_python_ownership_beside_rust_task_details() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table = load(&path).unwrap();
        assert!(table.matches(&Method::GET, "/api/tasks/123"));
        assert!(table.matches(&Method::GET, "/api/tasks"));
        assert!(!table.matches(&Method::GET, "/api/tasks/archived"));
        assert!(!table.matches(&Method::DELETE, "/api/tasks/archived"));
    }

    #[test]
    fn knowledge_routes_keep_registered_handlers_without_cutover() {
        const PREFIXES: [&str; 8] = [
            "/api/knowledge-bases",
            "/api/knowledge",
            "/api/mcp/knowledge",
            "/api/mcp/knowledge-external",
            "/api/share/KnowledgeBase",
            "/api/wiki",
            "/api/dingtalk-wikispace",
            "/api/admin/public-retrievers",
        ];
        let in_scope = |path: &str| {
            PREFIXES.iter().any(|prefix| {
                path == *prefix
                    || path
                        .strip_prefix(prefix)
                        .is_some_and(|tail| tail.starts_with('/'))
            })
        };
        assert!(!in_scope("/api/knowledge-documents/123"));
        assert!(!in_scope("/api/knowledge-bases-other"));
        assert!(!in_scope("/api/mcp/knowledge-external-other"));
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let config = load_routes_config(&path).unwrap();
        assert!(config.routes.iter().all(|rule| !in_scope(&rule.path)));
        let table = load(&path).unwrap();
        let registered: BTreeSet<_> =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .map(|route| (route.path, route.methods))
                .chain(wegent_knowledge::registered_routes())
                .chain(wegent_knowledge_mcp::registered_routes())
                .chain(wegent_resource_library::registered_routes())
                .chain(wegent_plugin_catalog::registered_routes())
                .filter(|(path, methods)| in_scope(path) && methods & (1 << 1) != 0)
                .map(|(path, _)| path.to_owned())
                .collect();
        for path in [
            "/api/knowledge-bases/:knowledge_base_id/document-protection",
            "/api/knowledge-bases/:knowledge_base_id/artifacts",
            "/api/knowledge/documents",
            "/api/knowledge/documents/:document_id/content",
            "/api/knowledge-bases/:kb_id/documents/:doc_id/detail",
            "/api/knowledge-bases/:knowledge_base_id/folders",
            "/api/mcp/knowledge-external/documents/:document_id/file",
            "/api/share/KnowledgeBase/:resource_id/my-permission",
            "/api/wiki/connections",
        ] {
            assert!(registered.contains(path), "Rust handler lost: GET {path}");
        }
        for path in registered.iter().map(String::as_str).chain(PREFIXES) {
            let concrete = path
                .split('/')
                .map(|part| if part.starts_with(':') { "123" } else { part })
                .collect::<Vec<_>>()
                .join("/");
            for method in [
                Method::GET,
                Method::HEAD,
                Method::POST,
                Method::PUT,
                Method::PATCH,
                Method::DELETE,
                Method::OPTIONS,
            ] {
                assert!(!table.matches(&method, &concrete), "{method} {path}");
            }
        }
        // Existing non-knowledge cutovers keep the same method selection.
        assert!(table.matches(&Method::GET, "/api/users/me"));
        assert!(table.matches(&Method::PUT, "/api/runtime-work/im-notifications/presence"));
        assert!(!table.matches(&Method::POST, "/api/users/me"));
    }

    fn normalize_route_shape(path: &str) -> String {
        let trimmed = if path.len() > 1 {
            path.trim_end_matches('/')
        } else {
            path
        };
        trimmed
            .split('/')
            .map(|seg| {
                if seg.starts_with(':') {
                    ":*"
                } else if seg.starts_with('*') {
                    "**"
                } else {
                    seg
                }
            })
            .collect::<Vec<_>>()
            .join("/")
    }

    fn method_mask_for(method: &str) -> u16 {
        match method {
            "DELETE" => 1 << 0,
            "GET" => 1 << 1,
            "HEAD" => 1 << 2,
            "OPTIONS" => 1 << 3,
            "PATCH" => 1 << 4,
            "POST" => 1 << 5,
            "PUT" => 1 << 6,
            other => panic!("unsupported HTTP method in routes.toml: {other}"),
        }
    }

    #[test]
    fn every_active_route_in_routes_toml_has_a_registered_rust_handler() {
        let socketio_path = brz_socket_io::Config::default().path;
        let mut registered: std::collections::BTreeMap<String, u16> =
            std::collections::BTreeMap::new();
        let all_sources =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .map(|route| (route.path, route.methods))
                .chain(wegent_admin_api::registered_routes())
                .chain(wegent_attachments::registered_routes())
                .chain(wegent_authentication::registered_routes())
                .chain(wegent_capabilities::registered_routes())
                .chain(wegent_chat_history::registered_routes())
                .chain(wegent_connector_apps::registered_routes())
                .chain(wegent_device_artifacts::registered_routes())
                .chain(wegent_devices::registered_routes())
                .chain(wegent_git_inbox::registered_routes())
                .chain(wegent_git_repositories::registered_routes())
                .chain(wegent_knowledge::registered_routes())
                .chain(wegent_knowledge_mcp::registered_routes())
                .chain(wegent_legacy_projects::registered_routes())
                .chain(wegent_mcp_providers::registered_routes())
                .chain(wegent_model_decisions::registered_routes())
                .chain(wegent_models::registered_routes())
                .chain(wegent_notification_inbox::registered_routes())
                .chain(wegent_oidc::registered_routes())
                .chain(wegent_plugin_catalog::registered_routes())
                .chain(wegent_plugin_runtime::registered_routes())
                .chain(wegent_project_coordination::registered_routes())
                .chain(wegent_project_participation::registered_routes())
                .chain(wegent_project_scheduler::registered_routes())
                .chain(wegent_remote_workspace::registered_routes())
                .chain(wegent_resource_library::registered_routes())
                .chain(wegent_resource_readiness::registered_routes())
                .chain(wegent_responses_api::registered_routes())
                .chain(wegent_runtime_check::registered_routes())
                .chain(wegent_runtime_observations::registered_routes())
                .chain(wegent_runtime_work::registered_routes())
                .chain(wegent_sites::registered_routes())
                .chain(wegent_skill_market::registered_routes())
                .chain(wegent_smart_apps::registered_routes())
                .chain(wegent_subscriptions::registered_routes())
                .chain(wegent_task_export_docx::registered_routes())
                .chain(wegent_task_mutations::registered_routes())
                .chain(wegent_task_views::registered_routes())
                .chain(wegent_tasks::registered_routes())
                .chain(wegent_teams::registered_routes())
                .chain(wegent_backend_users::registered_routes())
                .chain(wegent_web_content::registered_routes())
                .chain(wegent_wework_transcripts::registered_routes())
                .chain(wegent_workspace_archive::registered_routes())
                .chain(wegent_workspaces::registered_routes())
                .chain([
                    ("/api/runtime-work/llm-responses-proxy/responses", 1 << 5),
                    ("/api/runtime-work/llm-responses-proxy/messages", 1 << 5),
                    (socketio_path.as_str(), (1 << 1) | (1 << 5)),
                ]);

        for (route_path, methods) in all_sources {
            *registered
                .entry(normalize_route_shape(route_path))
                .or_default() |= methods;
        }

        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let config = load_routes_config(&path).expect("routes.toml loads");
        let mut missing = Vec::new();
        for rule in &config.routes {
            let shape = normalize_route_shape(&rule.path);
            let reg_mask = registered.get(&shape).copied().unwrap_or(0);
            for method in &rule.methods {
                let bit = method_mask_for(method);
                // Breeze automatically serves HEAD for GET and OPTIONS for CORS/preflight if configured,
                // or explicit handlers register their own bit.
                let effective = if method == "HEAD" && (reg_mask & (1 << 1)) != 0 {
                    bit
                } else {
                    reg_mask & bit
                };
                if effective == 0 {
                    missing.push(format!("{method} {}", rule.path));
                }
            }
        }
        assert!(
            missing.is_empty(),
            "Active routes in config/routes.toml without a registered Rust handler in Application: {missing:?}"
        );
    }
}
