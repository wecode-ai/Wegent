# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Temporarily unpublish the DingTalk Docs connector in the isolated E2E catalog."""

import os
import sys

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

PUBLISHED = "system"
UNPUBLISHED = "e2e-provider-native-unpublished"


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if (
        url.get_backend_name() != "mysql"
        or url.database != "wegent_test"
        or url.host not in {"mysql", "localhost", "127.0.0.1", "::1"}
    ):
        raise RuntimeError("Connector fixture requires the isolated MySQL E2E database")
    target = {"hide": UNPUBLISHED, "restore": PUBLISHED}[sys.argv[1]]
    engine = create_engine(url)
    with engine.begin() as connection:
        rows = connection.execute(
            text(
                "SELECT id, namespace FROM kinds "
                "WHERE kind = 'ConnectorApp' AND name = 'dingtalk_docs' AND user_id = 0 "
                "AND namespace IN (:published, :unpublished) FOR UPDATE"
            ),
            {"published": PUBLISHED, "unpublished": UNPUBLISHED},
        ).all()
        if len(rows) != 1:
            raise RuntimeError("Expected exactly one DingTalk Docs E2E connector")
        row_id, namespace = rows[0]
        if namespace != target:
            connection.execute(
                text("UPDATE kinds SET namespace = :target WHERE id = :id"),
                {"target": target, "id": row_id},
            )


if __name__ == "__main__":
    main()
