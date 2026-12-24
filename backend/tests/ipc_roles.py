"""Simulate the private permissions service against the test database."""

import json
from collections import defaultdict


def _memberships(db, user_id, names):
    from app.models.namespace import Namespace
    from app.models.resource_member import ResourceMember
    from app.services.external_entity_resolver import get_entity_resolver

    query = (
        db.query(Namespace.name, ResourceMember)
        .join(ResourceMember, Namespace.id == ResourceMember.resource_id)
        .filter(
            Namespace.is_active.is_(True),
            ResourceMember.resource_type == "Namespace",
            ResourceMember.status == "approved",
        )
    )
    if names is not None:
        query = query.filter(Namespace.name.in_(names))
    by_kind = defaultdict(list)
    for name, member in query.all():
        by_kind[member.entity_type].append((name, member))
    for kind, entries in by_kind.items():
        if kind == "user":
            matched = {str(user_id)}
        else:
            resolver = get_entity_resolver(kind)
            if not resolver:
                continue
            matched = set(
                resolver.match_entity_bindings(
                    db, user_id, kind, sorted({m.entity_id for _, m in entries})
                )
            )
        for name, member in entries:
            if member.entity_id in matched:
                yield name, member.role, kind, member.entity_id


def permission_request(db, endpoint, payload):
    from app.schemas.base_role import get_highest_role
    from app.services.external_entity_resolver import (
        get_all_entity_types,
        get_entity_resolver,
    )

    if endpoint == "/uds/groups/roles":
        parts = payload["group_name"].split("/")
        names = ["/".join(parts[:i]) for i in range(1, len(parts) + 1)]
        rows = list(_memberships(db, payload["user_id"], names))

        def role(include_namespace):
            for group in reversed(names):
                grants = [
                    r
                    for name, r, kind, _ in rows
                    if name == group and (include_namespace or kind != "namespace")
                ]
                if grants:
                    return get_highest_role(grants)
            return None

        result = {"effective": role(True), "without_namespace": role(False)}
    elif endpoint == "/uds/groups/memberships":
        result = {
            "entries": list(
                _memberships(db, payload["scope"]["user_id"], payload["group_names"])
            ),
            "entity_types": get_all_entity_types(),
        }
    else:
        assert endpoint == "/uds/entities/matches"
        kind = payload["entity_type"]
        resolver = get_entity_resolver(kind)
        matched = resolver.match_entity_bindings(
            db, payload["scope"]["user_id"], kind, payload["entity_ids"]
        )
        result = {"matched": list(matched)}
    return json.dumps(result).encode()


def _configured_services(db, user_id, provider_id, service_ids):
    from app.models.user import User

    if not service_ids:
        return {}
    user = db.get(User, user_id)
    preferences = user.preferences if user else None
    if isinstance(preferences, str):
        preferences = json.loads(preferences or "{}")
    services = (
        (preferences or {}).get("mcps", {}).get(provider_id, {}).get("services", {})
    )
    return {
        key: bool(
            services.get(key, {}).get("enabled")
            and services[key].get("credentials", {}).get("url", "").strip()
        )
        for key in service_ids
    }


def _connector_statuses(db, user_id, slugs):
    from app.ipc.mcp import ConnectorStatus
    from app.models.kind import Kind

    statuses = dict.fromkeys(slugs)
    for row in (
        db.query(Kind)
        .filter_by(kind="ConnectorConnection", namespace="system", user_id=user_id)
        .filter(Kind.name.in_(slugs))
        .all()
    ):
        app = (
            db.query(Kind)
            .filter_by(
                kind="ConnectorApp",
                namespace="system",
                user_id=0,
                name=row.name,
                is_active=True,
            )
            .first()
        )
        spec = app.json["spec"] if app else {}
        grant = row.json["spec"]
        statuses[row.name] = ConnectorStatus(
            usable=bool(
                row.is_active
                and spec.get("enabled")
                and grant.get("status") == "connected"
                and grant.get("oauthRegistrationId")
            ),
            tool_allowlist=spec.get("toolAllowlist") or [],
        )
    return statuses


def install(monkeypatch):
    monkeypatch.setattr("app.ipc.mcp.connector_statuses", _connector_statuses)
    monkeypatch.setattr("app.ipc.model_lookup._lookup", _model_lookup)
    monkeypatch.setattr("app.ipc.teams.resolve_teams", _resolve_teams)
    monkeypatch.setattr("app.ipc.group_roles._request", permission_request)
    for service in ("dingtalk_doc_service", "dingtalk_wikispace_service"):
        monkeypatch.setattr(
            f"app.services.{service}.configured_services",
            _configured_services,
        )


def project_team(db, team):
    from app.ipc.teams import Bot, Team
    from app.models.kind import Kind

    spec = team.json.get("spec", {})
    members = {}
    for member in spec.get("members", []):
        role = member.get("role")
        if role not in {"reviewer", "writer"} or role in members:
            continue
        ref = member.get("botRef") or {}
        namespace = ref.get("namespace", "default")
        query = db.query(Kind).filter_by(
            kind="Bot",
            name=ref.get("name", ""),
            namespace=namespace,
            is_active=True,
        )
        if namespace == "default":
            query = query.filter(Kind.user_id.in_([team.user_id, 0])).order_by(
                Kind.user_id.desc()
            )
        bot = query.first()
        members[role] = Bot(id=bot.id, name=bot.name) if bot else None
    return Team(
        id=team.id,
        name=team.name,
        collaboration_model=spec.get("collaborationModel", ""),
        members=members,
    )


def _resolve_teams(db, user_id, keys):
    from app.models.kind import Kind

    result = {}
    for namespace, name in dict.fromkeys(keys):
        team = (
            db.query(Kind)
            .filter_by(kind="Team", namespace=namespace, name=name, is_active=True)
            .filter(Kind.user_id.in_([user_id, 0]))
            .order_by(Kind.user_id.desc())
            .first()
        )
        result[namespace, name] = project_team(db, team) if team else None
    return result


def _model_lookup(db, payload):
    from sqlalchemy import tuple_

    from app.ipc.model_lookup import Identity, Resources
    from app.models.kind import Kind
    from app.models.namespace import Namespace
    from app.models.resource_member import ResourceMember
    from shared.utils.model_category import resolve_model_category

    query = db.query(Kind).filter_by(kind="Model", is_active=True)
    if payload["scope"] == "owned":
        refs = [(r["name"], r["namespace"]) for r in payload["refs"]]
        rows = query.filter(
            Kind.user_id == payload["user_id"],
            tuple_(Kind.name, Kind.namespace).in_(refs),
        ).all()
    else:
        ns = payload["namespace"]
        named = query.filter(Kind.name == payload["name"])
        direct = named.filter(Kind.namespace == ns)
        if payload["scope"] == "group":
            rows = direct.limit(1).all()
        else:
            assert payload["scope"] == "retrieval"
            owner = payload["user_id"]
            entity = ("user", str(owner))
            if ns == "default":
                direct = direct.filter(Kind.user_id.in_([0, owner])).order_by(
                    Kind.user_id.desc()
                )
            else:
                ns_id = (
                    db.query(Namespace.id).filter_by(name=ns, is_active=True).scalar()
                )
                entity = ("namespace", str(ns_id))
            row = direct.order_by(Kind.id).first()
            if not row:
                row = (
                    named.join(ResourceMember, ResourceMember.resource_id == Kind.id)
                    .filter(
                        Kind.user_id != 0,
                        ResourceMember.resource_type == "Model",
                        ResourceMember.status == "approved",
                        ResourceMember.entity_type == entity[0],
                        ResourceMember.entity_id == entity[1],
                    )
                    .order_by(Kind.id)
                    .first()
                )
            return Resources(
                identities=[],
                name=row.name if row else None,
                category=resolve_model_category(row.json.get("spec")) if row else None,
            )
    return Resources(
        identities=[Identity.model_validate(row, from_attributes=True) for row in rows],
        category=None,
    )
