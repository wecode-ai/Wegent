"""Publication CLI preflight, durable results and deadlock handling."""

import hashlib
import importlib.util
import json
import sys
import zipfile
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.engine import Engine
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.models.plugin_marketplace import Plugin, PluginRelease
from app.services.official_plugin_publisher import OfficialPluginPublisher
from app.services.plugin_marketplace_service import PluginMarketplaceService
from app.services.plugin_package_storage import (
    PluginPackageStorageError,
    plugin_package_storage,
)


def _load_script() -> ModuleType:
    path = Path(__file__).resolve().parents[2] / "scripts/publish_official_plugin.py"
    spec = importlib.util.spec_from_file_location(
        "publish_official_plugin_script", path
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


SCRIPT = _load_script()


@pytest.fixture
def mysql_engine() -> Iterator[Engine]:
    engine = create_engine("mysql+pymysql://unused@127.0.0.1/unused")
    try:
        yield engine
    finally:
        engine.dispose()


def _operational_error(code: int, message: str) -> OperationalError:
    return OperationalError("INSERT INTO plugins", {}, Exception(code, message))


def _args() -> SimpleNamespace:
    return SimpleNamespace(
        slug="desktop-e2e",
        listing_type="plugin",
        visibility="workspace",
        featured_rank=None,
        created_by_user_id=1,
    )


class _Publisher:
    def __init__(self, failures: list[OperationalError]) -> None:
        self.failures = list(failures)
        self.calls = 0

    def publish_package(self, db, **kwargs):
        assert not db.in_transaction()
        assert (
            db.get_bind().get_execution_options()["isolation_level"] == "READ COMMITTED"
        )
        self.calls += 1
        if self.failures:
            raise self.failures.pop(0)
        release = SimpleNamespace(plugin_id=7, id=8, storage_key="plugins/desktop-e2e")
        return SimpleNamespace(release=release, created=True)


def _install(
    monkeypatch: pytest.MonkeyPatch, publisher: _Publisher, engine: Engine
) -> list[float]:
    sleeps: list[float] = []
    monkeypatch.setattr(SCRIPT, "official_plugin_publisher", publisher)
    monkeypatch.setattr(SCRIPT, "SessionLocal", lambda: Session(engine))
    monkeypatch.setattr(SCRIPT.time, "sleep", sleeps.append)
    return sleeps


def test_publish_release_retries_mysql_deadlock(monkeypatch, mysql_engine):
    publisher = _Publisher([_operational_error(1213, "Deadlock found")])
    sleeps = _install(monkeypatch, publisher, mysql_engine)

    result = SCRIPT.publish_release(object(), _args(), {"publisher": "ci"})

    assert publisher.calls == 2
    assert result.release.plugin_id == 7
    assert sleeps == [0.2]


def test_publish_release_stops_after_retry_budget(monkeypatch, mysql_engine):
    failures = [_operational_error(1213, "Deadlock found") for _ in range(3)]
    publisher = _Publisher(failures)
    _install(monkeypatch, publisher, mysql_engine)

    with pytest.raises(OperationalError):
        SCRIPT.publish_release(object(), _args(), {"publisher": "ci"})

    assert publisher.calls == 3


def test_publish_release_propagates_other_operational_errors(monkeypatch, mysql_engine):
    publisher = _Publisher([_operational_error(1205, "Lock wait timeout")])
    _install(monkeypatch, publisher, mysql_engine)

    with pytest.raises(OperationalError):
        SCRIPT.publish_release(object(), _args(), {"publisher": "ci"})

    assert publisher.calls == 1


@pytest.mark.parametrize("prebuilt", [False, True])
def test_publisher_configures_mysql_before_catalog_access(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    prebuilt: bool,
) -> None:
    engine = create_engine("mysql+pymysql://unused@127.0.0.1/unused")
    db = Session(engine)
    built = SimpleNamespace(
        name="fixture",
        version="1.0.0",
        package=b"fixture",
        sha256=hashlib.sha256(b"fixture").hexdigest(),
        size_bytes=7,
        scan_report={},
    )
    publisher = Mock()
    publisher.build_package.return_value = built
    publisher.load_archive.return_value = built

    def publish(session: Session, **kwargs: Any) -> SimpleNamespace:
        assert session is db
        assert not session.in_transaction()
        assert session.get_bind().get_execution_options()["isolation_level"] == (
            "READ COMMITTED"
        )
        assert kwargs["built"].package == built.package
        assert kwargs["built"].sha256 == built.sha256
        return SimpleNamespace(
            release=SimpleNamespace(plugin_id=1, id=2, storage_key="fixture.zip"),
            created=True,
        )

    publisher.publish_package.side_effect = publish
    monkeypatch.setattr(SCRIPT, "SessionLocal", lambda: db)
    monkeypatch.setattr(SCRIPT, "official_plugin_publisher", publisher)
    monkeypatch.setattr(
        "sys.argv",
        ["publish_official_plugin.py", str(tmp_path)]
        + (["--prebuilt", "--sha256", built.sha256] if prebuilt else []),
    )
    try:
        assert SCRIPT.main() == 0
        assert json.loads(capsys.readouterr().out)["releaseId"] == 2
        publisher.publish_package.assert_called_once()
    finally:
        db.close()
        engine.dispose()


def _source(root: Path, name: str, version: str = "1.0.0") -> Path:
    manifest = root / ".codex-plugin" / "plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"name": name, "version": version}), encoding="utf8")
    skill = root / "skills" / "review" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text(
        "---\nname: review\ndescription: Review changes\n---\n", encoding="utf8"
    )
    return root


def _archive(root: Path, name: str, version: str = "1.0.0") -> tuple[Path, str]:
    source = _source(root, name, version)
    built = OfficialPluginPublisher().build_package(source)
    archive = root.with_suffix(".zip")
    archive.write_bytes(built.package)
    return archive, built.sha256


def _catalog(monkeypatch, test_db, *, fail_after=None) -> dict[str, bytes]:
    stored: dict[str, bytes] = {}

    def put(key: str, package: bytes) -> bool:
        if fail_after is not None and len(stored) >= fail_after:
            raise PluginPackageStorageError("Object storage unavailable")
        stored[key] = package
        return True

    monkeypatch.setattr(plugin_package_storage, "put_immutable", put)
    monkeypatch.setattr(plugin_package_storage, "get", stored.__getitem__)
    monkeypatch.setattr(
        plugin_package_storage, "delete", lambda key: stored.pop(key, None)
    )
    monkeypatch.setattr(
        SCRIPT,
        "SessionLocal",
        lambda: Session(
            bind=test_db.get_bind(), join_transaction_mode="create_savepoint"
        ),
    )
    monkeypatch.setattr(
        SCRIPT,
        "official_plugin_publisher",
        OfficialPluginPublisher(marketplace_service=PluginMarketplaceService()),
    )
    return stored


@pytest.mark.parametrize(
    "invalid", ["checksum", "source", "slug", "archive", "immutable", "descending"]
)
def test_batch_rejects_bad_later_input_before_catalog_or_object_writes(
    monkeypatch, tmp_path, test_db, invalid
):
    stored = _catalog(monkeypatch, test_db)
    first, digest = _archive(tmp_path / "first", "first")
    second, _ = _archive(tmp_path / "second", "second")
    argv = [str(first), str(second), "--prebuilt", "--sha256", digest]
    expected_error = ValueError
    if invalid == "source":
        argv = [str(tmp_path / "first"), str(tmp_path / "missing")]
    elif invalid == "slug":
        argv = [str(tmp_path / "first"), str(tmp_path / "second"), "--slug", "first"]
        expected_error = HTTPException
    elif invalid == "archive":
        second.write_bytes(b"invalid zip")
        argv += ["--sha256", hashlib.sha256(second.read_bytes()).hexdigest()]
        expected_error = (ValueError, zipfile.BadZipFile)
    elif invalid in {"immutable", "descending"}:
        name = "first" if invalid == "immutable" else "same-plugin"
        version = "1.0.0" if invalid == "immutable" else "2.0.0"
        initial = _source(tmp_path / "initial", name, version)
        later = _source(tmp_path / "later", name)
        if invalid == "immutable":
            (later / "skills" / "review" / "SKILL.md").write_text(
                "---\nname: review\ndescription: Different release content\n---\n",
                encoding="utf8",
            )
        argv = [str(initial), str(later)]
        expected_error = HTTPException
    monkeypatch.setattr(sys, "argv", ["publish_official_plugin.py", *argv])

    with pytest.raises(expected_error):
        SCRIPT.main()

    assert test_db.query(Plugin).count() == 0
    assert test_db.query(PluginRelease).count() == 0
    assert stored == {}


@pytest.mark.parametrize("same_archive", [False, True])
def test_prebuilt_batch_checks_each_digest_and_preserves_version_publication(
    monkeypatch, tmp_path, test_db, capsys, same_archive
):
    stored = _catalog(monkeypatch, test_db)
    first, digest = _archive(tmp_path / "first", "same-plugin")
    second, second_digest = (
        (first, digest)
        if same_archive
        else _archive(tmp_path / "second", "same-plugin", "1.1.0")
    )
    argv = [str(first), str(second), "--prebuilt", "--sha256", digest]
    if not same_archive:
        argv += ["--sha256", second_digest]
    argv += ["--slug", "same-plugin"]
    monkeypatch.setattr(sys, "argv", ["publish_official_plugin.py", *argv])

    assert SCRIPT.main() == 0

    output = json.loads(capsys.readouterr().out)
    assert [item["sha256"] for item in output] == [digest, second_digest]
    assert [item["created"] for item in output] == [True, not same_archive]
    assert output[0]["pluginId"] == output[1]["pluginId"]
    assert test_db.query(PluginRelease).count() == (1 if same_archive else 2)
    assert stored[output[0]["storageKey"]] == first.read_bytes()
    assert stored[output[1]["storageKey"]] == second.read_bytes()


def test_later_storage_failure_preserves_committed_output_and_error(
    monkeypatch, tmp_path, test_db, capsys
):
    stored = _catalog(monkeypatch, test_db, fail_after=1)
    first = _source(tmp_path / "first", "first")
    second = _source(tmp_path / "second", "second")
    monkeypatch.setattr(
        sys, "argv", ["publish_official_plugin.py", str(first), str(second)]
    )

    with pytest.raises(PluginPackageStorageError, match="storage unavailable"):
        SCRIPT.main()

    output = json.loads(capsys.readouterr().out)
    assert len(output) == 1
    assert output[0]["name"] == "first"
    assert test_db.query(PluginRelease).count() == 1
    assert stored[output[0]["storageKey"]]
