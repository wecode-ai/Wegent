# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Snapshot existing dynamic OAuth clients before enabling mixed-version refresh."""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.db.session import SessionLocal  # noqa: E402
from app.services.connector_apps import connector_app_service  # noqa: E402
from app.services.connector_oauth_registrations import (  # noqa: E402
    freeze_legacy_client,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--redirect-uri", required=True)
    parser.add_argument("slugs", nargs="+")
    args = parser.parse_args()
    failed = False
    for slug in dict.fromkeys(args.slugs):
        with SessionLocal() as db:
            app = connector_app_service.get_app_by_slug(db, slug)
            client = freeze_legacy_client(db, app, args.redirect_uri) if app else None
        if client is None:
            failed = True
            print(f"{slug}: no matching legacy OAuth client", file=sys.stderr)
        else:
            print(f"{slug}: registration {client['registration_id']}")
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
