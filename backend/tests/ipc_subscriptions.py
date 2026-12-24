# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0


def install(monkeypatch):
    from sqlalchemy.orm.attributes import flag_modified

    from app.ipc import subscriptions
    from app.models.kind import Kind
    from app.models.subscription import BackgroundExecution

    def finish(db, *, execution_id, status, result_summary=None, error_message=None):
        """Project the Rust finish response into the in-memory Wiki test database."""
        execution = db.get(BackgroundExecution, execution_id)
        if execution is None:
            return False
        execution.status = status.value
        execution.result_summary = result_summary or ""
        execution.error_message = error_message or ""
        plan = db.get(Kind, execution.subscription_id)
        if plan:
            internal = plan.json.setdefault("_internal", {})
            internal["last_execution_status"] = status.value
            internal["last_execution_message"] = error_message or result_summary
            flag_modified(plan, "json")
        db.commit()
        return True

    monkeypatch.setattr(subscriptions, "finish", finish)
