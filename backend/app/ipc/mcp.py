# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from pydantic import BaseModel, StrictBool
from sqlalchemy.orm import Session

from app.ipc.client import post, socket_path


class Configuration(BaseModel):
    configured: dict[str, StrictBool]


def configured_services(
    db: Session, user_id: int, provider_id: str, service_ids: list[str]
) -> dict[str, bool]:
    if not service_ids:
        return {}
    # The Rust reader sees committed state. Never flush or publish this
    # session's pending changes to obtain a permission or configuration flag.
    data = post(
        socket_path(),
        "/uds/mcp/configured",
        {"user_id": user_id, "provider_id": provider_id, "service_ids": service_ids},
    )
    return Configuration.model_validate_json(data).configured


class ConnectorStatus(BaseModel):
    usable: StrictBool
    tool_allowlist: list[str]

    def missing_tools(self, *tools: str) -> tuple[str, ...]:
        if not self.tool_allowlist:
            return ()
        return tuple(tool for tool in tools if tool not in self.tool_allowlist)

    def is_configured(self, *tools: str) -> bool:
        return self.usable and not self.missing_tools(*tools)


class ConnectorReply(BaseModel):
    connectors: dict[str, ConnectorStatus | None]


def connector_statuses(
    db: Session, user_id: int, slugs: list[str]
) -> dict[str, ConnectorStatus | None]:
    data = post(
        socket_path(), "/uds/mcp/connectors", {"user_id": user_id, "slugs": slugs}
    )
    result = ConnectorReply.model_validate_json(data).connectors
    if set(result) != set(slugs):
        raise ValueError("Incomplete connector response")
    return result
