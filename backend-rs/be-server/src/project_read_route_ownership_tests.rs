// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
mod chat_agents {

    /// The recorded chat-agent read is selected by the active table and
    /// registered by the router.
    #[test]
    fn route_is_selected_and_registered() {
        const PATH: &str = "/api/v1/cloud-projects/:project_id/chat-agents";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;

        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let config = crate::hybrid::load_routes_config(&file).unwrap();
        let table = crate::RouteTable::compile(config).unwrap();
        assert!(table.matches(
            &http::Method::GET,
            "/api/v1/cloud-projects/2753648597973755964/chat-agents"
        ));

        let registered = wegent_project_coordination::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & GET != 0);
        assert!(registered, "GET {PATH} must be registered by the router");
    }
}

/// The collaboration-group read is selected by the checked-in route table and
/// registered by the router.
#[test]
fn collaboration_groups_route_is_selected_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/collaboration-groups";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(table.matches(
        &http::Method::GET,
        "/api/v1/cloud-projects/620986051711810164/collaboration-groups"
    ));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

/// The board read is selected by the checked-in route table and registered by
/// the router.
#[test]
fn board_route_is_selected_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/board-snapshot";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(table.matches(
        &http::Method::GET,
        "/api/v1/cloud-projects/2753648597973755964/board-snapshot"
    ));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

/// The execution-queue read is selected by the checked-in route table and
/// registered by the router. The Rust target has no Python fallback, so an
/// unselected route answers 502 during Replay.
#[test]
fn executions_route_is_selected_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/executions";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(table.matches(
        &http::Method::GET,
        "/api/v1/cloud-projects/5049883596412196850/executions"
    ));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

/// The route is selected by the active table and registered by the router.
#[test]
fn loop_items_route_is_selected_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/loop-items";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(table.matches(
        &http::Method::GET,
        "/api/v1/cloud-projects/2753648597973755964/loop-items"
    ));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn item_route_is_deferred_and_registered() {
    const PATH: &str = "/api/v1/loop-items/:item_id";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(!table.matches(&http::Method::GET, "/api/v1/loop-items/WEWORK2D8526-118"));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn loop_item_task_bind_route_is_deferred_and_registered() {
    const PATH: &str = "/api/v1/loop-items/:item_id/tasks";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const POST: u16 = 1 << 5;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(!table.matches(
        &http::Method::POST,
        "/api/v1/loop-items/WEGENTF6A670-261/tasks"
    ));

    let mut registered = false;
    for entry in
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
    {
        for route in (entry.0.routes)() {
            if route.path == PATH && route.methods & POST != 0 {
                registered = true;
            }
        }
    }
    assert!(registered, "POST {PATH} must be registered by the router");
}

#[test]
fn comments_deferred_route_keeps_python_ownership_and_handler_registration() {
    const PATH: &str = "/api/v1/loop-items/:item_id/comments";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&path).expect("routes file loads");
    let table = crate::RouteTable::compile(config).expect("routes compile");
    assert!(!table.matches(&http::Method::GET, "/api/v1/loop-items/abc/comments"));
    assert!(!table.matches(&http::Method::POST, "/api/v1/loop-items/abc/comments"));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

/// Deferred APIs retain Python ownership and registered Rust implementations.
#[test]
fn attachments_deferred_route_keeps_python_ownership_and_handler_registration() {
    const PATH: &str = "/api/v1/loop-items/:item_id/attachments";
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    assert!(
        !config
            .routes
            .iter()
            .any(|rule| rule.path == PATH && rule.methods.iter().any(|method| method == "GET")),
        "GET {PATH} must remain on Python"
    );
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(!table.matches(
        &http::Method::GET,
        "/api/v1/loop-items/WEWORK2D8526-22/attachments"
    ));

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn cloud_files_route_is_deferred_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/files";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(table.matches(
        &http::Method::GET,
        "/api/v1/cloud-projects/6687891055838534019/files"
    ));
    // Presigned access remains on Python.
    assert!(!table.matches(
        &http::Method::GET,
        "/api/v1/cloud-projects/files/7479007882930164384/access"
    ));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn cloud_file_access_route_is_deferred_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/files/:file_id/access";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(!table.matches(
        &http::Method::GET,
        "/api/v1/cloud-projects/files/7479007882930164384/access"
    ));

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn project_leader_write_is_selected_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/leader-agent";
    const PUT: u16 = 1 << 6;
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(table.matches(
        &http::Method::PUT,
        "/api/v1/cloud-projects/1001/leader-agent"
    ));
    assert!(
        wegent_project_coordination::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & PUT != 0)
    );
}

#[test]
fn agent_project_agreements_use_session_routes() {
    let path = "/api/v1/agent-project-agreements";
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let table =
        crate::RouteTable::compile(crate::hybrid::load_routes_config(&file).unwrap()).unwrap();
    let bits = wegent_project_coordination::registered_routes()
        .into_iter()
        .filter(|(p, _)| *p == path)
        .fold(0, |bits, (_, v)| bits | v);
    assert_eq!(bits, (1 << 1) | (1 << 5));
    assert!(table.matches(&http::Method::GET, path));
    assert!(table.matches(&http::Method::POST, path));
    assert!(!table.matches(&http::Method::PATCH, path));
}
