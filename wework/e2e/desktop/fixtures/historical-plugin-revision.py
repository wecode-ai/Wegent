"""Seed a historical same-version package revision in the isolated E2E store."""

import hashlib
import io
import json
import os
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import httpx
from fixture_db import fixture_engine
from sqlalchemy import text


def seed(release_id: int, source: Path) -> None:
    manifest = json.loads((source / ".codex-plugin/plugin.json").read_bytes())
    assert manifest["name"] == "recovery-primary"
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as archive:
        for path in sorted(source.rglob("*")):
            if path.is_symlink():
                raise ValueError("Unexpected link in fixture package")
            if path.is_file():
                entry = ZipInfo(path.relative_to(source).as_posix())
                entry.create_system = 3
                entry.external_attr = (
                    0o755 if path.stat().st_mode & 0o111 else 0o644
                ) << 16
                archive.writestr(
                    entry,
                    path.read_bytes(),
                    compress_type=ZIP_DEFLATED,
                    compresslevel=9,
                )
    package = buffer.getvalue()
    digest = hashlib.sha256(package).hexdigest()
    with fixture_engine().begin() as db:
        row = db.execute(
            text(
                """
            SELECT plugin_id, sha256, version, manifest_json FROM plugin_releases
            WHERE id=:id AND status='ready'
        """
            ),
            {"id": release_id},
        ).one()
        assert json.loads(row.manifest_json)["name"] == manifest["name"]
        previous = row.sha256
        assert row.version == manifest["version"] and previous != digest
        key = f"plugins/{row.plugin_id}/{release_id}/{digest}.zip"
        # The desktop fixture serves a loopback S3-compatible store.
        endpoint = os.environ["ATTACHMENT_S3_ENDPOINT"]
        assert httpx.URL(endpoint).host == "127.0.0.1"
        bucket = os.environ.get("PLUGIN_STORAGE_BUCKET", "plugins")
        url = f"{endpoint}/{bucket}/{key}"
        with httpx.Client(trust_env=False) as client:
            response = client.get(url)
            if response.status_code == 404:
                client.put(
                    url, content=package, headers={"Content-Type": "application/zip"}
                ).raise_for_status()
            else:
                assert response.raise_for_status().content == package
        result = db.execute(
            text(
                """
            UPDATE plugin_releases SET storage_key=:key,sha256=:digest,size_bytes=:size
            WHERE id=:id AND sha256=:previous
        """
            ),
            dict(
                key=key,
                digest=digest,
                size=len(package),
                id=release_id,
                previous=previous,
            ),
        )
        assert result.rowcount == 1
    print(json.dumps({"previous": previous, "checksum": digest}))


if __name__ == "__main__":
    seed(int(sys.argv[1]), Path(sys.argv[2]))
