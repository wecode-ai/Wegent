// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
mod chat_agents {

    #[test]
    fn route_is_registered() {
        const PATH: &str = "/api/v1/cloud-projects/:project_id/chat-agents";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;

        let registered = wegent_project_coordination::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & GET != 0);
        assert!(registered, "GET {PATH} must be registered by the router");
    }
}

#[test]
fn collaboration_groups_route_is_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/collaboration-groups";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn board_route_is_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/board-snapshot";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn executions_route_is_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/executions";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn loop_items_route_is_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/loop-items";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn item_route_is_registered() {
    const PATH: &str = "/api/v1/loop-items/:item_id";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn loop_item_task_bind_route_is_registered() {
    const PATH: &str = "/api/v1/loop-items/:item_id/tasks";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const POST: u16 = 1 << 5;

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
fn comments_handler_is_registered() {
    const PATH: &str = "/api/v1/loop-items/:item_id/comments";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn attachments_handler_is_registered() {
    const PATH: &str = "/api/v1/loop-items/:item_id/attachments";

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn cloud_files_route_is_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/files";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn cloud_file_access_route_is_registered() {
    const PATH: &str = "/api/v1/cloud-projects/files/:file_id/access";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;

    let registered = wegent_project_coordination::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn project_leader_write_is_selected_and_registered() {
    const PATH: &str = "/api/v1/cloud-projects/:project_id/leader-agent";
    const PUT: u16 = 1 << 6;
    assert!(
        wegent_project_coordination::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & PUT != 0)
    );
}

#[test]
fn agent_project_agreements_use_session_routes() {
    let path = "/api/v1/agent-project-agreements";
    let bits = wegent_project_coordination::registered_routes()
        .into_iter()
        .filter(|(p, _)| *p == path)
        .fold(0, |bits, (_, v)| bits | v);
    assert_eq!(bits, (1 << 1) | (1 << 5));
}

#[test]
fn project_aliases_are_registered_with_the_same_methods() {
    const GET: u16 = 1 << 1;
    const PATCH: u16 = 1 << 4;
    const POST: u16 = 1 << 5;
    let mut routes = wegent_project_coordination::registered_routes();
    routes.extend(
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .map(|route| (route.path, route.methods)),
    );
    for (method, suffix) in [
        (POST, ""),
        (GET, "/:project_id/board-snapshot"),
        (GET, "/:project_id/chat-agents"),
        (GET, "/:project_id/delivery-files"),
        (GET, "/:project_id/files"),
        (GET, "/:project_id/task-attachments"),
        (GET, "/files/:file_id/access"),
        (PATCH, "/:project_id"),
        (PATCH, "/:project_id/chat-agents/:agent_id"),
        (POST, "/:project_id/chat-agents"),
        (POST, "/:project_id/execution-environments"),
        (POST, "/:project_id/loop-items/:item_id/assign"),
        (POST, "/:project_id/members"),
    ] {
        for prefix in ["/api/v1/projects", "/api/v1/cloud-projects"] {
            let path = format!("{prefix}{suffix}");
            assert_eq!(
                routes
                    .iter()
                    .filter(|(candidate, methods)| *candidate == path && methods & method != 0)
                    .count(),
                1,
                "{path} method {method}"
            );
        }
    }
}
