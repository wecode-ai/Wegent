"""SQL access for historical snapshots and reserved IDs in disposable desktop runs."""

import os

from sqlalchemy import create_engine
from sqlalchemy.engine import make_url


def fixture_engine():
    url = make_url(os.environ["DATABASE_URL"])
    if url.host != "127.0.0.1" or not (url.database or "").startswith("wework_e2e_"):
        raise ValueError("Desktop fixtures require isolated E2E MySQL")
    return create_engine(url)
