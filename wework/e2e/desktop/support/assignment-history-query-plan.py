"""Compare the assignment-history SELECT plans on an isolated CI fixture."""

import json
import os
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session, load_only
from sqlalchemy.sql import Select
from sqlalchemy.sql.compiler import SQLCompiler
from sqlalchemy.sql.expression import ClauseElement, Executable

from app.models.delivery import (
    CloudProject,
    LoopItem,
    LoopItemComment,
    loop_datetime_is_unset,
)
from app.services.collaboration_human_assignments import _human_binding_items
from app.services.issue_assignments import (
    ASSIGNMENT_EVENT_TYPE,
    issue_assignment_service,
)


class Explain(Executable, ClauseElement):
    inherit_cache = False

    def __init__(self, statement: Select[Any], *, analyze: bool = False) -> None:
        self.statement = statement
        self.analyze = analyze


@compiles(Explain, "mysql")
def compile_explain(element: Explain, compiler: SQLCompiler, **kwargs: Any) -> str:
    prefix = "EXPLAIN ANALYZE " if element.analyze else "EXPLAIN FORMAT=JSON "
    return prefix + compiler.process(element.statement, **kwargs)


def replay_four_issue_plan(db: Session, backend_log: str) -> dict | None:
    """Analyze the most frequent observed batch on the cleanup snapshot."""
    batches = Counter(
        re.findall(
            r"assignment_history_four_issue_ids=([\w-]+(?:,[\w-]+){3})(?=\s|$)",
            Path(backend_log).read_text(encoding="utf-8", errors="replace"),
        )
    )
    if not batches:
        return None
    ids, occurrences = batches.most_common(1)[0]
    query = issue_assignment_service._assignment_history_query(db, ids.split(","))
    connection = db.connection()
    return {
        "observedOccurrences": occurrences,
        "optimizerEstimate": json.loads(
            connection.execute(Explain(query.statement)).scalar_one()
        ),
        "analyzedPlan": connection.execute(
            Explain(query.statement, analyze=True)
        ).scalar_one(),
    }


def compare_plans(db: Session, issue_ids: list[str]) -> dict:
    comment = LoopItemComment
    full = (
        db.query(comment)
        .filter(
            comment.loop_item_id.in_(issue_ids),
            loop_datetime_is_unset(comment.deleted_at),
            comment.metadata_json["event_type"].as_string() == ASSIGNMENT_EVENT_TYPE,
        )
        .order_by(comment.created_at, comment.id)
    )
    narrow = full.options(
        load_only(
            comment.loop_item_id,
            comment.created_by_user_id,
            comment.description,
            comment.created_at,
            comment.updated_at,
            comment.metadata_json,
            raiseload=True,
        )
    )
    current = issue_assignment_service._assignment_history_query(db, issue_ids)
    connection = db.connection()
    return {
        "issueCount": len(issue_ids),
        "fullProjection": json.loads(
            connection.execute(Explain(full.statement)).scalar_one()
        ),
        "narrowProjection": json.loads(
            connection.execute(Explain(narrow.statement)).scalar_one()
        ),
        "currentQuery": json.loads(
            connection.execute(Explain(current.statement)).scalar_one()
        ),
    }


def main() -> None:
    url = make_url(os.environ["WEWORK_E2E_DATABASE_URL"])
    if url.host != "127.0.0.1" or not (url.database or "").startswith("wework_e2e_"):
        raise ValueError("Assignment plans require isolated E2E MySQL")
    project_id, user_id_arg, backend_log = sys.argv[1:]
    user_id = int(user_id_arg)
    engine = create_engine(url)
    with Session(engine) as db:
        connection = db.connection()
        connection.exec_driver_sql(
            "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY"
        )
        indexes = connection.exec_driver_sql("SHOW INDEX FROM loop_items").mappings()
        relevant_fields = ("Key_name", "Seq_in_index", "Column_name", "Visible")
        index_columns = [
            {field: row[field] for field in relevant_fields if field in row}
            for row in indexes
        ]
        project = db.get(CloudProject, project_id)
        candidates = (
            db.query(LoopItem)
            .filter(
                LoopItem.cloud_project_id == project_id,
                LoopItem.assignee_user_id == user_id,
                loop_datetime_is_unset(LoopItem.deleted_at),
            )
            .order_by(LoopItem.created_at, LoopItem.id)
            .limit(100)
            .all()
        )
        projects = [project] if project is not None else []
        issue_ids = [
            issue.id for issue in _human_binding_items(candidates, projects, user_id)
        ]
        result = {
            "measurement": "optimizer estimates",
            "batchSource": "eligible project fixture issues, capped at 100 candidates",
            "candidateCount": len(candidates),
            "eligibleIssueCount": len(issue_ids),
            "indexes": index_columns,
        }
        if issue_ids:
            result["single"] = compare_plans(db, issue_ids[:1])
        if len(issue_ids) > 1:
            result["batch"] = compare_plans(db, issue_ids)
        result["observedFourIssueReplay"] = replay_four_issue_plan(db, backend_log)
        print(json.dumps(result))


if __name__ == "__main__":
    main()
