"""Install the real assignment migration in MySQL fixtures using bare metadata."""

from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy.engine import Engine


def install_assignment_history_migration(engine: Engine) -> None:
    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    migration = ScriptDirectory.from_config(config).get_revision("e2bc368ac419")
    with engine.begin() as connection:
        migration.module.install_mysql_assignment_history_index(connection)
