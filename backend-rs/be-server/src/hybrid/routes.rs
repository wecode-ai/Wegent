// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use http::Method;

#[test]
fn connector_admin_mutations_select_one_rust_handler() {
    let routes = wegent_connector_apps::registered_routes();
    let item = "/api/admin/connector-apps/:app_id";
    for (method, mask, path) in [
        (Method::POST, 1 << 5, "/api/admin/connector-apps"),
        (Method::PATCH, 1 << 4, item),
        (Method::DELETE, 1, item),
    ] {
        assert_eq!(
            routes
                .iter()
                .filter(|(p, m)| *p == path && m & mask != 0)
                .count(),
            1,
            "{method} {path}",
        );
    }
}

#[test]
fn builtin_cloud_reconcile_selects_one_registered_rust_post_handler() {
    const PATH: &str = "/api/plugins/builtin/reconcile";
    const POST: u16 = 1 << 5;

    assert_eq!(
        wegent_plugin_runtime::registered_routes()
            .into_iter()
            .filter(|(path, methods)| *path == PATH && methods & POST != 0)
            .count(),
        1
    );
}

#[test]
fn plugin_sync_device_selects_the_registered_post_handler() {
    const PATH: &str = "/api/plugins/installed/sync-device";
    const POST: u16 = 1 << 5;

    assert_eq!(
        wegent_plugin_runtime::registered_routes()
            .into_iter()
            .filter(|(path, methods)| *path == PATH && methods & POST != 0)
            .count(),
        1
    );
}

#[test]
fn workspace_list_registered_get_handler() {
    const PATH: &str = "/api/v1/workspaces";
    const GET: u16 = 1 << 1;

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

    assert!(
        wegent_smart_apps::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == PATH && methods & GET != 0),
        "GET {PATH} must be registered by the router",
    );
}

#[test]
fn resource_binding_handlers_are_registered() {
    const GET: u16 = 1 << 1;
    const PUT: u16 = 1 << 6;

    let skill_binding = "/api/v1/kinds/skills/bindings/me";

    let registered = wegent_resource_library::registered_routes();
    let agent_binding = "/api/resource-library/agents/:agent_id/bindings";
    for (path, mask) in [
        (skill_binding, GET),
        (agent_binding, GET),
        (agent_binding, PUT),
    ] {
        assert!(
            registered
                .iter()
                .any(|(route, methods)| *route == path && methods & mask != 0)
        );
    }
}

#[test]
fn doubled_prefix_skills_download_selects_registered_handler() {
    const PATH: &str = "/api/api/v1/kinds/skills/:skill_id/download";

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_resource_library::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn health_get_and_method_mismatch_cutovers_are_registered() {
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    const POST: u16 = 1 << 5;
    for (method, method_bit) in [(Method::GET, GET), (Method::POST, POST)] {
        let registered =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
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
fn skills_unified_handler_is_registered() {
    const PATH: &str = "/api/v1/kinds/skills/unified";

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_capabilities::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & GET != 0);
    assert!(registered, "GET {PATH} must be registered by the router");
}

#[test]
fn method_call_anon_get_policy_is_registered() {
    const PATH: &str = "/api/v1/method.callAnon/getPasswordPolicy";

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
fn method_call_anon_send_forgot_email_is_registered() {
    const PATH: &str = "/api/v1/method.callAnon/sendForgotPasswordEmail";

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
fn mcp_aliases_register_one_get_and_post_per_path() {
    let mut routes = wegent_connector_apps::registered_routes();
    routes.extend(wegent_mcp_apis::registered_routes());
    routes.extend(
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .map(|route| (route.path, route.methods)),
    );
    for transport in [
        "system",
        "cards/sse",
        "image/sse",
        "media-understanding/sse",
        "prompt-optimization/sse",
        "connectors/sse",
    ] {
        for prefix in ["", "/api"] {
            let path = format!("{prefix}/mcp/{transport}");
            for (method, mask) in [(Method::GET, 1 << 1), (Method::POST, 1 << 5)] {
                assert_eq!(
                    routes
                        .iter()
                        .filter(|(route, methods)| *route == path && methods & mask != 0)
                        .count(),
                    1,
                    "{method} {path}",
                );
            }
        }
    }
}

#[test]
fn shell_runtime_and_marketplace_methods_select_one_rust_handler() {
    let mut routes = wegent_resource_readiness::registered_routes();
    routes.extend(wegent_runtime_work::registered_routes());
    routes.extend(wegent_smart_apps::registered_routes());
    routes.extend(wegent_plugin_catalog::registered_routes());
    routes.extend(wegent_plugin_runtime::registered_routes());
    const DELETE: u16 = 1;
    const GET: u16 = 1 << 1;
    const POST: u16 = 1 << 5;
    const PUT: u16 = 1 << 6;
    let validation = "/api/shells/validation-status/:validation_id";
    let access = "/api/smart-apps/:smart_app_id/access";
    let plugin = "/api/plugins/marketplace/:plugin_id";
    for (mask, path) in [
        (POST, "/api/shells"),
        (POST, "/api/shells/validate-image"),
        (GET, validation),
        (POST, validation),
        (GET, access),
        (PUT, access),
        (POST, "/api/runtime-work/workspaces/open"),
        (POST, "/api/runtime-work/workspaces/remove"),
        (PUT, "/api/runtime-work/im-notifications/global"),
        (GET, "/api/plugins/marketplace/:plugin_id/delete-impact"),
        (DELETE, plugin),
        (GET, plugin),
    ] {
        assert_eq!(
            routes
                .iter()
                .filter(|(p, m)| *p == path && m & mask != 0)
                .count(),
            1,
            "method mask {mask} for {path}"
        );
    }
}
