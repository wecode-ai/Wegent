# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Group membership operation failures."""


from pydantic import BaseModel


class BatchFailedItem(BaseModel):
    """Single batch operation failure item."""

    entity_id: str
    entity_type: str
    error: str
