#!/usr/bin/env python3
"""Build and publish a WeWork-owned plugin release."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tempfile
import time
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any

from sqlalchemy.exc import OperationalError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.db.session import SessionLocal  # noqa: E402
from app.services.official_plugin_publisher import (  # noqa: E402
    OfficialPluginPackage,
    official_plugin_publisher,
)
from app.services.plugin_marketplace_service import PublishedRelease  # noqa: E402
from app.services.plugin_write_coordination import (  # noqa: E402
    configure_plugin_session,
)

MYSQL_DEADLOCK_ERROR = 1213
PUBLISH_ATTEMPTS = 3


@dataclass(frozen=True)
class PreparedSource:
    """Keep validated archives on disk rather than retaining every ZIP in memory."""

    archive: Path
    metadata: dict[str, Any]

    def load(self) -> OfficialPluginPackage:
        package = self.archive.read_bytes()
        if (
            len(package) != self.metadata["size_bytes"]
            or hashlib.sha256(package).hexdigest() != self.metadata["sha256"]
        ):
            raise ValueError("Prepared plugin archive changed after validation")
        return OfficialPluginPackage(package=package, **self.metadata)


def _is_mysql_deadlock(error: OperationalError) -> bool:
    original = error.orig
    return bool(original.args and original.args[0] == MYSQL_DEADLOCK_ERROR)


def publish_release(
    built: OfficialPluginPackage,
    args: argparse.Namespace,
    provenance: dict[str, str],
) -> PublishedRelease:
    """Publish one release, retrying transient MySQL deadlocks.

    Parallel publishes of adjacent catalog slugs can deadlock while inserting;
    MySQL rolls the whole transaction back, so a retry starts from a clean state.
    """
    for attempt in range(1, PUBLISH_ATTEMPTS + 1):
        try:
            with SessionLocal() as db:
                configure_plugin_session(db)
                return official_plugin_publisher.publish_package(
                    db,
                    built=built,
                    slug=args.slug,
                    listing_type=args.listing_type,
                    visibility=args.visibility,
                    featured_rank=args.featured_rank,
                    created_by_user_id=args.created_by_user_id,
                    provenance=provenance,
                )
        except OperationalError as exc:
            if not _is_mysql_deadlock(exc) or attempt == PUBLISH_ATTEMPTS:
                raise
            print(
                f"Retrying plugin publish after MySQL deadlock (attempt {attempt})",
                file=sys.stderr,
            )
            time.sleep(0.2 * attempt)
    raise AssertionError("unreachable")


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Publish official plugins through Marketplace V2"
    )
    parser.add_argument(
        "source",
        type=Path,
        nargs="+",
        help="Plugin source directories or prebuilt ZIPs",
    )
    parser.add_argument(
        "--prebuilt", action="store_true", help="Publish the exact CI-built ZIP"
    )
    parser.add_argument(
        "--sha256",
        action="append",
        help=(
            "Expected archive checksum with --prebuilt; repeat in source order, "
            "or share one checksum for byte-identical archives"
        ),
    )
    parser.add_argument("--slug", help="Catalog slug; defaults to manifest name")
    parser.add_argument("--listing-type", choices=("plugin", "skill"), default="plugin")
    parser.add_argument(
        "--visibility", choices=("workspace", "public"), default="workspace"
    )
    parser.add_argument("--featured-rank", type=int)
    parser.add_argument("--created-by-user-id", type=int)
    parser.add_argument("--commit-sha", default="")
    parser.add_argument("--build-url", default="")
    parser.add_argument("--publisher", default="ci")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Build and scan without writing MySQL or object storage",
    )
    args = parser.parse_args()

    if args.prebuilt and not args.sha256:
        parser.error("--prebuilt requires --sha256")
    if args.sha256 and not args.prebuilt:
        parser.error("--sha256 requires --prebuilt")
    if args.prebuilt and len(args.sha256) not in {1, len(args.source)}:
        parser.error("Provide one shared --sha256 or one --sha256 per source")
    return args


def prepare_sources(
    args: argparse.Namespace, destination: Path
) -> list[PreparedSource]:
    """Validate the complete batch before opening MySQL or object storage."""
    prepared = []
    previous: dict[str, tuple[str, str]] = {}
    checksums = args.sha256 or [None]
    for index, source in enumerate(args.source):
        built = (
            official_plugin_publisher.load_archive(
                source,
                expected_sha256=checksums[index if len(checksums) > 1 else 0],
            )
            if args.prebuilt
            else official_plugin_publisher.build_package(source)
        )
        official_plugin_publisher.validate_publication_input(
            built, slug=args.slug, previous=previous.get(built.name)
        )
        previous[built.name] = built.version, built.sha256
        archive = destination / f"{index}.zip"
        archive.write_bytes(built.package)
        metadata = {
            field.name: getattr(built, field.name)
            for field in fields(OfficialPluginPackage)
            if field.name != "package"
        }
        prepared.append(PreparedSource(archive, metadata))
        del built
    return prepared


def print_outputs(outputs: list[dict[str, Any]], *, batch: bool) -> None:
    print(
        json.dumps(
            outputs if batch else outputs[0],
            ensure_ascii=False,
            sort_keys=True,
        ),
        flush=True,
    )


def main() -> int:
    args = parse_arguments()
    outputs = []
    with tempfile.TemporaryDirectory(prefix="wework-official-publish-") as temporary:
        prepared = prepare_sources(args, Path(temporary))
        try:
            for source in prepared:
                outputs.append(publish_prepared(source.load(), args))
        except Exception:
            # Releases commit independently. Retain known results on a later
            # storage/database failure, then preserve the original error exit.
            if len(args.source) > 1:
                print_outputs(outputs, batch=True)
            raise
    print_outputs(outputs, batch=len(args.source) > 1)
    return 0


def publish_prepared(
    built: OfficialPluginPackage, args: argparse.Namespace
) -> dict[str, Any]:
    """Keep each release transaction independent while reusing one CLI process."""
    output = {
        "name": built.name,
        "version": built.version,
        "sha256": built.sha256,
        "sizeBytes": built.size_bytes,
        "dryRun": args.dry_run,
    }
    if not args.dry_run:
        provenance = {
            key: value
            for key, value in {
                "commitSha": args.commit_sha.strip(),
                "buildUrl": args.build_url.strip(),
                "publisher": args.publisher.strip(),
            }.items()
            if value
        }
        result = publish_release(built, args, provenance)
        output.update(
            {
                "pluginId": result.release.plugin_id,
                "releaseId": result.release.id,
                "created": result.created,
                "storageKey": result.release.storage_key,
            }
        )
    return output


if __name__ == "__main__":
    raise SystemExit(main())
