# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise department discovery and live membership on the hybrid API."""

import os
from typing import Any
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
    def user_headers(name: str) -> dict[str, str]:
        return {"Authorization": "Bearer " + create_access_token({"sub": name}, 5)}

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
        return check(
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

    request = {"username": names[0], "department_ids": [parent], "purpose": "select"}
    check(client.post(path, json=request), 401)
    assert lookup(names[0], [parent, child], "select") == {
        parent: marker,
        child: f"{marker}/child",
    }
    assert lookup(names[1], [parent, child], "select") == {parent: marker}
    assert lookup(names[2], [parent, child], "select") == {child: f"{marker}/child"}
    assert lookup(names[3], [parent], "select") == {}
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


def main() -> None:
    assert settings.DATABASE_URL.startswith("mysql"), "Real MySQL is required"
    marker = f"sites-department-e2e-{uuid4().hex[:12]}"
    names, users, departments = seed(marker)
    try:
        with httpx.Client(
            base_url=os.environ["E2E_API_URL"], timeout=5, trust_env=False
        ) as client:
            verify_search(client, marker, names, departments)
            verify_membership(client, marker, names, users, departments)
    finally:
        with SessionLocal() as db:
            db.query(ResourceMember).filter(
                ResourceMember.resource_type == "Namespace",
                ResourceMember.resource_id.in_(departments),
            ).delete()
            db.query(Namespace).filter(Namespace.id.in_(departments)).delete()
            db.query(User).filter(User.id.in_(users)).delete()
            db.commit()
    print("Sites department search and live membership passed")


if __name__ == "__main__":
    main()
