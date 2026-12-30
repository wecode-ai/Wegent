# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Group roles and levels used by knowledge permissions."""


from enum import Enum

from app.schemas.base_role import BaseRole

GroupRole = BaseRole


class GroupLevel(str, Enum):
    """Group level types"""

    group = "group"
    organization = "organization"
