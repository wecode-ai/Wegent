#!/usr/bin/env python3
"""Unit tests for check-backend-route-ownership.py."""

from __future__ import annotations

import importlib.util
import json
import subprocess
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

    def test_extracts_mounted_mcp_and_package_runtime_routes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "backend/app/core/config.py",
                "class Settings:\n    API_PREFIX: str = '/api'\n",
            )
            _write(
                root,
                "backend/app/services/execution/package_runtime.py",
                "from fastapi import FastAPI\n"
                "PACKAGE_RUNTIME_PATH = '/_runtime/chat-shell'\n"
                "IMAGE_EXECUTION_ROUTE = '/v1/image-execution'\n"
                "def mount_package_runtime(app: FastAPI) -> None:\n"
                "    runtime = FastAPI()\n"
                "    runtime.add_api_route(IMAGE_EXECUTION_ROUTE, execute_image, methods=['POST'])\n"
                "    app.mount(PACKAGE_RUNTIME_PATH, runtime)\n",
            )
            _write(
                root,
                "backend/app/mcp_server/server.py",
                "MCP_TRANSPORT_METHODS = ['GET', 'POST']\n"
                "SYSTEM_MCP_MOUNT_PATH = '/mcp/system'\n"
                "CONNECTORS_MCP_MOUNT_PATH = '/mcp/connectors'\n"
                "EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH = '/mcp/knowledge-external'\n"
                "EXTERNAL_KNOWLEDGE_MCP_TRANSPORT_PATH = '/sse'\n"
                "_SYSTEM = McpAppSpec(\n"
                "    name='system',\n"
                "    mount_path=SYSTEM_MCP_MOUNT_PATH,\n"
                "    transport_path='/',\n"
                "    include_root_metadata=False,\n"
                ")\n"
                "_CONNECTORS = McpAppSpec(\n"
                "    name='connectors',\n"
                "    mount_path=CONNECTORS_MCP_MOUNT_PATH,\n"
                "    transport_path='/sse',\n"
                "    rust_owned_public_path=True,\n"
                ")\n"
                "MCP_APP_SPECS = (_SYSTEM, _CONNECTORS)\n"
                "def _build_mcp_app(spec):\n"
                "    routes = [\n"
                "        Route('/health', health, methods=['GET']),\n"
                "        Route(spec.transport_path, transport, methods=spec.transport_methods),\n"
                "    ]\n"
                "    if spec.include_root_metadata and spec.transport_path != '/':\n"
                "        routes.append(Route('/', meta, methods=['GET']))\n"
                "    return Starlette(routes=routes)\n"
                "def register_mcp_apps(app, mount_prefix=''):\n"
                "    normalized_prefix = _normalize_prefix(mount_prefix)\n"
                "    for spec in MCP_APP_SPECS:\n"
                "        if normalized_prefix and spec.rust_owned_public_path:\n"
                "            continue\n"
                "        effective_spec = _apply_mount_prefix(spec, normalized_prefix)\n"
                "        mcp_app = _build_mcp_app(effective_spec)\n"
                "        if effective_spec.transport_path == '/':\n"
                "            app.add_route(effective_spec.mount_path, adapter, methods=list(effective_spec.transport_methods))\n"
                "        app.mount(effective_spec.mount_path, mcp_app)\n"
                "    if settings.EXTERNAL_KNOWLEDGE_MCP_ENABLED:\n"
                "        external_mount_path = f'{normalized_prefix}{EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH}' if normalized_prefix else EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH\n"
                "        app.mount(external_mount_path, _build_external_knowledge_mcp_app(external_mount_path))\n",
            )
            _write(
                root,
                "backend/app/main.py",
                "from fastapi import FastAPI\n"
                "app = FastAPI()\n"
                "register_mcp_apps(app)\n"
                "register_mcp_apps(app, settings.API_PREFIX)\n",
            )
            routes = MOD.extract_python_routes(root)
            self.assertIn("MOUNT /_runtime/chat-shell", routes)
            self.assertIn("POST /_runtime/chat-shell/v1/image-execution", routes)
            self.assertIn("MOUNT /mcp/system", routes)
            self.assertIn("POST /api/mcp/system", routes)
            self.assertIn("MOUNT /mcp/connectors", routes)
            self.assertNotIn("MOUNT /api/mcp/connectors", routes)
            self.assertIn("MOUNT /api/mcp/knowledge-external", routes)

            baseline = _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": routes}),
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])

            # Adding a new route under package_runtime must be rejected.
            _write(
                root,
                "backend/app/services/execution/package_runtime.py",
                "from fastapi import FastAPI\n"
                "PACKAGE_RUNTIME_PATH = '/_runtime/chat-shell'\n"
                "IMAGE_EXECUTION_ROUTE = '/v1/image-execution'\n"
                "def mount_package_runtime(app: FastAPI) -> None:\n"
                "    runtime = FastAPI()\n"
                "    runtime.add_api_route(IMAGE_EXECUTION_ROUTE, execute_image, methods=['POST'])\n"
                "    runtime.add_api_route('/v1/sneaky', sneaky, methods=['POST'])\n"
                "    app.mount(PACKAGE_RUNTIME_PATH, runtime)\n",
            )
            runtime_errors = MOD.check_python_route_freeze(root, baseline)
            self.assertEqual(len(runtime_errors), 1)
            self.assertIn("POST /_runtime/chat-shell/v1/sneaky", runtime_errors[0])

    def test_mcp_mount_overrides_starlette_routes_and_fail_closed_methods(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "backend/app/core/config.py",
                "class Settings:\n    API_PREFIX: str = '/api'\n",
            )
            server_file = _write(
                root,
                "backend/app/mcp_server/server.py",
                "from dataclasses import replace\n"
                "MCP_TRANSPORT_METHODS = ['GET', 'POST', 'DELETE', 'OPTIONS']\n"
                "SUBSCRIPTION_MCP_MOUNT_PATH = '/mcp/subscription'\n"
                "EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH = '/mcp/knowledge-external'\n"
                "EXTERNAL_KNOWLEDGE_MCP_TRANSPORT_PATH = '/sse'\n"
                "_SUB = McpAppSpec(\n"
                "    name='subscription',\n"
                "    mount_path=SUBSCRIPTION_MCP_MOUNT_PATH,\n"
                "    transport_path='/sse',\n"
                ")\n"
                "MCP_APP_SPECS = (_SUB,)\n"
                "def _build_mcp_app(spec):\n"
                "    routes = [\n"
                "        Route('/health', health, methods=['GET']),\n"
                "        Route(spec.transport_path, transport, methods=spec.transport_methods),\n"
                "    ]\n"
                "    if spec.include_root_metadata and spec.transport_path != '/':\n"
                "        routes.append(Route('/', meta, methods=['GET']))\n"
                "    return Starlette(routes=routes)\n"
                "def _apply_mount_prefix(spec, prefix):\n"
                "    effective_spec = replace(spec, mount_path=f'{prefix}{spec.mount_path}')\n"
                "    if effective_spec.mount_path == f'/api{SUBSCRIPTION_MCP_MOUNT_PATH}':\n"
                "        return replace(effective_spec, transport_methods=('HEAD', 'POST', 'DELETE', 'OPTIONS'))\n"
                "    return effective_spec\n"
                "def register_mcp_apps(app, mount_prefix=''):\n"
                "    normalized_prefix = _normalize_prefix(mount_prefix)\n"
                "    for spec in MCP_APP_SPECS:\n"
                "        effective_spec = _apply_mount_prefix(spec, normalized_prefix)\n"
                "        mcp_app = _build_mcp_app(effective_spec)\n"
                "        if effective_spec.transport_path == '/':\n"
                "            app.add_route(effective_spec.mount_path, adapter, methods=list(effective_spec.transport_methods))\n"
                "        app.mount(effective_spec.mount_path, mcp_app)\n"
                "    for custom_spec in _custom_mcp_app_specs.values():\n"
                "        custom_mount_path = f'{normalized_prefix}{custom_spec.mount_path}' if normalized_prefix else custom_spec.mount_path\n"
                "        app.mount(custom_mount_path, custom_spec.build_app(custom_mount_path))\n"
                "    if settings.EXTERNAL_KNOWLEDGE_MCP_ENABLED:\n"
                "        external_mount_path = f'{normalized_prefix}{EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH}' if normalized_prefix else EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH\n"
                "        external_app = _build_external_knowledge_mcp_app(external_mount_path)\n"
                "        app.mount(external_mount_path, external_app)\n",
            )
            _write(
                root,
                "backend/app/mcp_server/custom.py",
                "register_custom_mcp_app(CustomMcpAppSpec(mount_path='/mcp/custom'))\n",
            )
            _write(
                root,
                "backend/app/mcp_server/external_knowledge_app.py",
                "from starlette.routing import Route\n"
                "from app.mcp_server.server import EXTERNAL_KNOWLEDGE_MCP_TRANSPORT_PATH, MCP_TRANSPORT_METHODS\n"
                "def build_app():\n"
                "    routes = [\n"
                "        Route('/health', health, methods=['GET']),\n"
                "        Route('/documents/{document_id:int}/file', doc, methods=['GET']),\n"
                "        Route(EXTERNAL_KNOWLEDGE_MCP_TRANSPORT_PATH, ep, methods=MCP_TRANSPORT_METHODS),\n"
                "    ]\n",
            )
            _write(
                root,
                "backend/app/main.py",
                "from fastapi import FastAPI\n"
                "app = FastAPI()\n"
                "register_mcp_apps(app)\n"
                "register_mcp_apps(app, settings.API_PREFIX)\n"
                "app.add_route('/pos-method', handler, ['DELETE'])\n",
            )
            routes = MOD.extract_python_routes(root)
            self.assertIn("HEAD /api/mcp/subscription/sse", routes)
            self.assertNotIn("GET /api/mcp/subscription/sse", routes)
            self.assertIn("GET /mcp/subscription/sse", routes)
            self.assertIn(
                "GET /api/mcp/knowledge-external/documents/{document_id:int}/file",
                routes,
            )
            self.assertIn("DELETE /pos-method", routes)
            self.assertNotIn("GET /pos-method", routes)
            self.assertIn("MOUNT /api/mcp/custom", routes)
            self.assertIn("MOUNT /mcp/custom", routes)

            baseline = _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": routes}),
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])

            # Assigning different paths must change the inventory even if the
            # registration variables and the mounted app builders are unchanged.
            original_server = server_file.read_text(encoding="utf-8")
            server_file.write_text(
                original_server.replace(
                    "else custom_spec.mount_path\n",
                    "else custom_spec.mount_path\n"
                    "        custom_mount_path = custom_mount_path + '/next'\n",
                ).replace(
                    "else EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH\n",
                    "else EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH\n"
                    "        external_mount_path = external_mount_path + '/next'\n",
                ),
                encoding="utf-8",
            )
            changed = set(MOD.extract_python_routes(root))
            self.assertIn("MOUNT /api/mcp/custom/next", changed)
            self.assertIn("MOUNT /mcp/custom/next", changed)
            self.assertNotIn("MOUNT /api/mcp/custom", changed)
            self.assertIn(
                "GET /api/mcp/knowledge-external/next/documents/{document_id:int}/file",
                changed,
            )
            self.assertNotIn(
                "GET /api/mcp/knowledge-external/documents/{document_id:int}/file",
                changed,
            )
            self.assertTrue(MOD.check_python_route_freeze(root, baseline))
            server_file.write_text(original_server, encoding="utf-8")

            # Non-literal methods and dynamic prefixes must fail closed (never silently drop routes).
            _write(
                root,
                "backend/app/api/endpoints/dyn.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter(prefix=get_prefix())\n"
                "@router.api_route('/x', methods=[UNKNOWN_METHOD])\n"
                "async def x(): ...\n",
            )
            errors = MOD.check_python_route_freeze(root, baseline)
            self.assertTrue(any("<dynamic:app.api.endpoints.dyn" in e for e in errors))

    def test_protected_base_ref_blocks_pr_baseline_expansion_and_allows_shrinking(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git_env = {
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.test",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.test",
            }
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            _write(
                root,
                "backend/app/core/config.py",
                "class Settings:\n    API_PREFIX: str = '/api'\n",
            )
            _write(
                root,
                "backend/app/api/endpoints/items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter()\n"
                "@router.get('/legacy-a')\n"
                "async def legacy_a(): ...\n"
                "@router.get('/legacy-b')\n"
                "async def legacy_b(): ...\n",
            )
            base_routes = MOD.extract_python_routes(root)
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(
                ["git", "commit", "-q", "-m", "base without baseline"],
                cwd=root,
                env=git_env,
                check=True,
            )
            base_without_baseline = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=root, text=True
            ).strip()

            # First-time introduction of baseline passes when matching base_ref routes.
            baseline = _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": base_routes}),
            )
            self.assertEqual(
                MOD.check_python_route_freeze(
                    root, baseline, base_ref=base_without_baseline
                ),
                [],
            )

            # Commit baseline as protected base_ref.
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(
                ["git", "commit", "-q", "-m", "add baseline"],
                cwd=root,
                env=git_env,
                check=True,
            )
            protected_ref = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=root, text=True
            ).strip()

            # PR adds a brand-new route AND tries to whitelist it in .legacy_python_routes.json -> blocked!
            _write(
                root,
                "backend/app/api/endpoints/items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter()\n"
                "@router.get('/legacy-a')\n"
                "async def legacy_a(): ...\n"
                "@router.get('/legacy-b')\n"
                "async def legacy_b(): ...\n"
                "@router.post('/sneaky-new')\n"
                "async def sneaky_new(): ...\n",
            )
            tampered_routes = MOD.extract_python_routes(root)
            _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": tampered_routes}),
            )
            tamper_errors = MOD.check_python_route_freeze(
                root, baseline, base_ref=protected_ref
            )
            self.assertTrue(
                any(
                    "POST /sneaky-new" in e and "Cannot add route" in e
                    for e in tamper_errors
                ),
                tamper_errors,
            )
            self.assertTrue(
                any(
                    "POST /sneaky-new" in e and "forbidden" in e for e in tamper_errors
                ),
                tamper_errors,
            )

            # Migrating/deleting a legacy route and shrinking .legacy_python_routes.json is allowed.
            _write(
                root,
                "backend/app/api/endpoints/items.py",
                "from fastapi import APIRouter\n"
                "router = APIRouter()\n"
                "@router.get('/legacy-a')\n"
                "async def legacy_a(): ...\n",
            )
            _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": ["GET /legacy-a"]}),
            )
            self.assertEqual(
                MOD.check_python_route_freeze(root, baseline, base_ref=protected_ref),
                [],
            )

    def test_mcp_shared_builder_route_changes_are_detected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "backend/app/main.py",
                "from fastapi import FastAPI\n"
                "from app.mcp_server.server import register_mcp_apps\n"
                "app = FastAPI()\n"
                "register_mcp_apps(app)\n",
            )
            _write(
                root,
                "backend/app/mcp_server/server.py",
                "from starlette.routing import Route\n"
                "MCP_TRANSPORT_METHODS = ['GET', 'POST']\n"
                "_SPEC = McpAppSpec(mount_path='/mcp/demo', transport_path='/http', include_root_metadata=True)\n"
                "MCP_APP_SPECS = (_SPEC,)\n"
                "def _build_mcp_app(spec):\n"
                "    routes = [\n"
                "        Route('/health', health_check, methods=['GET', 'POST']),\n"
                "        Route('/metrics', metrics_handler, methods=['GET']),\n"
                "        Route(spec.transport_path, endpoint=x, methods=list(spec.transport_methods)),\n"
                "    ]\n"
                "    if spec.include_root_metadata and spec.transport_path != '/':\n"
                "        routes.insert(0, Route('/', root_metadata, methods=['GET']))\n"
                "    return Starlette(routes=routes)\n"
                "def register_mcp_apps(app, mount_prefix=''):\n"
                "    normalized_prefix = _normalize_prefix(mount_prefix)\n"
                "    for spec in MCP_APP_SPECS:\n"
                "        effective_spec = _apply_mount_prefix(spec, normalized_prefix)\n"
                "        mcp_app = _build_mcp_app(effective_spec)\n"
                "        if effective_spec.transport_path == '/':\n"
                "            app.add_route(effective_spec.mount_path, adapter, methods=list(effective_spec.transport_methods))\n"
                "        app.mount(effective_spec.mount_path, mcp_app)\n",
            )
            routes = set(MOD.extract_python_routes(root))
            self.assertIn("GET /mcp/demo/metrics", routes)
            self.assertIn("POST /mcp/demo/health", routes)
            self.assertIn("GET /mcp/demo/health", routes)
            self.assertIn("GET /mcp/demo/http", routes)
            self.assertIn("POST /mcp/demo/http", routes)
            self.assertIn("GET /mcp/demo/", routes)
            self.assertNotIn("GET /mcp/demo", routes)

    def test_mcp_register_app_bare_path_method_and_top_level_route_changes_are_detected(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write(
                root,
                "backend/app/main.py",
                "from fastapi import FastAPI\n"
                "from app.mcp_server.server import register_mcp_apps\n"
                "app = FastAPI()\n"
                "register_mcp_apps(app)\n",
            )
            server_file = _write(
                root,
                "backend/app/mcp_server/server.py",
                "from starlette.routing import Route\n"
                "MCP_TRANSPORT_METHODS = ['GET', 'POST']\n"
                "_SPEC = McpAppSpec(mount_path='/mcp/root', transport_path='/', include_root_metadata=False)\n"
                "MCP_APP_SPECS = (_SPEC,)\n"
                "def _build_mcp_app(spec):\n"
                "    return Starlette(routes=[Route('/health', health, methods=['GET']), Route(spec.transport_path, transport, methods=list(spec.transport_methods))])\n"
                "def register_mcp_apps(app, mount_prefix=''):\n"
                "    normalized_prefix = _normalize_prefix(mount_prefix)\n"
                "    for spec in MCP_APP_SPECS:\n"
                "        effective_spec = _apply_mount_prefix(spec, normalized_prefix)\n"
                "        mcp_app = _build_mcp_app(effective_spec)\n"
                "        if effective_spec.transport_path == '/':\n"
                "            app.add_route(effective_spec.mount_path, adapter, methods=['GET', 'POST', 'PUT'])\n"
                "        app.mount(effective_spec.mount_path, mcp_app)\n"
                "    app.add_route(f'{normalized_prefix}/mcp/extra', extra_handler, methods=['PATCH'])\n"
                "    app.add_api_route(f'{normalized_prefix}/mcp/api-extra', api_extra_handler, methods=['DELETE'])\n",
            )
            routes = set(MOD.extract_python_routes(root))
            self.assertIn("PUT /mcp/root", routes)
            self.assertIn("PATCH /mcp/extra", routes)
            self.assertIn("DELETE /mcp/api-extra", routes)
            self.assertIn("GET /mcp/root/health", routes)
            self.assertFalse(any("<dynamic:" in r for r in routes), routes)

            # Bare-path registration and the mounted transport's trailing slash
            # are separate routes. A method on one must not mask the other.
            original_server = server_file.read_text(encoding="utf-8")
            server_file.write_text(
                original_server.replace(
                    "methods=['GET', 'POST', 'PUT']", "methods=['POST', 'PUT']"
                ),
                encoding="utf-8",
            )
            reduced_routes = MOD.extract_python_routes(root)
            self.assertIn("GET /mcp/root/", reduced_routes)
            self.assertNotIn("GET /mcp/root", reduced_routes)
            baseline = _write(
                root,
                "backend/app/api/.legacy_python_routes.json",
                json.dumps({"legacy_routes": reduced_routes}),
            )
            self.assertEqual(MOD.check_python_route_freeze(root, baseline), [])
            server_file.write_text(original_server, encoding="utf-8")
            errors = MOD.check_python_route_freeze(root, baseline)
            self.assertEqual(len(errors), 1)
            self.assertIn("(GET /mcp/root)", errors[0])

            # Refactoring `for spec in list(MCP_APP_SPECS):` must fail closed without crashing.
            _write(
                root,
                "backend/app/mcp_server/server.py",
                "from starlette.routing import Route\n"
                "MCP_TRANSPORT_METHODS = ['GET', 'POST']\n"
                "EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH = '/mcp/knowledge-external'\n"
                "_SPEC = McpAppSpec(mount_path='/mcp/root', transport_path='/', include_root_metadata=False)\n"
                "MCP_APP_SPECS = (_SPEC,)\n"
                "def _build_mcp_app(spec):\n"
                "    return Starlette(routes=[Route('/health', health, methods=['GET'])])\n"
                "def register_mcp_apps(app, mount_prefix=''):\n"
                "    normalized_prefix = _normalize_prefix(mount_prefix)\n"
                "    for spec in list(MCP_APP_SPECS):\n"
                "        effective_spec = _apply_mount_prefix(spec, normalized_prefix)\n"
                "        app.add_route(effective_spec.mount_path, adapter, methods=list(effective_spec.transport_methods))\n"
                "        app.mount(effective_spec.mount_path, _build_mcp_app(effective_spec))\n"
                "    if settings.EXTERNAL_KNOWLEDGE_MCP_ENABLED:\n"
                "        external_mount_path = EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH\n"
                "        app.mount(external_mount_path, _build_external_knowledge_mcp_app(external_mount_path))\n",
            )
            refactored_routes = set(MOD.extract_python_routes(root))
            self.assertIn(
                "DYNAMIC <dynamic:app.mcp_server.server:missing-register_mcp_apps>",
                refactored_routes,
            )
            self.assertFalse(
                any("object object at" in r for r in refactored_routes),
                refactored_routes,
            )


if __name__ == "__main__":
    unittest.main()
