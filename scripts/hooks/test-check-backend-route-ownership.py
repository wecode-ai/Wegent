#!/usr/bin/env python3
"""Unit tests for check-backend-route-ownership.py."""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("check-backend-route-ownership.py")
SPEC = importlib.util.spec_from_file_location(
    "check_backend_route_ownership", MODULE_PATH
)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class TestBackendRouteOwnership(unittest.TestCase):
    def test_real_repository_passes(self) -> None:
        self.assertEqual(MOD.check_python_route_freeze(), [])

    def test_allows_deleting_migrated_route_but_rejects_new_python_route(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ep = root / "backend/app/api/endpoints/items.py"
            ep.parent.mkdir(parents=True, exist_ok=True)
            ep.write_text(
                "from fastapi import APIRouter\n"
                "router = APIRouter()\n"
                "@router.get('/legacy-a')\n"
                "async def legacy_a(): ...\n"
                "@router.post('/legacy-b')\n"
                "async def legacy_b(): ...\n",
                encoding="utf-8",
            )
            baseline = root / "backend/app/api/.legacy_python_routes.json"
            baseline.write_text(
                json.dumps({"legacy_routes": MOD.extract_python_routes(root)}),
                encoding="utf-8",
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])

            # Deleting legacy_b after Rust cutover is permitted
            ep.write_text(
                "from fastapi import APIRouter\n"
                "router = APIRouter()\n"
                "@router.get('/legacy-a')\n"
                "async def legacy_a(): ...\n",
                encoding="utf-8",
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])

            # Adding a brand-new endpoint in Python is rejected
            ep.write_text(
                "from fastapi import APIRouter\n"
                "router = APIRouter()\n"
                "@router.get('/legacy-a')\n"
                "async def legacy_a(): ...\n"
                "@router.post('/brand-new-endpoint')\n"
                "async def brand_new(): ...\n",
                encoding="utf-8",
            )
            errors = MOD.check_python_route_freeze(root, baseline)
            self.assertEqual(len(errors), 1)
            self.assertIn("backend-rs/config/routes.toml", errors[0])


if __name__ == "__main__":
    unittest.main()
