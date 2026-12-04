# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Apply the guarded SQL assets shared by Rust and Python migrations."""

import json
from pathlib import Path
from typing import Literal

from sqlalchemy.engine import Connection


def apply_mysql_migration_steps(
    bind: Connection,
    source: str,
    revision: str,
    direction: Literal["upgrade", "downgrade"],
) -> None:
    asset = Path(source).resolve().parents[2] / "revisions" / f"{revision}.json"
    for step in json.loads(asset.read_text(encoding="utf-8"))[direction]:
        when = step.get("when")
        if when is not None:
            nonzero = bool(bind.exec_driver_sql(when["query"]).scalar_one())
            if nonzero != when["nonzero"]:
                continue
        for statement in step["sql"]:
            bind.exec_driver_sql(statement)
