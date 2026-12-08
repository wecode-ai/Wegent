# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Public Wework device discovery and Responses cancellation schemas."""

from typing import Literal

from pydantic import BaseModel

from app.schemas.device import DeviceStatusEnum, DeviceType
from app.schemas.openapi_response import ResponseObject


class WeworkDevice(BaseModel):
    device_id: str
    name: str
    status: DeviceStatusEnum
    device_type: DeviceType = DeviceType.LOCAL
    is_default: bool = False


class WeworkDeviceList(BaseModel):
    object: Literal["list"] = "list"
    data: list[WeworkDevice]


class WeworkResponseObject(ResponseObject):
    conversation: dict[str, str]
    cancellation_requested: bool = False
    is_latest: bool = True


def is_wework_response_id(identifier: str | None) -> bool:
    # Native IDs encode a JSON array, whose base64url prefix is always "Wy".
    # Preserve legacy validation for every other resp_ value, including bad IDs.
    return isinstance(identifier, str) and identifier.startswith("resp_Wy")
