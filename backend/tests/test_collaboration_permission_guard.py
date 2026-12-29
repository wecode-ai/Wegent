"""Guard the approved invariants and require executable coverage for each."""

import ast
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[2]
CONTRACT = ROOT / "docs/zh/wegent/developer-guide/collaboration-permissions.md"
# CP07/CP14: explicit participants across providers manage one Issue only.
# Only native assignments grant access. Project and execution rights stay separate.
# CP16: retain the runtime outcome after revocation without publishing or advancing.
APPROVED_CONTRACT_SHA256 = (
    "398b208ba9df33bef77d9aeed0a9bf521fa414db63b5396121ae5b117547e00e"
)


def test_approved_permission_contract_requires_explicit_review_to_change():
    rows = "\n".join(
        line for line in CONTRACT.read_text().splitlines() if line.startswith("| CP")
    )
    assert (
        hashlib.sha256(rows.encode()).hexdigest() == APPROVED_CONTRACT_SHA256
    ), "Changing a CP invariant requires explicit user approval and corresponding regression updates"


def test_every_permission_invariant_has_executable_regression_coverage():
    approved = set(re.findall(r"\| (CP\d{2}) \|", CONTRACT.read_text()))
    covered = set()
    for file in (ROOT / "backend-rs/tests/integration").glob("test_rust_*.py"):
        for node in ast.walk(ast.parse(file.read_text())):
            if isinstance(
                node, (ast.FunctionDef, ast.AsyncFunctionDef)
            ) and node.name.startswith("test_"):
                covered.update(
                    value.upper() for value in re.findall(r"cp\d{2}", node.name)
                )
    # Rust handlers own collaboration. Count only executable Rust tests,
    # including the MySQL tests that CI runs explicitly.
    named_tests = {
        "redaction_clears_private_agent_details_for_non_owners": "CP09",
        "revoked_or_replaced_coordination_cannot_publish": "CP16",
        "delivery_controls_when_claimed_work_can_be_terminalized": "CP16",
    }
    for crate in ("project-coordination", "be-server"):
        for file in (ROOT / "backend-rs" / crate / "src").rglob("*.rs"):
            for name in re.findall(
                r"(?m)^\s*#\[(?:tokio::)?test\]\s*(?:#\[ignore[^\n]*\]\s*)?"
                r"(?:async )?fn (\w+)\(",
                file.read_text(),
            ):
                covered.update(value.upper() for value in re.findall(r"cp\d{2}", name))
                if name in named_tests:
                    covered.add(named_tests.pop(name))
    assert not named_tests, f"Missing Rust regressions: {sorted(named_tests)}"
    assert approved == {f"CP{i:02d}" for i in range(1, 21)}
    assert (
        approved <= covered
    ), f"Missing contract coverage: {sorted(approved - covered)}"
