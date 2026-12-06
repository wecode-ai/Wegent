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


def _write(root: Path, rel: str, content: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


class TestBackendRouteOwnership(unittest.TestCase):
    def test_real_repository_passes(self) -> None:
        self.assertEqual(MOD.check_python_route_freeze(), [])

    def test_allows_rename_move_delete_and_rejects_new_route_or_prefix_change(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "backend/app/core/config.py",
                "class Settings:\n    API_PREFIX: str = '/api'\n",
            )
            _write(
                root,
                "backend/app/api/router.py",
                "from fastapi import APIRouter\napi_router = APIRouter()\n",
            )
            _write(
                root,
                "backend/app/api/endpoints/items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter(prefix='/v1')\n"
                "@router.get('/legacy-a')\n"
                "async def legacy_a(): ...\n"
                "@router.post('/legacy-b')\n"
                "async def legacy_b(): ...\n",
            )
            _write(
                root,
                "backend/app/api/api.py",
                "from app.api.endpoints import items\n"
                "from app.api.router import api_router\n"
                "api_router.include_router(items.router, prefix='/items')\n",
            )
            _write(
                root,
                "backend/app/main.py",
                "from fastapi import FastAPI\n"
                "from app.api.api import api_router\n"
                "app = FastAPI()\n"
                "app.include_router(api_router, prefix=settings.API_PREFIX)\n",
            )
            routes = MOD.extract_python_routes(root)
            self.assertEqual(
                routes,
                ["GET /api/items/v1/legacy-a", "POST /api/items/v1/legacy-b"],
            )
            baseline = _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": routes}),
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])

            # Refactoring: renaming handler + moving endpoint to another file + deleting migrated route
            (root / "backend/app/api/endpoints/items.py").unlink()
            _write(
                root,
                "backend/app/api/endpoints/moved_items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter(prefix='/v1')\n"
                "@router.get('/legacy-a')\n"
                "async def renamed_legacy_a_handler(): ...\n",
            )
            _write(
                root,
                "backend/app/api/api.py",
                "from app.api.endpoints import moved_items\n"
                "from app.api.router import api_router\n"
                "api_router.include_router(moved_items.router, prefix='/items')\n",
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])

            # Changing APIRouter(prefix=...) exposes a new mounted route -> rejected
            _write(
                root,
                "backend/app/api/endpoints/moved_items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter(prefix='/v2')\n"
                "@router.get('/legacy-a')\n"
                "async def renamed_legacy_a_handler(): ...\n",
            )
            prefix_errors = MOD.check_python_route_freeze(root, baseline)
            self.assertEqual(len(prefix_errors), 1)
            self.assertIn("GET /api/items/v2/legacy-a", prefix_errors[0])

            # Changing include_router(prefix=...) also exposes a new mounted route -> rejected
            _write(
                root,
                "backend/app/api/endpoints/moved_items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter(prefix='/v1')\n"
                "@router.get('/legacy-a')\n"
                "async def renamed_legacy_a_handler(): ...\n",
            )
            _write(
                root,
                "backend/app/api/api.py",
                "from app.api.endpoints import moved_items\n"
                "from app.api.router import api_router\n"
                "api_router.include_router(moved_items.router, prefix='/new-items')\n",
            )
            mount_errors = MOD.check_python_route_freeze(root, baseline)
            self.assertEqual(len(mount_errors), 1)
            self.assertIn("GET /api/new-items/v1/legacy-a", mount_errors[0])

            # Adding a brand-new endpoint in Python is rejected
            _write(
                root,
                "backend/app/api/api.py",
                "from app.api.endpoints import moved_items\n"
                "from app.api.router import api_router\n"
                "api_router.include_router(moved_items.router, prefix='/items')\n",
            )
            _write(
                root,
                "backend/app/api/endpoints/moved_items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter(prefix='/v1')\n"
                "@router.get('/legacy-a')\n"
                "async def renamed_legacy_a_handler(): ...\n"
                "@router.post('/brand-new-endpoint')\n"
                "async def brand_new(): ...\n",
            )
            errors = MOD.check_python_route_freeze(root, baseline)
            self.assertEqual(len(errors), 1)
            self.assertIn("POST /api/items/v1/brand-new-endpoint", errors[0])
            self.assertIn("backend-rs/config/routes.toml", errors[0])

    def test_handles_annassign_prefix_static_fstring_and_non_wildcard_dynamic_routes(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "backend/app/core/config.py",
                "class Settings:\n    API_PREFIX: str = '/api'\n",
            )
            _write(
                root,
                "backend/app/api/endpoints/typed.py",
                "from fastapi import APIRouter\n"
                "router: APIRouter = APIRouter(prefix='/v2')\n"
                "@router.get('/items')\n"
                "async def get_items(): ...\n"
                "meta_router: APIRouter = APIRouter()\n"
                "@meta_router.get(f'/.well-known/oauth{settings.API_PREFIX.rstrip(\"/\")}')\n"
                "async def meta(): ...\n",
            )
            routes = MOD.extract_python_routes(root)
            self.assertIn("GET /v2/items", routes)
            self.assertIn("GET /.well-known/oauth/api", routes)
            self.assertFalse(any("<dynamic" in r for r in routes))

            baseline = _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": routes}),
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])

            # Adding an unresolvable dynamic route must NOT match any wildcard baseline entry
            _write(
                root,
                "backend/app/api/endpoints/other.py",
                "from fastapi import APIRouter\n"
                "router: APIRouter = APIRouter()\n"
                "@router.get(f'/{DYNAMIC_VAR}')\n"
                "async def sneaky(): ...\n",
            )
            dyn_errors = MOD.check_python_route_freeze(root, baseline)
            self.assertEqual(len(dyn_errors), 1)
            self.assertIn("app.api.endpoints.other", dyn_errors[0])


if __name__ == "__main__":
    unittest.main()
