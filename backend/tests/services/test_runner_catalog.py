# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import pytest
from fastapi import HTTPException

from tests.utils.devices import create_app_device


@pytest.mark.asyncio
async def test_environment_catalog_can_target_one_device(
    test_db, test_user, monkeypatch
):
    from app.services import runner_catalog

    first = create_app_device(test_db, user_id=test_user.id)
    second = create_app_device(test_db, user_id=test_user.id)
    monkeypatch.setattr(
        runner_catalog,
        "visible_environment_ids",
        lambda db, user_id, project_id: {first.id, second.id},
    )

    async def statuses(devices):
        return {device.id: "offline" for device in devices}

    monkeypatch.setattr(
        runner_catalog,
        "execution_environment_statuses",
        statuses,
    )

    rows = await runner_catalog.environment_catalog(
        test_db,
        test_user.id,
        None,
        str(second.id),
    )

    assert [row["id"] for row in rows] == [str(second.id)]


@pytest.mark.asyncio
async def test_environment_catalog_rejects_an_unavailable_device(
    test_db, test_user, monkeypatch
):
    from app.services import runner_catalog

    monkeypatch.setattr(
        runner_catalog,
        "visible_environment_ids",
        lambda db, user_id, project_id: set(),
    )

    with pytest.raises(HTTPException) as error:
        await runner_catalog.environment_catalog(
            test_db,
            test_user.id,
            None,
            "missing-device",
        )

    assert error.value.status_code == 404
