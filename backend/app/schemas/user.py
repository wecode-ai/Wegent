# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""User identity extracted from a token."""


from typing import Optional

from pydantic import (
    BaseModel,
)


class TokenData(BaseModel):
    """Token data model"""

    username: Optional[str] = None
