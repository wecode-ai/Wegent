# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Resolve Team access and execution member identities in one private request."""

from collections.abc import Iterable

from pydantic import BaseModel, TypeAdapter
from sqlalchemy.orm import Session

from app.ipc.client import post, socket_path

TeamKey = tuple[str, str]


class Bot(BaseModel):
    id: int
    name: str


class Team(BaseModel):
    id: int
    name: str
    collaboration_model: str
    members: dict[str, Bot | None]


def resolve_teams(
    db: Session, user_id: int, keys: Iterable[TeamKey]
) -> dict[TeamKey, Team | None]:
    refs = list(dict.fromkeys(keys))
    if not refs:
        return {}
    data = post(
        socket_path(),
        "/uds/teams/resolve",
        {
            "user_id": user_id,
            "teams": [{"namespace": ns, "name": name} for ns, name in refs],
        },
    )
    teams = TypeAdapter(list[Team | None]).validate_json(data)
    return dict(zip(refs, teams, strict=True))
