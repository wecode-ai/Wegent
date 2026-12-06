#!/usr/bin/env python3
"""Enforce Backend API ownership: freeze legacy Python routes so new APIs go to backend-rs/."""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from collections import defaultdict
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


def _const_str(
    node: ast.AST | None, constants: dict[str, str] | None = None
) -> str | None:
    if node is None:
        return None
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if (
        constants
        and isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
    ):
        key = f"{node.value.id}.{node.attr}"
        if key in constants:
            return constants[key]
    if constants and isinstance(node, ast.Name) and node.id in constants:
        return constants[node.id]
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        recv = _const_str(node.func.value, constants)
        if (
            recv is not None
            and node.func.attr in {"rstrip", "lstrip", "strip"}
            and len(node.args) <= 1
            and not node.keywords
        ):
            arg = _const_str(node.args[0], constants) if node.args else None
            if not node.args or arg is not None:
                return (
                    getattr(recv, node.func.attr)(arg)
                    if node.args
                    else getattr(recv, node.func.attr)()
                )
    if isinstance(node, ast.JoinedStr):
        parts: list[str] = []
        for val in node.values:
            if isinstance(val, ast.FormattedValue):
                if val.conversion != -1 or val.format_spec is not None:
                    return None
                resolved = _const_str(val.value, constants)
            else:
                resolved = _const_str(val, constants)
            if resolved is None:
                return None
            parts.append(resolved)
        return "".join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _const_str(node.left, constants)
        right = _const_str(node.right, constants)
        if left is not None and right is not None:
            return left + right
    return None


def _path_from_expr(
    node: ast.AST | None, constants: dict[str, str], mod_name: str
) -> str:
    resolved = _const_str(node, constants)
    if resolved is not None:
        return resolved
    if node is None:
        return f"<dynamic:{mod_name}:missing>"
    return f"<dynamic:{mod_name}:{ast.unparse(node)}>"


def _normalize_path(*parts: str) -> str:
    joined = "".join(p for p in parts if p)
    if not joined:
        return "/"
    joined = re.sub(r"/+", "/", joined)
    if not joined.startswith("/"):
        joined = "/" + joined
    if len(joined) > 1 and joined.endswith("/"):
        joined = joined.rstrip("/")
    return joined


def _extract_methods_from_call(method_attr: str, call: ast.Call) -> list[str]:
    if method_attr != "api_route":
        return [method_attr.upper()]
    for kw in call.keywords:
        if kw.arg == "methods" and isinstance(kw.value, (ast.List, ast.Tuple, ast.Set)):
            vals = [_const_str(el) for el in kw.value.elts]
            return sorted(v.upper() for v in vals if v)
    return ["GET"]


def _read_api_prefix(repo_root: Path) -> str:
    config_py = repo_root / "backend/app/core/config.py"
    if not config_py.is_file():
        return "/api"
    try:
        tree = ast.parse(config_py.read_text(encoding="utf-8"), filename=str(config_py))
    except SyntaxError:
        return "/api"
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "API_PREFIX"
        ):
            val = _const_str(node.value)
            if val is not None:
                return val
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "API_PREFIX":
                    val = _const_str(node.value)
                    if val is not None:
                        return val
    return "/api"


def _module_name_for(py_file: Path, backend_dir: Path) -> tuple[str, bool]:
    rel = py_file.relative_to(backend_dir)
    is_pkg = rel.name == "__init__.py"
    parts = list(rel.parts[:-1]) if is_pkg else [*rel.parts[:-1], rel.stem]
    return ".".join(parts), is_pkg


def _resolve_relative_module(
    cur_mod: str, is_pkg: bool, level: int, module: str | None
) -> str:
    pkg_parts = cur_mod.split(".") if is_pkg else cur_mod.split(".")[:-1]
    if level > 1:
        pkg_parts = pkg_parts[: -(level - 1)] if level - 1 <= len(pkg_parts) else []
    if module:
        pkg_parts.extend(module.split("."))
    return ".".join(p for p in pkg_parts if p)


def _attr_chain(node: ast.AST) -> list[str] | None:
    if isinstance(node, ast.Name):
        return [node.id]
    if isinstance(node, ast.Attribute):
        base = _attr_chain(node.value)
        if base is not None:
            return [*base, node.attr]
    return None


def extract_python_routes(repo_root: Path) -> list[str]:
    """Return sorted unique mounted route signatures '<METHOD> <full_path>'."""
    backend_dir = repo_root / "backend"
    api_root = backend_dir / "app/api"
    main_py = backend_dir / "app/main.py"
    targets = sorted(api_root.rglob("*.py")) if api_root.is_dir() else []
    if main_py.is_file():
        targets.append(main_py)

    constants = {"settings.API_PREFIX": _read_api_prefix(repo_root)}

    # Per-module AST metadata
    known_modules: set[str] = set()
    mod_is_pkg: dict[str, bool] = {}
    mod_trees: dict[str, ast.Module] = {}
    for py_file in targets:
        mod_name, is_pkg = _module_name_for(py_file, backend_dir)
        known_modules.add(mod_name)
        mod_is_pkg[mod_name] = is_pkg
        mod_trees[mod_name] = ast.parse(
            py_file.read_text(encoding="utf-8"),
            filename=py_file.relative_to(repo_root).as_posix(),
        )

    # imports[mod][local_name] = (target_mod, target_attr_or_None_if_module)
    imports: dict[str, dict[str, tuple[str, str | None]]] = defaultdict(dict)
    # aliases[mod][local_name] = target_name_chain
    aliases: dict[str, dict[str, list[str]]] = defaultdict(dict)
    # router_prefixes[(mod, var)] = prefix
    router_prefixes: dict[tuple[str, str], str] = {}
    # module-level string constants
    mod_str_consts: dict[str, dict[str, str]] = defaultdict(dict)

    for mod_name, tree in mod_trees.items():
        is_pkg = mod_is_pkg[mod_name]
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    local = alias.asname or alias.name.split(".")[0]
                    imports[mod_name][local] = (alias.name, None)
            elif isinstance(node, ast.ImportFrom):
                base_mod = (
                    _resolve_relative_module(mod_name, is_pkg, node.level, node.module)
                    if node.level > 0
                    else (node.module or "")
                )
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    local = alias.asname or alias.name
                    candidate_submod = (
                        f"{base_mod}.{alias.name}" if base_mod else alias.name
                    )
                    if candidate_submod in known_modules:
                        imports[mod_name][local] = (candidate_submod, None)
                    else:
                        imports[mod_name][local] = (base_mod, alias.name)

        # Collect top-level string constants, router definitions, and simple aliases (Assign + AnnAssign)
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Assign)
                and len(node.targets) == 1
                and isinstance(node.targets[0], ast.Name)
            ):
                target_var = node.targets[0].id
                val = node.value
            elif (
                isinstance(node, ast.AnnAssign)
                and isinstance(node.target, ast.Name)
                and node.value is not None
            ):
                target_var = node.target.id
                val = node.value
            else:
                continue
            if isinstance(val, ast.Constant) and isinstance(val.value, str):
                mod_str_consts[mod_name][target_var] = val.value
            elif isinstance(val, ast.Call):
                fn_name = (
                    val.func.id
                    if isinstance(val.func, ast.Name)
                    else val.func.attr if isinstance(val.func, ast.Attribute) else None
                )
                if fn_name in {"APIRouter", "FastAPI"}:
                    local_consts = {**constants, **mod_str_consts[mod_name]}
                    prefix = ""
                    for kw in val.keywords:
                        if kw.arg == "prefix":
                            resolved = _const_str(kw.value, local_consts)
                            if resolved is not None:
                                prefix = resolved
                    router_prefixes[(mod_name, target_var)] = prefix
            else:
                chain = _attr_chain(val)
                if chain:
                    aliases[mod_name][target_var] = chain

    def resolve_symbol(
        mod: str, chain: list[str], seen: set[tuple[str, tuple[str, ...]]] | None = None
    ) -> tuple[str, str]:
        """Resolve an expression like `foo.router` or `api_router` to canonical `(module, var)`."""
        if seen is None:
            seen = set()
        state = (mod, tuple(chain))
        if state in seen:
            return (mod, ".".join(chain))
        seen.add(state)

        head, *rest = chain
        if head in imports[mod]:
            target_mod, target_attr = imports[mod][head]
            if target_attr is None:
                # Imported module (e.g., `from app.api.endpoints import auth` -> `auth.router`)
                if rest:
                    return resolve_symbol(target_mod, rest, seen)
                return (target_mod, "router")
            # Imported attribute (e.g., `from app.api.endpoints.internal import callback_router`)
            new_chain = [target_attr, *rest]
            if target_mod in known_modules:
                return resolve_symbol(target_mod, new_chain, seen)
            return (target_mod, ".".join(new_chain))

        if not rest and head in aliases[mod]:
            return resolve_symbol(mod, aliases[mod][head], seen)

        return (mod, ".".join(chain))

    # Direct routes per router: router_routes[(mod, var)] = [(method, local_path)]
    router_routes: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    # Include edges: include_edges[parent_router] = [(child_router, edge_prefix)]
    include_edges: dict[tuple[str, str], list[tuple[tuple[str, str], str]]] = (
        defaultdict(list)
    )
    in_degree: dict[tuple[str, str], int] = defaultdict(int)
    all_routers: set[tuple[str, str]] = set(router_prefixes.keys())

    for mod_name, tree in mod_trees.items():
        local_consts = {**constants, **mod_str_consts[mod_name]}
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
                    owner_chain = _attr_chain(dec.func.value)
                    if not owner_chain:
                        continue
                    owner = resolve_symbol(mod_name, owner_chain)
                    all_routers.add(owner)
                    path_expr = (
                        dec.args[0]
                        if dec.args
                        else next(
                            (kw.value for kw in dec.keywords if kw.arg == "path"),
                            None,
                        )
                    )
                    local_path = _path_from_expr(path_expr, local_consts, mod_name)
                    for m in _extract_methods_from_call(attr, dec):
                        router_routes[owner].append((m, local_path))
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                attr = node.func.attr
                if attr == "add_api_route":
                    owner_chain = _attr_chain(node.func.value)
                    if not owner_chain:
                        continue
                    owner = resolve_symbol(mod_name, owner_chain)
                    all_routers.add(owner)
                    path_expr = (
                        node.args[0]
                        if node.args
                        else next(
                            (kw.value for kw in node.keywords if kw.arg == "path"),
                            None,
                        )
                    )
                    local_path = _path_from_expr(path_expr, local_consts, mod_name)
                    for m in _extract_methods_from_call("api_route", node):
                        router_routes[owner].append((m, local_path))
                elif attr == "include_router" and node.args:
                    parent_chain = _attr_chain(node.func.value)
                    child_chain = _attr_chain(node.args[0])
                    if not parent_chain or not child_chain:
                        continue
                    parent = resolve_symbol(mod_name, parent_chain)
                    child = resolve_symbol(mod_name, child_chain)
                    edge_prefix = ""
                    for kw in node.keywords:
                        if kw.arg == "prefix":
                            resolved = _const_str(kw.value, local_consts)
                            if resolved is not None:
                                edge_prefix = resolved
                    include_edges[parent].append((child, edge_prefix))
                    in_degree[child] += 1
                    all_routers.add(parent)
                    all_routers.add(child)

    routes: set[str] = set()

    def walk_router(
        router: tuple[str, str], prefix_so_far: str, stack: set[tuple[str, str]]
    ) -> None:
        if router in stack:
            return
        stack.add(router)
        own_prefix = router_prefixes.get(router, "")
        effective_prefix = prefix_so_far + own_prefix
        for method, local_path in router_routes.get(router, []):
            full_path = _normalize_path(effective_prefix, local_path)
            routes.add(f"{method} {full_path}")
        for child, edge_prefix in include_edges.get(router, []):
            walk_router(child, effective_prefix + edge_prefix, stack)
        stack.remove(router)

    roots = [r for r in all_routers if in_degree[r] == 0]
    for root in sorted(roots):
        walk_router(root, "", set())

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
                    "comment": "Frozen legacy Python FastAPI routes ('<METHOD> <full_path>'). Refactoring filenames/handlers or deleting migrated routes is allowed; adding new Backend API routes or changing prefixes here is forbidden (implement in backend-rs/ instead).",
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
