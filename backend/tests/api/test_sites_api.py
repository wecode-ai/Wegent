# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import json
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pytest_httpx import HTTPXMock

from app.core.config import settings
from app.services.site_application_types import list_application_types

SITES_API_BASE_URL = "https://sites.example.test"


def _project(**overrides: Any) -> dict[str, Any]:
    project = {
        "id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
        "owner_username": "testuser",
        "access_role": "owner",
        "network": "inner",
        "title": "Product site",
        "url": "https://product.inner.test",
        "snapshot": "https://sites.example.test/default-thumbnail.png",
        "created_at": "2026-07-15T08:00:00Z",
    }
    project.update(overrides)
    return project


def _mini_program(**overrides: Any) -> dict[str, Any]:
    project = {
        "id": "mini_01K0A0BCDEFGHJKMNPQRSTVWXY",
        "owner_username": "testuser",
        "access_role": "owner",
        "project_type": "miniapp",
        "network": "inner",
        "title": "Campaign assistant",
        "version": "1.2.0",
        "url": "https://mini.example.test/experience/1234567890",
        "snapshot": "https://sites.example.test/mini-program.png",
        "created_at": "2026-07-16T08:00:00Z",
        "updated_at": "2026-07-17T08:00:00Z",
    }
    project.update(overrides)
    return project


def _authorization(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _json_body(request) -> dict[str, Any]:
    return json.loads(request.content.decode("utf-8"))


def _environment_revision(**overrides: Any) -> dict[str, Any]:
    revision = {
        "id": "env_01K0A0BCDEFGHJKMNPQRSTVWXY",
        "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
        "revision_number": 3,
        "variables": [
            {
                "key": "PUBLIC_API_URL",
                "type": "plain",
                "value": "https://api.example.test",
                "updated_by": "testuser",
                "updated_at": "2026-09-02T08:00:00Z",
            },
            {
                "key": "API_TOKEN",
                "type": "secret",
                "configured": True,
                "updated_by": "testuser",
                "updated_at": "2026-09-02T08:00:00Z",
            },
        ],
        "created_by": "testuser",
        "created_at": "2026-09-02T08:00:00Z",
    }
    revision.update(overrides)
    return revision


def _access_policy(**overrides: Any) -> dict[str, Any]:
    policy = {
        "id": "pol_01K0A0BCDEFGHJKMNPQRSTVWXY",
        "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
        "target": "inner",
        "audience": "owner",
        "subjects": [],
        "revision_number": 2,
        "created_by": "testuser",
        "created_at": "2026-09-08T08:00:00Z",
    }
    policy.update(overrides)
    return policy


# def test_list_sites_requires_authentication(
#     test_client: TestClient,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)

#     response = test_client.get("/api/sites")

#     assert response.status_code == 401


def test_application_type_handlers_expose_ordered_capabilities() -> None:
    assert list_application_types().model_dump() == {
        "items": [
            {
                "app_type": "web",
                "enabled": True,
                "order": 10,
                "capabilities": [
                    "create",
                    "publish",
                    "edit",
                    "delete",
                    "configure_environment",
                    "manage_access",
                    "view_analytics",
                ],
                "create": {
                    "plugin_name": "wegent-sites",
                    "marketplace_name": "wegent",
                },
            },
            {
                "app_type": "miniapp",
                "enabled": True,
                "order": 20,
                "capabilities": ["create", "open_experience"],
                "create": {
                    "plugin_name": "weibo-miniapp-h5-develop-agent",
                    "marketplace_name": "wegent",
                },
            },
        ]
    }


# def test_list_sites_returns_not_available_when_upstream_is_not_configured(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", "")

#     response = test_client.get(
#         "/api/sites",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 503
#     assert response.json()["detail"]["code"] == "sites_not_available"


# def test_list_sites_searches_platform_projects_with_authenticated_username(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     monkeypatch.setattr(settings, "SITES_API_TOKEN", "platform-token")
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/search"
#             "?username=testuser&limit=100&sitename=product"
#         ),
#         json={"items": [_project()], "next_cursor": None},
#     )

#     response = test_client.get(
#         "/api/sites",
#         params={"q": "product", "offset": 0, "limit": 10},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     body = response.json()
#     assert body["items"][0] == {
#         "app_type": "web",
#         "siteid": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         "taskid": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         "username": "testuser",
#         "owner_username": "testuser",
#         "access_role": "owner",
#         "name": "Product site",
#         "slug": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         "custom_domain_prefix": None,
#         "network": "inner",
#         "internal_url": "https://product.inner.test/",
#         "external_url": None,
#         "publish_status": "unpublished",
#         "last_publish_error": None,
#         "thumbnail_url": "https://sites.example.test/default-thumbnail.png",
#         "created_at": "2026-07-15T08:00:00Z",
#         "updated_at": "2026-07-15T08:00:00Z",
#         "published_at": None,
#     }
#     request = httpx_mock.get_requests()[0]
#     assert request.headers["authorization"] == "Bearer platform-token"
#     assert request.url.params["username"] == "testuser"
#     assert request.url.params["sitename"] == "product"


# def test_list_sites_accepts_legacy_site_app_type_and_defaults_invalid_network(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     project = _project(app_type="site", network=[])
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/search?username=testuser&limit=100"
#         ),
#         json={"items": [project], "next_cursor": None},
#     )

#     response = test_client.get(
#         "/api/sites",
#         params={"app_type": "site", "offset": 0, "limit": 20},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     item = response.json()["items"][0]
#     assert item["app_type"] == "web"
#     assert item["network"] == "inner"
#     assert item["publish_status"] == "unpublished"


# def test_list_sites_returns_mini_programs_from_the_shared_endpoint(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/search"
#             "?username=testuser&limit=100&app_type=miniapp"
#         ),
#         json={"items": [_mini_program()], "next_cursor": None},
#     )

#     response = test_client.get(
#         "/api/sites",
#         params={"app_type": "miniapp", "offset": 0, "limit": 20},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     assert response.json()["items"] == [
#         {
#             "app_type": "miniapp",
#             "siteid": "mini_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "project_id": "mini_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "taskid": "mini_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "username": "testuser",
#             "owner_username": "testuser",
#             "access_role": "owner",
#             "name": "Campaign assistant",
#             "slug": "mini_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "app_id": None,
#             "status": "experience",
#             "version": "1.2.0",
#             "experience_url": "https://mini.example.test/experience/1234567890",
#             "thumbnail_url": "https://sites.example.test/mini-program.png",
#             "created_at": "2026-07-16T08:00:00Z",
#             "updated_at": "2026-07-17T08:00:00Z",
#         }
#     ]


# def test_list_sites_accepts_legacy_mini_program_app_type_and_payload_type(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     project = _mini_program(app_type="mini_program")
#     project.pop("project_type")
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/search"
#             "?username=testuser&limit=100&app_type=miniapp"
#         ),
#         json={"items": [project], "next_cursor": None},
#     )

#     response = test_client.get(
#         "/api/sites",
#         params={"app_type": "mini_program", "offset": 0, "limit": 20},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     item = response.json()["items"][0]
#     assert item["app_type"] == "miniapp"
#     assert item["status"] == "experience"


# def test_list_sites_rejects_an_unknown_application_type(
#     test_client: TestClient,
#     test_token: str,
# ) -> None:
#     response = test_client.get(
#         "/api/sites",
#         params={"app_type": "desktop_app"},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 422


# def test_list_sites_fetches_until_offset_page_is_resolved(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/search?username=testuser&limit=100"
#         ),
#         json={"items": [], "next_cursor": "page-1"},
#     )
#     for page in range(1, 11):
#         httpx_mock.add_response(
#             method="GET",
#             url=(
#                 f"{SITES_API_BASE_URL}/api/v1/projects/search"
#                 f"?username=testuser&limit=100&cursor=page-{page}"
#             ),
#             json={"items": [], "next_cursor": f"page-{page + 1}"},
#         )
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/search"
#             "?username=testuser&limit=100&cursor=page-11"
#         ),
#         json={"items": [_project()], "next_cursor": None},
#     )

#     response = test_client.get(
#         "/api/sites",
#         params={"offset": 0, "limit": 1},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     body = response.json()
#     assert [item["siteid"] for item in body["items"]] == [
#         "prj_01K0A0BCDEFGHJKMNPQRSTVWXY"
#     ]
#     assert body["total"] == 1
#     assert body["next_cursor"] is None
#     assert len(httpx_mock.get_requests()) == 12


# def test_list_sites_next_cursor_uses_next_offset(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/search?username=testuser&limit=100"
#         ),
#         json={
#             "items": [
#                 _project(id="prj_first"),
#                 _project(id="prj_second", title="Second site"),
#             ],
#             "next_cursor": None,
#         },
#     )

#     response = test_client.get(
#         "/api/sites",
#         params={"offset": 0, "limit": 1},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     body = response.json()
#     assert [item["siteid"] for item in body["items"]] == ["prj_first"]
#     assert body["total"] == 2
#     assert body["next_cursor"] == "1"


# def test_publish_site_sets_network_to_outer(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     monkeypatch.setattr(settings, "SITES_API_TOKEN", "platform-token")
#     httpx_mock.add_response(
#         method="POST",
#         url=f"{SITES_API_BASE_URL}/api/v1/projects/deploy/network",
#         json=_project(
#             network="outer",
#             url="https://product.example.test",
#         ),
#     )

#     response = test_client.post(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/publish",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     body = response.json()
#     assert body["network"] == "outer"
#     assert body["publish_status"] == "published"
#     assert body["external_url"] == "https://product.example.test/"
#     request = httpx_mock.get_requests()[0]
#     assert request.headers["authorization"] == "Bearer platform-token"
#     assert _json_body(request) == {
#         "username": "testuser",
#         "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         "network": "outer",
#     }


# def test_publish_site_returns_scanning_status_without_outer_network(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="POST",
#         url=f"{SITES_API_BASE_URL}/api/v1/projects/deploy/network",
#         json=_project(version_status="scanning"),
#     )

#     response = test_client.post(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/publish",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     body = response.json()
#     assert body["network"] == "inner"
#     assert body["publish_status"] == "scanning"
#     assert body["last_publish_error"] is None


# def test_update_site_network_proxies_platform_network_update(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="POST",
#         url=f"{SITES_API_BASE_URL}/api/v1/projects/deploy/network",
#         json=_project(network="inner"),
#     )

#     response = test_client.put(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/network",
#         json={"network": "inner"},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     assert response.json()["network"] == "inner"
#     assert response.json()["publish_status"] == "unpublished"
#     assert _json_body(httpx_mock.get_requests()[0]) == {
#         "username": "testuser",
#         "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         "network": "inner",
#     }


# def test_update_site_name_proxies_platform_name_update(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="POST",
#         url=f"{SITES_API_BASE_URL}/api/v1/projects/update",
#         json=_project(title="Renamed site"),
#     )

#     response = test_client.put(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         json={"sitename": "Renamed site"},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     assert response.json()["name"] == "Renamed site"
#     assert _json_body(httpx_mock.get_requests()[0]) == {
#         "username": "testuser",
#         "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         "sitename": "Renamed site",
#     }


# def test_update_site_metadata_proxies_platform_patch(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     monkeypatch.setattr(settings, "SITES_API_TOKEN", "platform-token")
#     httpx_mock.add_response(
#         method="PATCH",
#         url=f"{SITES_API_BASE_URL}/api/v1/projects/prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         json=_project(title="Docs Site", custom_domain_prefix="docs"),
#     )

#     response = test_client.patch(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         json={"title": " Docs Site ", "custom_domain_prefix": "docs"},
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     body = response.json()
#     assert body["name"] == "Docs Site"
#     assert body["custom_domain_prefix"] == "docs"
#     request = httpx_mock.get_requests()[0]
#     assert request.headers["authorization"] == "Bearer platform-token"
#     assert request.headers["x-wegent-username"] == "testuser"
#     assert request.headers["idempotency-key"].startswith("project-update-")
#     assert _json_body(request) == {
#         "title": "Docs Site",
#         "custom_domain_prefix": "docs",
#     }


# def test_get_environment_variables_returns_strict_no_store_snapshot(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/"
#             "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/environment-variables"
#         ),
#         json={
#             "revision_id": "env_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "revision_number": 3,
#             "items": _environment_revision()["variables"],
#         },
#     )

#     response = test_client.get(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/environment-variables",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     assert response.headers["cache-control"] == "no-store"
#     assert response.json()["items"][1] == {
#         "key": "API_TOKEN",
#         "type": "secret",
#         "configured": True,
#         "updated_by": "testuser",
#         "updated_at": "2026-09-02T08:00:00Z",
#     }
#     assert httpx_mock.get_requests()[0].headers["x-wegent-username"] == "testuser"


# def test_get_environment_variables_fails_closed_if_secret_value_is_returned(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     secret = _environment_revision()["variables"][1]
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/"
#             "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/environment-variables"
#         ),
#         json={
#             "revision_id": "env_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#             "revision_number": 3,
#             "items": [{**secret, "value": "must-not-cross-the-boundary"}],
#         },
#     )

#     response = test_client.get(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/environment-variables",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 502
#     assert response.json()["detail"]["code"] == "sites_upstream_unavailable"


# def test_patch_environment_variables_forwards_identity_and_safety_headers(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="PATCH",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/"
#             "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/environment-variables"
#         ),
#         json=_environment_revision(),
#     )
#     payload = {
#         "expected_revision_id": "env_01K00000000000000000000000",
#         "operations": [
#             {
#                 "op": "upsert",
#                 "key": "API_TOKEN",
#                 "type": "secret",
#                 "value": "write-only-value",
#             }
#         ],
#     }

#     response = test_client.patch(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/environment-variables",
#         json=payload,
#         headers={
#             **_authorization(test_token),
#             "Idempotency-Key": "env-update-12345678",
#             "X-Request-ID": "req-env-patch",
#         },
#     )

#     assert response.status_code == 201
#     assert response.headers["cache-control"] == "no-store"
#     request = httpx_mock.get_requests()[0]
#     assert request.headers["x-wegent-username"] == "testuser"
#     assert request.headers["idempotency-key"] == "env-update-12345678"
#     assert request.headers["x-request-id"] == "req-env-patch"
#     assert _json_body(request) == payload


# @pytest.mark.parametrize(
#     ("method", "payload"),
#     [
#         (
#             "PUT",
#             {
#                 "type": "plain",
#                 "value": "https://api.example.test",
#                 "expected_revision_id": None,
#             },
#         ),
#         ("DELETE", {"expected_revision_id": None}),
#     ],
# )
# def test_single_environment_variable_writes_proxy_platform(
#     method: str,
#     payload: dict[str, Any],
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     url = (
#         f"{SITES_API_BASE_URL}/api/v1/projects/"
#         "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/environment-variables/PUBLIC_API_URL"
#     )
#     httpx_mock.add_response(method=method, url=url, json=_environment_revision())

#     response = test_client.request(
#         method,
#         (
#             "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/"
#             "environment-variables/PUBLIC_API_URL"
#         ),
#         json=payload,
#         headers={
#             **_authorization(test_token),
#             "Idempotency-Key": "env-single-12345678",
#             "X-Request-ID": "req-env-single",
#         },
#     )

#     assert response.status_code == 201
#     assert response.headers["cache-control"] == "no-store"
#     assert _json_body(httpx_mock.get_requests()[0]) == payload


# def test_list_site_collaborators_forwards_trusted_owner_identity(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/"
#             "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/collaborators"
#         ),
#         json={
#             "items": [
#                 {
#                     "subject": "member",
#                     "added_by": "testuser",
#                     "created_at": "2026-09-03T08:00:00Z",
#                 }
#             ]
#         },
#     )

#     response = test_client.get(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/collaborators",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     assert response.json()["items"][0]["subject"] == "member"
#     assert httpx_mock.get_requests()[0].headers["x-wegent-username"] == "testuser"


# def test_get_site_access_policy_forwards_collaborator_identity(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="GET",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/"
#             "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/access?target=inner"
#         ),
#         json=_access_policy(audience="custom", subjects=["member"]),
#     )

#     response = test_client.get(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/access",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 200
#     assert response.json()["audience"] == "custom"
#     assert response.json()["subjects"] == ["member"]
#     assert httpx_mock.get_requests()[0].headers["x-wegent-username"] == "testuser"


@pytest.mark.usefixtures("python_reference_routes")
def test_update_site_access_policy_forwards_idempotency_and_normalized_subjects(
    test_client: TestClient,
    test_token: str,
    monkeypatch: pytest.MonkeyPatch,
    httpx_mock: HTTPXMock,
) -> None:
    monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
    httpx_mock.add_response(
        method="PUT",
        url=(
            f"{SITES_API_BASE_URL}/api/v1/projects/"
            "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/access"
        ),
        json=_access_policy(
            audience="custom",
            subjects=["member-a", "member-b"],
            revision_number=3,
        ),
    )

    response = test_client.put(
        "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/access",
        json={"audience": "custom", "subjects": ["member-b", "member-a"]},
        headers={
            **_authorization(test_token),
            "Idempotency-Key": "site-access-12345678",
            "X-Request-ID": "req-site-access",
        },
    )

    assert response.status_code == 200
    assert response.json()["revision_number"] == 3
    request = httpx_mock.get_requests()[0]
    assert request.headers["x-wegent-username"] == "testuser"
    assert request.headers["idempotency-key"] == "site-access-12345678"
    assert request.headers["x-request-id"] == "req-site-access"
    assert _json_body(request) == {
        "username": "testuser",
        "target": "inner",
        "audience": "custom",
        "subjects": "member-a,member-b",
    }


@pytest.mark.usefixtures("python_reference_routes")
def test_update_site_access_policy_requires_each_subject_to_be_a_single_account(
    test_client: TestClient,
    test_token: str,
    monkeypatch: pytest.MonkeyPatch,
    httpx_mock: HTTPXMock,
) -> None:
    monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
    response = test_client.put(
        "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/access",
        json={"audience": "custom", "subjects": ["member-a,member-b"]},
        headers={
            **_authorization(test_token),
            "Idempotency-Key": "site-access-12345678",
        },
    )

    assert response.status_code == 422
    assert httpx_mock.get_requests() == []


@pytest.mark.usefixtures("python_reference_routes")
def test_update_site_access_policy_saves_departments_without_personal_grants(
    test_client: TestClient,
    test_token: str,
    monkeypatch: pytest.MonkeyPatch,
    httpx_mock: HTTPXMock,
) -> None:
    monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
    project_id = "prj_01K0A0BCDEFGHJKMNPQRSTVWXY"
    httpx_mock.add_response(
        method="PUT",
        url=f"{SITES_API_BASE_URL}/api/v1/projects/{project_id}/access",
        json=_access_policy(
            audience="custom",
            department_sharing=True,
            department_ids=["7"],
            department_names={"7": "Engineering"},
            revision_number=3,
        ),
    )

    response = test_client.put(
        f"/api/sites/{project_id}/access",
        json={
            "audience": "custom",
            "department_ids": ["7"],
            "expected_revision_number": 2,
        },
        headers={
            **_authorization(test_token),
            "Idempotency-Key": "site-access-12345678",
        },
    )

    assert response.status_code == 200
    assert response.json()["department_names"] == {"7": "Engineering"}
    request = httpx_mock.get_requests()[0]
    assert request.headers["x-site-access-policy-version"] == "2"
    assert _json_body(request) == {
        "username": "testuser",
        "target": "inner",
        "audience": "custom",
        "department_ids": ["7"],
        "expected_revision_number": 2,
    }


# def test_add_site_collaborator_forwards_idempotency_and_request_identity(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="POST",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/"
#             "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/collaborators"
#         ),
#         json={
#             "subject": "member",
#             "added_by": "testuser",
#             "created_at": "2026-09-03T08:00:00Z",
#         },
#     )

#     response = test_client.post(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/collaborators",
#         json={"subject": " member "},
#         headers={
#             **_authorization(test_token),
#             "Idempotency-Key": "collaborator-add-12345678",
#             "X-Request-ID": "req-collaborator-add",
#         },
#     )

#     assert response.status_code == 201
#     request = httpx_mock.get_requests()[0]
#     assert request.headers["x-wegent-username"] == "testuser"
#     assert request.headers["idempotency-key"] == "collaborator-add-12345678"
#     assert request.headers["x-request-id"] == "req-collaborator-add"
#     assert _json_body(request) == {"subject": "member"}


# def test_remove_site_collaborator_encodes_subject_and_forwards_identity(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="DELETE",
#         url=(
#             f"{SITES_API_BASE_URL}/api/v1/projects/"
#             "prj_01K0A0BCDEFGHJKMNPQRSTVWXY/collaborators/member%2Btest"
#         ),
#         json={"deleted": True},
#     )

#     response = test_client.delete(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY/collaborators/member%2Btest",
#         headers={
#             **_authorization(test_token),
#             "X-Request-ID": "req-collaborator-remove",
#         },
#     )

#     assert response.status_code == 204
#     assert response.content == b""
#     request = httpx_mock.get_requests()[0]
#     assert request.headers["x-wegent-username"] == "testuser"
#     assert request.headers["x-request-id"] == "req-collaborator-remove"


# def test_delete_site_removes_owned_platform_project(
#     test_client: TestClient,
#     test_token: str,
#     monkeypatch: pytest.MonkeyPatch,
#     httpx_mock: HTTPXMock,
# ) -> None:
#     monkeypatch.setattr(settings, "SITES_API_BASE_URL", SITES_API_BASE_URL)
#     httpx_mock.add_response(
#         method="POST",
#         url=f"{SITES_API_BASE_URL}/api/v1/projects/del",
#         json={"deleted": True},
#     )

#     response = test_client.delete(
#         "/api/sites/prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#         headers=_authorization(test_token),
#     )

#     assert response.status_code == 204
#     assert response.content == b""
#     assert _json_body(httpx_mock.get_requests()[0]) == {
#         "username": "testuser",
#         "project_id": "prj_01K0A0BCDEFGHJKMNPQRSTVWXY",
#     }
