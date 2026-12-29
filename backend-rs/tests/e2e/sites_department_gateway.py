# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise Sites access policy, department discovery and membership on the hybrid API.

Only the external Sites upstream is served by a local protocol stub. The Rust
hybrid gateway, authentication, validation and forwarding all run through
product code.
"""

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from uuid import uuid4

import httpx

from app.core.config import settings
from app.core.security import create_access_token
from app.db.session import SessionLocal
from app.models.namespace import Namespace
from app.models.resource_member import ResourceMember
from app.models.user import User


def check(response: httpx.Response, expected: int = 200) -> Any:
    assert response.status_code == expected, (
        response.request.method,
        response.request.url.path,
        response.status_code,
        expected,
    )
    return response.json() if expected == 200 else None


def user_headers(name: str) -> dict[str, str]:
    return {"Authorization": "Bearer " + create_access_token({"sub": name}, 5)}


def verify_hybrid_gateway() -> None:
    state = dict(
        line.split("=", 1)
        for line in Path(os.environ["WEGENT_HYBRID_STATE_FILE"])
        .read_text()
        .splitlines()
    )
    for process in ("rust", "python"):
        os.kill(int(state[process]), 0)
    assert urlparse(os.environ["E2E_API_URL"]).port != int(
        state["python_port"]
    ), "E2E_API_URL must be served by the Rust hybrid gateway"


def assert_rust_api_log(method: str, path: str, status: int, request_id: str) -> None:
    log = Path(os.environ["E2E_RUST_API_LOG"])
    assert log.is_file(), "Rust gateway API log is required"
    needle = f"[API] {method} {path} {status} "
    deadline = time.monotonic() + 5
    while True:
        lines = log.read_text().splitlines()
        if any(needle in line and request_id in line for line in lines):
            return
        assert (
            time.monotonic() < deadline
        ), f"Rust gateway did not log {method} {path} {status} ({request_id})"
        time.sleep(0.05)


def assert_python_did_not_handle(request_id: str) -> None:
    log = Path(os.environ["E2E_PYTHON_LOG"])
    assert log.is_file(), "Python gateway log is required"
    assert (
        request_id not in log.read_text()
    ), f"Access request {request_id} reached the Python fallback"


class RecordingSitesServer:
    """Record Sites upstream calls and return scripted JSON responses."""

    def __init__(self, base_url: str) -> None:
        parsed = urlparse(base_url)
        host, port = parsed.hostname, parsed.port
        assert (
            parsed.scheme == "http" and host == "127.0.0.1" and port
        ), "SITES_API_BASE_URL must be a loopback HTTP endpoint"
        self._host = host
        self._port = port
        self._lock = threading.Lock()
        self._requests: list[dict[str, Any]] = []
        self._status = 200
        self._response: dict[str, Any] = {}
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> "RecordingSitesServer":
        self.start()
        return self

    def __exit__(self, *_args: object) -> None:
        self.stop()

    @property
    def requests(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._requests)

    def respond(self, status: int, payload: dict[str, Any]) -> None:
        with self._lock:
            self._status = status
            self._response = payload

    def _record(self, entry: dict[str, Any]) -> None:
        with self._lock:
            self._requests.append(entry)

    def _current_response(self) -> tuple[int, dict[str, Any]]:
        with self._lock:
            return self._status, self._response

    def start(self) -> None:
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, _format: str, *_args: Any) -> None:
                return

            def do_PUT(self) -> None:  # noqa: N802 - http.server API
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length)
                payload = json.loads(raw) if raw else {}
                owner._record(
                    {
                        "method": "PUT",
                        "path": self.path,
                        "headers": {
                            key.lower(): value for key, value in self.headers.items()
                        },
                        "body": payload,
                    }
                )
                status, response = owner._current_response()
                data = json.dumps(response).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self._httpd = ThreadingHTTPServer((self._host, self._port), Handler)
        self._httpd.daemon_threads = True
        self._thread = threading.Thread(
            target=self._httpd.serve_forever,
            name="sites-upstream-e2e",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._httpd = None
        self._thread = None


def seed(marker: str) -> tuple[list[str], list[int], list[int]]:
    names = [
        f"{marker}-{role}" for role in ("owner", "reader", "child", "outsider", "new")
    ]
    with SessionLocal() as db:
        users = [
            User(user_name=name, password_hash="!", is_active=True) for name in names
        ]
        db.add_all(users)
        db.flush()
        ids = [user.id for user in users]
        groups = [
            Namespace(name=name, display_name=name, owner_user_id=ids[0])
            for name in (
                marker,
                f"{marker}/child",
                f"{marker}/child/grandchild",
                f"{marker}-other",
            )
        ]
        # An unrelated department shares the label but not the namespace path.
        groups[3].display_name = groups[0].display_name
        db.add_all(groups)
        db.flush()
        departments = [group.id for group in groups]
        db.add_all(
            ResourceMember.create(
                resource_type="Namespace",
                resource_id=departments[group],
                entity_id=str(ids[user]),
                role="Owner" if user == 0 else "Reporter",
                status="approved",
            )
            for group, user in (
                (0, 0),
                (0, 1),
                (1, 0),
                (1, 2),
                (2, 0),
                (2, 2),
                (3, 0),
                (3, 3),
            )
        )
        db.add(
            ResourceMember.create(
                resource_type="Namespace",
                resource_id=departments[0],
                entity_type="namespace",
                entity_id=str(departments[3]),
                role="Reporter",
                status="approved",
            )
        )
        db.commit()
    return names, ids, departments


def verify_search(
    client: httpx.Client, marker: str, names: list[str], ids: list[int]
) -> None:
    owner = user_headers(names[0])
    groups = check(
        client.get(
            "/api/groups/search",
            headers=owner,
            params={
                "q": marker,
                "limit": 20,
                "include_organization": "true",
                "include_member_counts": "false",
            },
        )
    )
    assert {item["id"] for item in groups["items"]} == set(ids)
    assert all(item["member_count"] == 0 for item in groups["items"])
    assert {
        item["id"]: item["name"]
        for item in groups["items"]
        if item["display_name"] == marker
    } == {ids[0]: marker, ids[3]: f"{marker}-other"}


def department(identifier: str) -> dict[str, str]:
    return {
        "entity_type": "namespace",
        "entity_id": identifier,
        "display_name": "Engineering" if identifier == "10" else "Design",
    }


def verify_membership(
    client: httpx.Client,
    marker: str,
    names: list[str],
    users: list[int],
    ids: list[int],
) -> None:
    path = "/api/internal/sites/department-membership"
    headers = {"Authorization": "Bearer " + os.environ["SITES_DIRECTORY_TOKEN"]}
    parent, child, grandchild, _ = map(str, ids)

    def lookup(
        name: str, departments: list[str], purpose: str = "visit"
    ) -> dict[str, str]:
        result = check(
            client.post(
                path,
                headers=headers,
                json={
                    "username": name,
                    "department_targets": [department(i) for i in departments],
                    "purpose": purpose,
                },
            )
        )

        assert all(t["entity_type"] == "namespace" for t in result)
        return {t["entity_id"]: t["display_name"] for t in result}

    def legacy_lookup(
        name: str, departments: list[str], purpose: str = "visit"
    ) -> dict[str, str]:
        result = check(
            client.post(
                path,
                headers=headers,
                json={
                    "username": name,
                    "department_ids": departments,
                    "purpose": purpose,
                },
            )
        )
        assert isinstance(result, dict)
        assert all(
            isinstance(key, str) and isinstance(value, str) and value
            for key, value in result.items()
        )
        return result

    request = {
        "username": names[0],
        "department_targets": [department(parent)],
        "purpose": "select",
    }
    check(client.post(path, json=request), 401)
    assert lookup(names[0], [parent, child], "select") == {
        parent: marker,
        child: f"{marker}/child",
    }
    assert lookup(names[1], [parent, child], "select") == {parent: marker}
    assert lookup(names[2], [parent, child], "select") == {child: f"{marker}/child"}
    assert lookup(names[3], [parent], "select") == {}
    assert legacy_lookup(names[0], [parent, child], "select") == {
        parent: marker,
        child: f"{marker}/child",
    }
    assert legacy_lookup(names[1], [parent, child], "select") == {parent: marker}
    assert legacy_lookup(names[3], [parent], "select") == {}
    assert legacy_lookup(names[1], [parent, child]) == {parent: marker}
    assert legacy_lookup(names[2], [parent]) == {parent: marker}
    assert legacy_lookup(names[3], [parent]) == {}
    mixed = client.post(
        path,
        headers=headers,
        json={
            "username": names[0],
            "department_ids": [parent],
            "department_targets": [department(parent)],
            "purpose": "visit",
        },
    )
    assert mixed.status_code == 400, mixed.text
    assert lookup(names[1], [parent, child]) == {parent: marker}
    assert lookup(names[2], [parent]) == {parent: marker}
    assert lookup(names[2], [child]) == {child: f"{marker}/child"}
    # Public plugin shares use direct memberships in the granted subtree.
    assert lookup(names[3], [parent]) == {}
    assert lookup(names[4], [parent]) == {}

    with SessionLocal() as db:
        db.query(ResourceMember).filter_by(
            resource_type="Namespace",
            resource_id=ids[0],
            entity_type="user",
            entity_id=str(users[1]),
        ).one().status = "rejected"
        db.add(
            ResourceMember.create(
                resource_type="Namespace",
                resource_id=ids[2],
                entity_id=str(users[4]),
                role="Reporter",
                status="approved",
            )
        )
        db.commit()
    assert lookup(names[1], [parent, child]) == {}
    assert lookup(names[1], [parent], "select") == {}
    matched = lookup(names[4], [parent, child, grandchild])
    assert matched in (
        {parent: marker},
        {child: f"{marker}/child"},
        {grandchild: f"{marker}/child/grandchild"},
    )
    assert lookup(names[4], [child]) == {child: f"{marker}/child"}
    assert lookup(names[4], [grandchild]) == {grandchild: f"{marker}/child/grandchild"}
    with SessionLocal() as db:
        db.query(Namespace).filter_by(id=ids[2]).update({"is_active": False})
        db.commit()
    assert lookup(names[4], [parent, child, grandchild]) == {}


def access_request(
    client: httpx.Client,
    siteid: str,
    owner: str,
    *,
    request_id: str,
    key: str,
    payload: dict[str, Any],
) -> httpx.Response:
    return client.put(
        f"/api/sites/{siteid}/access",
        headers={
            **user_headers(owner),
            "Idempotency-Key": key,
            "X-Request-ID": request_id,
        },
        json=payload,
    )


def assert_forwarded_access(
    forwarded: dict[str, Any],
    siteid: str,
    owner: str,
    key: str,
    request_id: str,
) -> None:
    assert forwarded["path"] == f"/api/v1/projects/{siteid}/access"
    headers = forwarded["headers"]
    assert headers["x-wegent-username"] == owner
    assert headers["idempotency-key"] == key
    assert headers["x-request-id"] == request_id
    assert headers["x-site-access-policy-version"] == "3"


def verify_access_success(
    client: httpx.Client, siteid: str, owner: str, server: RecordingSitesServer
) -> None:
    policy = {
        "id": f"{siteid}-policy",
        "project_id": siteid,
        "target": "inner",
        "audience": "custom",
        "subjects": [f"{siteid}-child", f"{siteid}-reader"],
        "department_targets": [department("10"), department("7")],
        "department_sharing": True,
        "revision_number": 3,
        "created_by": owner,
        "created_at": "2025-02-03T04:05:06Z",
    }
    server.respond(200, policy)
    request_id = f"access-success-{uuid4().hex[:8]}"
    key = f"site-access-{uuid4().hex[:12]}"
    response = access_request(
        client,
        siteid,
        owner,
        request_id=request_id,
        key=key,
        payload={
            "audience": "custom",
            "subjects": [f" {siteid}-reader ", f"{siteid}-child"],
            "department_targets": [department("7"), department("10")],
            "expected_revision_number": 2,
        },
    )
    assert response.status_code == 200, response.text
    assert response.json() == policy
    assert response.headers.get("x-request-id") == request_id
    assert_forwarded_access(server.requests[-1], siteid, owner, key, request_id)
    assert server.requests[-1]["body"] == {
        "username": owner,
        "target": "inner",
        "audience": "custom",
        "subjects": f"{siteid}-child,{siteid}-reader",
        "department_targets": [department("10"), department("7")],
        "expected_revision_number": 2,
    }
    assert_rust_api_log("PUT", f"/api/sites/{siteid}/access", 200, request_id)
    assert_python_did_not_handle(request_id)


def verify_access_validation(
    client: httpx.Client, siteid: str, owner: str, server: RecordingSitesServer
) -> None:
    before = len(server.requests)
    request_id = f"access-invalid-{uuid4().hex[:8]}"
    response = access_request(
        client,
        siteid,
        owner,
        request_id=request_id,
        key=f"site-access-{uuid4().hex[:12]}",
        payload={"audience": "custom"},
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["error_code"] == 422
    assert body["errors"][0]["loc"] == ["body"]
    assert body["errors"][0]["type"] == "value_error"
    for grants in (
        {"subjects": [f"{siteid}-missing"]},
        {
            "department_targets": [
                {**department("7"), "entity_type": "org_department"}
            ],
            "expected_revision_number": 2,
        },
    ):
        rejected = access_request(
            client,
            siteid,
            owner,
            request_id=f"invalid-grant-{uuid4().hex[:8]}",
            key=f"site-access-{uuid4().hex[:12]}",
            payload={"audience": "custom", **grants},
        )
        assert rejected.status_code == 400, rejected.text
    assert len(server.requests) == before, "Invalid access updates must not reach Sites"
    assert_rust_api_log("PUT", f"/api/sites/{siteid}/access", 422, request_id)
    assert_python_did_not_handle(request_id)


def verify_access_passthrough(
    client: httpx.Client, siteid: str, owner: str, server: RecordingSitesServer
) -> None:
    for status, detail in (
        (409, {"code": "revision_conflict", "message": "revision changed"}),
        (403, {"code": "forbidden", "message": "owner required"}),
        (404, {"code": "project_not_found", "message": "project missing"}),
    ):
        server.respond(status, {"detail": detail})
        before = len(server.requests)
        request_id = f"access-{status}-{uuid4().hex[:8]}"
        key = f"site-access-{uuid4().hex[:12]}"
        response = access_request(
            client,
            siteid,
            owner,
            request_id=request_id,
            key=key,
            payload={
                "audience": "custom",
                "department_targets": [department("7"), department("10")],
                "expected_revision_number": 2,
            },
        )
        assert response.status_code == status, response.text
        assert response.json() == {"detail": detail}
        assert len(server.requests) == before + 1
        forwarded = server.requests[-1]
        assert_forwarded_access(forwarded, siteid, owner, key, request_id)
        assert forwarded["body"] == {
            "username": owner,
            "target": "inner",
            "audience": "custom",
            "department_targets": [department("10"), department("7")],
            "expected_revision_number": 2,
        }
        assert_rust_api_log("PUT", f"/api/sites/{siteid}/access", status, request_id)
        assert_python_did_not_handle(request_id)


def verify_access_auth(
    client: httpx.Client, siteid: str, owner: str, server: RecordingSitesServer
) -> None:
    before = len(server.requests)
    anonymous_id = f"access-anon-{uuid4().hex[:8]}"
    response = client.put(
        f"/api/sites/{siteid}/access",
        headers={
            "Idempotency-Key": f"site-access-{uuid4().hex[:12]}",
            "X-Request-ID": anonymous_id,
        },
        json={"audience": "all"},
    )
    assert response.status_code == 401, response.text
    assert response.json() == {"detail": "Not authenticated"}
    assert_python_did_not_handle(anonymous_id)
    invalid_id = f"access-invalid-{uuid4().hex[:8]}"
    response = client.put(
        f"/api/sites/{siteid}/access",
        headers={
            "Authorization": "Bearer invalid-access-token",
            "Idempotency-Key": f"site-access-{uuid4().hex[:12]}",
            "X-Request-ID": invalid_id,
        },
        json={"audience": "all"},
    )
    assert response.status_code == 401, response.text
    assert response.json() == {"detail": "Could not validate credentials"}
    assert_python_did_not_handle(invalid_id)
    assert (
        len(server.requests) == before
    ), "Unauthenticated updates must not reach Sites"


def verify_access_policy(client: httpx.Client, marker: str, owner: str) -> None:
    with RecordingSitesServer(os.environ["SITES_API_BASE_URL"]) as server:
        verify_access_success(client, marker, owner, server)
        verify_access_validation(client, marker, owner, server)
        verify_access_passthrough(client, marker, owner, server)
        verify_access_auth(client, marker, owner, server)


def main() -> None:
    verify_hybrid_gateway()
    assert settings.DATABASE_URL.startswith("mysql"), "Real MySQL is required"
    marker = f"sites-department-e2e-{uuid4().hex[:12]}"
    names, users, departments = seed(marker)
    try:
        with httpx.Client(
            base_url=os.environ["E2E_API_URL"], timeout=5, trust_env=False
        ) as client:
            verify_search(client, marker, names, departments)
            verify_membership(client, marker, names, users, departments)
            verify_access_policy(client, marker, names[0])
    finally:
        with SessionLocal() as db:
            db.query(ResourceMember).filter(
                ResourceMember.resource_type == "Namespace",
                ResourceMember.resource_id.in_(departments),
            ).delete()
            db.query(Namespace).filter(Namespace.id.in_(departments)).delete()
            db.query(User).filter(User.id.in_(users)).delete()
            db.commit()
    print("Sites department search, live membership and access policy passed")


if __name__ == "__main__":
    main()
