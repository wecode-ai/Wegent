#!/usr/bin/env python3
"""Enforce Backend API ownership: freeze legacy Python routes so new APIs go to backend-rs/."""

from __future__ import annotations

import argparse
import ast
import json
import sys
from pathlib import Path

HTTP_DECORATOR_METHODS = {
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "head",
    "api_route",
    "websocket",
}

DEFAULT_ROOT = Path(__file__).resolve().parents[2]
BASELINE_REL = Path("backend/app/api/.legacy_python_routes.json")


def _const_str(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _extract_methods_from_call(method_attr: str, call: ast.Call) -> list[str]:
    if method_attr != "api_route":
        return [method_attr.upper()]
    for kw in call.keywords:
        if kw.arg == "methods" and isinstance(kw.value, (ast.List, ast.Tuple, ast.Set)):
            vals = [_const_str(el) for el in kw.value.elts]
            return sorted(v.upper() for v in vals if v)
    return ["GET"]


def extract_python_routes(repo_root: Path) -> list[str]:
    """Return sorted unique route signatures '<rel_file>:<method>:<local_path>:<func>'."""
    api_root = repo_root / "backend/app/api"
    main_py = repo_root / "backend/app/main.py"
    targets = sorted(api_root.rglob("*.py")) if api_root.is_dir() else []
    if main_py.is_file():
        targets.append(main_py)

    routes: set[str] = set()
    for py_file in targets:
        rel = py_file.relative_to(repo_root).as_posix()
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in node.decorator_list:
                    if not isinstance(dec, ast.Call) or not isinstance(
                        dec.func, ast.Attribute
                    ):
                        continue
                    attr = dec.func.attr
                    if attr not in HTTP_DECORATOR_METHODS:
                        continue
                    local_path = (
                        _const_str(dec.args[0]) if dec.args else None
                    ) or next(
                        (
                            _const_str(kw.value)
                            for kw in dec.keywords
                            if kw.arg == "path"
                        ),
                        "<dynamic>",
                    )
                    for m in _extract_methods_from_call(attr, dec):
                        routes.add(f"{rel}:{m}:{local_path}:{node.name}")
            elif (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "add_api_route"
            ):
                local_path = (
                    _const_str(node.args[0]) if node.args else None
                ) or "<dynamic>"
                methods = _extract_methods_from_call("api_route", node)
                handler_name = (
                    node.args[1].id
                    if len(node.args) > 1 and isinstance(node.args[1], ast.Name)
                    else "<callable>"
                )
                for m in methods:
                    routes.add(f"{rel}:{m}:{local_path}:{handler_name}")
    return sorted(routes)


def check_python_route_freeze(
    repo_root: Path = DEFAULT_ROOT,
    baseline_path: Path | None = None,
) -> list[str]:
    bp = baseline_path or (repo_root / BASELINE_REL)
    if not bp.is_file():
        return [f"Missing legacy Python route baseline: {bp}"]
    allowed = set(json.loads(bp.read_text(encoding="utf-8"))["legacy_routes"])
    current = set(extract_python_routes(repo_root))
    added = sorted(current - allowed)
    if not added:
        return []
    return [
        f"New Python Backend API route forbidden ({sig}). "
        "Implement new Backend APIs in backend-rs/ and select them in backend-rs/config/routes.toml."
        for sig in added
    ]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="Write frozen baseline from current Python routes.",
    )
    args = parser.parse_args()
    if args.write_baseline:
        routes = extract_python_routes(DEFAULT_ROOT)
        out = DEFAULT_ROOT / BASELINE_REL
        out.write_text(
            json.dumps(
                {
                    "comment": "Frozen legacy Python FastAPI routes. Deleting migrated routes is allowed; adding new Backend APIs here is forbidden (implement in backend-rs/ instead).",
                    "legacy_routes": routes,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        print(f"Wrote {len(routes)} legacy Python route signatures to {BASELINE_REL}")
        return 0

    errors = check_python_route_freeze(DEFAULT_ROOT)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print("Backend route ownership check passed (no new Python API endpoints added).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
