"""Compare assignment-history SELECT plans on an isolated CI fixture."""

import json
import os
import sys

from sqlalchemy import bindparam, create_engine, text
from sqlalchemy.engine import make_url

UNSET = "(deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))"


def compare_plans(db, issue_ids: list[str]) -> dict:
    # Mirror assignment_query in project-coordination/src/loop_tasks/loop_repository.rs.
    narrow = "id, resource_type, loop_item_id, description, created_by_user_id, metadata, created_at, updated_at"

    def plan(columns, hint=""):
        query = text(
            f"""
            EXPLAIN FORMAT=JSON SELECT {hint} {columns} FROM loop_items
            WHERE loop_item_id IN :ids AND {UNSET}
              AND CASE JSON_EXTRACT(metadata, '$."event_type"') WHEN 'null' THEN NULL
                  ELSE JSON_UNQUOTE(JSON_EXTRACT(metadata, '$."event_type"')) END = 'assignment'
              AND resource_type IN ('comment')
            ORDER BY created_at, id
        """
        ).bindparams(bindparam("ids", expanding=True))
        return json.loads(db.execute(query, {"ids": issue_ids}).scalar_one())

    hint = (
        "/*+ JOIN_INDEX(loop_items ix_loop_items_loop_item_id) */"
        if len(issue_ids) > 1
        else ""
    )
    return {
        "issueCount": len(issue_ids),
        "fullProjection": plan("*"),
        "narrowProjection": plan(narrow),
        "currentQuery": plan(narrow, hint),
    }


def main() -> None:
    url = make_url(os.environ["WEWORK_E2E_DATABASE_URL"])
    if url.host != "127.0.0.1" or not (url.database or "").startswith("wework_e2e_"):
        raise ValueError("Assignment plans require isolated E2E MySQL")
    project_id, user_id_arg = sys.argv[1:]
    with create_engine(url).connect() as db:
        db.exec_driver_sql("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
        indexes = db.exec_driver_sql("SHOW INDEX FROM loop_items").mappings()
        fields = ("Key_name", "Seq_in_index", "Column_name", "Visible")
        index_columns = [
            {key: row[key] for key in fields if key in row} for row in indexes
        ]
        project = db.execute(
            text(
                "SELECT metadata FROM loop_items WHERE id=:id AND resource_type='project'"
            ),
            dict(id=project_id),
        ).first()
        candidates = db.execute(
            text(
                f"""
            SELECT id, metadata FROM loop_items
            WHERE resource_type='task' AND cloud_project_id=:id AND assignee_user_id=:user AND {UNSET}
            ORDER BY created_at, id LIMIT 100
        """
            ),
            dict(id=project_id, user=int(user_id_arg)),
        ).all()

        def metadata(row):
            data = json.loads(row.metadata or "{}")
            return data if isinstance(data, dict) else {}

        issue_ids = []
        if project and metadata(project).get("task_provider") not in (
            "github",
            "gitlab",
            "dingtalk_aitable",
        ):
            for row in candidates:
                data = metadata(row)
                if not any(
                    data.get(key)
                    for key in ("workflow", "external_index", "external_shadow")
                ):
                    issue_ids.append(row.id)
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
        print(json.dumps(result))


if __name__ == "__main__":
    main()
