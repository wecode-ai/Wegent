# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""API tests for Wework feedback submission."""

import io
import json
import uuid
from typing import BinaryIO, Callable
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from limits.storage import MemoryStorage
from limits.strategies import FixedWindowRateLimiter
from sqlalchemy.orm import Session

from app.api.endpoints import feedback as feedback_endpoint
from app.core.config import settings
from app.core.security import create_access_token
from app.models.delivery import (
    CloudProject,
    FeedbackReceiptIndex,
    LoopItem,
    LoopItemAttachment,
)
from app.models.kind import Kind
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.schemas.workspace import WorkspaceCreate
from app.services.loop_items.external_provider import external_loop_item_provider
from app.services.workspaces.service import workspace_service
from tests.utils.collaboration import authorize_project


class FeedbackStorage:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    def put_stream(
        self,
        object_key: str,
        stream: BinaryIO,
        length: int,
        content_type: str,
    ) -> None:
        self.objects[object_key] = stream.read(length)

    def remove_objects(self, object_keys: list[str]) -> None:
        for object_key in object_keys:
            self.objects.pop(object_key, None)

    def get_bytes(self, object_key: str, max_bytes: int | None = None) -> bytes:
        content = self.objects[object_key]
        return content if max_bytes is None else content[:max_bytes]


@pytest.fixture
def feedback_project(test_db: Session, test_user: User) -> CloudProject:
    public_id = str(uuid.uuid4())
    project = CloudProject(
        public_id=public_id,
        project_key="FEEDBACK",
        name="Wework feedback",
        description="",
        created_by_user_id=test_user.id,
        storage_prefix=f"projects/{public_id}",
    )
    authorize_project(test_db, project)
    test_db.add(project)
    test_db.commit()
    test_db.refresh(project)
    return project


@pytest.fixture
def feedback_storage(monkeypatch: pytest.MonkeyPatch) -> FeedbackStorage:
    storage = FeedbackStorage()
    monkeypatch.setattr("app.services.loop_items.service.delivery_storage", storage)
    return storage


def _feedback_form(report_id: str, title: str) -> dict[str, str]:
    return {
        "report_id": report_id,
        "title": title,
        "description": "The send button remained disabled.",
        "context": json.dumps({"taskId": "task-1", "version": "1.2.3"}),
    }


# def test_submit_feedback_creates_board_item_for_feedback_project_owner(
#     test_client: TestClient,
#     test_db: Session,
#     test_user: User,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(
#         settings, "WEWORK_FEEDBACK_PROJECT_ID", str(feedback_project.id)
#     )

#     response = test_client.post(
#         "/api/v1/feedback",
#         data=_feedback_form("WF-100", "Workbench stopped responding"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )

#     assert response.status_code == 201
#     assert response.json() == {
#         "report_id": "WF-100",
#         "project_id": str(feedback_project.id),
#         "item_id": "FEEDBACK-1",
#         "duplicate": False,
#     }
#     item = test_db.get(LoopItem, "FEEDBACK-1")
#     assert item is not None
#     assert item.created_by_user_id == test_user.id
#     assert item.status == "inbox"
#     metadata = item.metadata_json
#     assert metadata["tags"] == ["feedback", "wework"]
#     assert metadata["feedback_report_id"] == "WF-100"
#     assert metadata["status_history"][0]["trigger"] == "create"
#     assert metadata["status_history"][0]["to_status"] == "inbox"
#     assert metadata["assignment_history"][0]["action"] == "assign"
#     assert item.description == (
#         "The send button remained disabled.\n\nFeedback report: WF-100"
#     )
#     assert "taskId" not in item.description
#     assert list(feedback_storage.objects.values()) == [b"diagnostics"]


# @pytest.mark.parametrize("mode", ["authenticated", "selected", "group"])
# def test_feedback_does_not_grant_project_access(
#     mode: str,
#     test_token: str,
#     test_client: TestClient,
#     test_db: Session,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(
#         settings, "WEWORK_FEEDBACK_PROJECT_ID", str(feedback_project.id)
#     )
#     reporter = User(user_name="reporter", password_hash="unused", is_active=True)
#     test_db.add(reporter)
#     test_db.commit()
#     token = create_access_token(data={"sub": reporter.user_name})
#     headers = {"Authorization": f"Bearer {token}"}
#     path = f"/api/v1/cloud-projects/{feedback_project.id}/loop-items"
#     assert test_client.get(path, headers=headers).status_code == 404
#     restricted = test_client.post(
#         "/api/v1/feedback",
#         headers=headers,
#         data=_feedback_form("WF-OUTSIDE", "Restricted"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )
#     assert restricted.status_code == 403
#     groups = []
#     if mode == "group":
#         workspace = workspace_service.create(
#             test_db, reporter.id, WorkspaceCreate(name="Reporters")
#         )
#         groups.append(str(workspace.id))
#     scope = {
#         "mode": "selected" if groups else mode,
#         "user_ids": [reporter.id] if mode == "selected" else [],
#         "workspace_ids": groups,
#     }
#     project_url = f"/api/v1/cloud-projects/{feedback_project.id}"
#     update = {"version": feedback_project.version, "feedback_reporters": scope}
#     assert (
#         test_client.patch(project_url, headers=headers, json=update).status_code == 404
#     )
#     admin = {"Authorization": f"Bearer {test_token}"}
#     saved = test_client.patch(project_url, headers=admin, json=update)
#     assert saved.status_code == 200, saved.text
#     assert saved.json()["feedback_reporters"] == scope
#     schedule = Mock()
#     monkeypatch.setattr("app.core.async_utils.schedule_async_task", schedule)

#     response = test_client.post(
#         "/api/v1/feedback",
#         headers=headers,
#         data=_feedback_form("WF-OUTSIDE", "Feedback from a non-member"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )

#     assert response.status_code == 201, response.text
#     item = test_db.get(LoopItem, response.json()["item_id"])
#     assert item.created_by_user_id == reporter.id
#     assert not any(
#         len(call.args) > 1
#         and isinstance(call.args[1], dict)
#         and call.args[1].get("kind") == "issue_participation"
#         for call in schedule.call_args_list
#     )
#     assert item.assignee_user_id is None
#     assert list(feedback_storage.objects.values()) == [b"diagnostics"]
#     assert test_client.get(path, headers=headers).status_code == 404
#     denied = test_client.post(path, headers=headers, json={"title": "Ordinary issue"})
#     assert denied.status_code == 404
#     revoked = test_client.patch(
#         project_url,
#         headers=admin,
#         json={
#             "version": saved.json()["version"],
#             "feedback_reporters": {"mode": "members"},
#         },
#     )
#     assert revoked.status_code == 200
#     retry = test_client.post(
#         "/api/v1/feedback",
#         headers=headers,
#         data=_feedback_form("WF-OUTSIDE", "Retry after revocation"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )
#     assert retry.status_code == 403


# def test_submit_feedback_keeps_large_diagnostic_context_out_of_description(
#     test_client: TestClient,
#     test_db: Session,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(
#         settings, "WEWORK_FEEDBACK_PROJECT_ID", str(feedback_project.id)
#     )
#     form = _feedback_form("WF-LARGE", "Large diagnostics")
#     form["context"] = json.dumps({"runtimeLogs": "x" * 100_000})

#     response = test_client.post(
#         "/api/v1/feedback",
#         data=form,
#         files={"bundle": ("feedback.zip", b"full diagnostics", "application/zip")},
#     )

#     assert response.status_code == 201
#     item = test_db.get(LoopItem, "FEEDBACK-1")
#     assert item is not None
#     assert item.description == (
#         "The send button remained disabled.\n\nFeedback report: WF-LARGE"
#     )
#     assert list(feedback_storage.objects.values()) == [b"full diagnostics"]


# def test_submit_feedback_is_idempotent_per_project_owner_and_report(
#     test_client: TestClient,
#     test_db: Session,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(
#         settings, "WEWORK_FEEDBACK_PROJECT_ID", str(feedback_project.id)
#     )
#     request = _feedback_form("WF-RETRY", "Repeated feedback")
#     files = {"bundle": ("feedback.zip", b"diagnostics", "application/zip")}

#     first = test_client.post("/api/v1/feedback", data=request, files=files)
#     grant = (
#         test_db.query(ResourceMember)
#         .filter_by(
#             resource_type="CloudProject",
#             resource_id=int(feedback_project.id),
#             entity_type="user",
#             entity_id=str(feedback_project.created_by_user_id),
#         )
#         .one()
#     )
#     successor = User(user_name="successor", password_hash="unused", is_active=True)
#     test_db.add(successor)
#     test_db.flush()
#     test_db.get(Kind, feedback_project.workspace_id).user_id = successor.id
#     grant.role = "Viewer"
#     test_db.commit()
#     second = test_client.post("/api/v1/feedback", data=request, files=files)

#     assert first.status_code == 201
#     assert second.status_code == 201
#     assert first.json()["item_id"] == second.json()["item_id"]
#     assert first.json()["duplicate"] is False
#     assert second.json()["duplicate"] is True
#     assert test_db.query(LoopItem).filter(LoopItem.id == "FEEDBACK-1").count() == 1
#     assert len(feedback_storage.objects) == 1

#     feedback_project.metadata_json = {
#         **feedback_project.metadata_json,
#         "feedback_reporters": {"mode": "authenticated"},
#     }
#     test_db.commit()
#     denied = test_client.post(
#         "/api/v1/feedback", data=_feedback_form("WF-NEW", "New report"), files=files
#     )
#     assert denied.status_code == 403


# def test_submit_feedback_rate_limits_anonymous_callers_by_ip(
#     test_client: TestClient,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(
#         settings, "WEWORK_FEEDBACK_PROJECT_ID", str(feedback_project.id)
#     )
#     storage = MemoryStorage()
#     monkeypatch.setattr(feedback_endpoint.limiter, "_storage", storage)
#     monkeypatch.setattr(
#         feedback_endpoint.limiter,
#         "_limiter",
#         FixedWindowRateLimiter(storage),
#     )
#     monkeypatch.setattr(feedback_endpoint.limiter, "enabled", True)

#     for _ in range(6):
#         assert test_client.post("/api/v1/feedback?preview=true").status_code == 200

#     responses = [
#         test_client.post(
#             "/api/v1/feedback",
#             data=_feedback_form(f"WF-RATE-{index}", f"Rate limit {index}"),
#             files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#         )
#         for index in range(6)
#     ]

#     assert [response.status_code for response in responses[:5]] == [201] * 5
#     assert responses[5].status_code == 429


# def test_preview_feedback_resolves_the_manual_destination_without_creating_an_item(
#     test_client: TestClient,
#     test_db: Session,
#     feedback_project: CloudProject,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     url = "/api/v1/feedback?preview=true"
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", "")

#     assert test_client.post(url).json() == {"state": "unconfigured"}

#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", "999999999")
#     assert test_client.post(url).status_code == 503

#     project_id = str(feedback_project.id)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", project_id)
#     before = (
#         test_db.query(LoopItem).filter_by(cloud_project_id=feedback_project.id).count()
#     )

#     response = test_client.post(url)

#     assert response.status_code == 200
#     assert response.json() == {"state": "configured", "project_id": project_id}
#     assert (
#         test_db.query(LoopItem).filter_by(cloud_project_id=feedback_project.id).count()
#         == before
#     )


# def test_submit_text_feedback_checks_the_reviewed_destination(
#     test_client: TestClient,
#     test_db: Session,
#     feedback_project: CloudProject,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     project_id = str(feedback_project.id)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", project_id)
#     data = _feedback_form("WF-AI", "Unable to repair")

#     rejected = test_client.post(
#         "/api/v1/feedback", data={**data, "expected_project_id": "999999999"}
#     )
#     accepted = test_client.post(
#         "/api/v1/feedback", data={**data, "expected_project_id": project_id}
#     )

#     assert rejected.status_code == 409
#     assert accepted.status_code == 201
#     receipt = accepted.json()
#     assert receipt["project_id"] == project_id
#     assert receipt["duplicate"] is False
#     item = test_db.get(LoopItem, receipt["item_id"])
#     assert item is not None
#     assert item.title == "Unable to repair"
#     assert item.cloud_project_id == feedback_project.id


# def test_submit_feedback_reports_unavailable_channel_when_not_configured(
#     test_client: TestClient,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", "")

#     response = test_client.post(
#         "/api/v1/feedback",
#         data=_feedback_form("WF-101", "Cannot submit"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )

#     assert response.status_code == 503
#     assert response.json()["detail"] == "反馈通道异常，请联系开发者"


# def test_submit_feedback_reports_unavailable_channel_when_project_is_missing(
#     test_client: TestClient,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", "999999999")

#     response = test_client.post(
#         "/api/v1/feedback",
#         data=_feedback_form("WF-MISSING", "Cannot submit"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )

#     assert response.status_code == 503
#     assert response.json()["detail"] == "反馈通道异常，请联系开发者"


# def test_archived_feedback_board_rejects_open_submission(
#     test_client: TestClient,
#     test_db: Session,
#     test_token: str,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     feedback_project.status = "archived"
#     feedback_project.metadata_json = {
#         **feedback_project.metadata_json,
#         "feedback_reporters": {"mode": "authenticated"},
#     }
#     test_db.commit()
#     monkeypatch.setattr(
#         settings, "WEWORK_FEEDBACK_PROJECT_ID", str(feedback_project.id)
#     )

#     response = test_client.post(
#         "/api/v1/feedback",
#         headers={"Authorization": f"Bearer {test_token}"},
#         data=_feedback_form("WF-ARCHIVED", "Archived board"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )

#     assert response.status_code == 503
#     assert (
#         not test_db.query(LoopItem)
#         .filter_by(cloud_project_id=feedback_project.id)
#         .first()
#     )
#     assert not feedback_storage.objects


# @pytest.mark.parametrize("signed_in", [False, True])
# def test_submit_feedback_uses_gitlab_issue_provider_and_uploads_bundle(
#     signed_in: bool,
#     test_client: TestClient,
#     test_db: Session,
#     test_user: User,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     public_id = str(uuid.uuid4())
#     project = CloudProject(
#         public_id=public_id,
#         project_key="GLFEEDBACK",
#         name="GitLab feedback",
#         description="",
#         created_by_user_id=test_user.id,
#         storage_prefix=f"projects/{public_id}",
#         metadata_json={"task_provider": "gitlab", "provider_config": {}},
#     )
#     authorize_project(test_db, project)
#     test_db.add(project)
#     test_db.commit()
#     test_db.refresh(project)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", str(project.id))

#     def create_issue(
#         _project: CloudProject, title: str, description: str, labels: list[str]
#     ) -> dict[str, object]:
#         return {
#             "iid": 7,
#             "title": title,
#             "description": description,
#             "labels": labels,
#             "state": "opened",
#             "created_at": "2026-08-07T00:00:00Z",
#             "updated_at": "2026-08-07T00:00:00Z",
#         }

#     monkeypatch.setattr(external_loop_item_provider, "_create_issue", create_issue)
#     monkeypatch.setattr(
#         external_loop_item_provider,
#         "list",
#         Mock(side_effect=AssertionError("New receipts must not list provider Issues")),
#     )
#     uploaded: dict[str, object] = {}

#     def attach(
#         _db: Session,
#         item_id: str,
#         user_id: int,
#         filename: str,
#         content_type: str,
#         source: BinaryIO,
#         max_size_bytes: int,
#         *,
#         before_publish: Callable[[], None],
#     ) -> dict[str, str]:
#         uploaded.update(
#             item_id=item_id,
#             user_id=user_id,
#             filename=filename,
#             content_type=content_type,
#             content=source.read(),
#             max_size_bytes=max_size_bytes,
#         )
#         before_publish()
#         return {"id": "gitlab-upload"}

#     monkeypatch.setattr(external_loop_item_provider, "attach_gitlab_upload", attach)

#     headers = {}
#     if signed_in:
#         reporter = User(user_name="reporter", password_hash="unused", is_active=True)
#         test_db.add(reporter)
#         test_db.commit()
#         token = create_access_token(data={"sub": reporter.user_name})
#         headers["Authorization"] = f"Bearer {token}"

#     response = test_client.post(
#         "/api/v1/feedback",
#         headers=headers,
#         data={
#             **_feedback_form("WF-GITLAB", "GitLab feedback"),
#             "receipt_token": "a" * 64,
#         },
#         files={"bundle": ("feedback.zip", b"gitlab diagnostics", "application/zip")},
#     )

#     assert response.status_code == 201
#     assert "attachment_error" not in response.json()
#     assert response.json()["item_id"] == "GLFEEDBACK-7"
#     assert "created_by_user_id" not in response.json()
#     assert uploaded == {
#         "item_id": "GLFEEDBACK-7",
#         "user_id": test_user.id,
#         "filename": "wework-feedback-WF-GITLAB.zip",
#         "content_type": "application/zip",
#         "content": b"gitlab diagnostics",
#         "max_size_bytes": settings.WEWORK_FEEDBACK_MAX_BUNDLE_SIZE_MB * 1024 * 1024,
#     }


# def test_submit_feedback_uses_github_issue_without_persisting_bundle(
#     test_client: TestClient,
#     test_db: Session,
#     test_user: User,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     public_id = str(uuid.uuid4())
#     project = CloudProject(
#         public_id=public_id,
#         project_key="GHFEEDBACK",
#         name="GitHub feedback",
#         description="",
#         created_by_user_id=test_user.id,
#         storage_prefix=f"projects/{public_id}",
#         metadata_json={"task_provider": "github", "provider_config": {}},
#     )
#     authorize_project(test_db, project)
#     test_db.add(project)
#     test_db.commit()
#     test_db.refresh(project)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", str(project.id))
#     monkeypatch.setattr(
#         external_loop_item_provider,
#         "create",
#         lambda _db, _project_id, _user_id, _user_name, _values, **_kwargs: {
#             "id": "GHFEEDBACK-9"
#         },
#     )
#     monkeypatch.setattr(external_loop_item_provider, "list", lambda *_args: [])

#     preview = test_client.post("/api/v1/feedback?preview=true")
#     assert preview.json()["accepts_bundle"] is False

#     def unexpected_gitlab_upload(*_args: object, **_kwargs: object) -> None:
#         raise AssertionError("GitHub feedback must not use the GitLab upload API")

#     monkeypatch.setattr(
#         external_loop_item_provider,
#         "attach_gitlab_upload",
#         unexpected_gitlab_upload,
#     )

#     response = test_client.post(
#         "/api/v1/feedback",
#         data=_feedback_form("WF-GITHUB", "GitHub feedback"),
#         files={"bundle": ("feedback.zip", b"github diagnostics", "application/zip")},
#     )

#     assert response.status_code == 201
#     assert response.json()["item_id"] == "GHFEEDBACK-9"
#     assert response.json()["attachment_error"] == "unsupported"
#     assert "created_by_user_id" not in response.json()
#     assert feedback_storage.objects == {}
#     assert test_db.query(LoopItem).filter(LoopItem.id == "GHFEEDBACK-9").count() == 0


# def test_submit_feedback_retries_after_provider_failure(
#     test_client: TestClient,
#     test_db: Session,
#     test_user: User,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     public_id = str(uuid.uuid4())
#     project = CloudProject(
#         public_id=public_id,
#         project_key="RETRYFB",
#         name="Retry feedback",
#         description="",
#         created_by_user_id=test_user.id,
#         storage_prefix=f"projects/{public_id}",
#         metadata_json={"task_provider": "github", "provider_config": {}},
#     )
#     authorize_project(test_db, project)
#     test_db.add(project)
#     test_db.commit()
#     test_db.refresh(project)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", str(project.id))
#     monkeypatch.setattr(external_loop_item_provider, "list", lambda *_args: [])

#     def fail_create(*_args: object, **_kwargs: object) -> dict[str, object]:
#         raise HTTPException(502, "provider failed")

#     monkeypatch.setattr(external_loop_item_provider, "create", fail_create)
#     first = test_client.post(
#         "/api/v1/feedback",
#         data=_feedback_form("WF-PROVIDER-RETRY", "Retry provider"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )

#     assert first.status_code == 502

#     monkeypatch.setattr(
#         external_loop_item_provider,
#         "create",
#         lambda *_args, **_kwargs: {"id": "RETRYFB-3"},
#     )
#     second = test_client.post(
#         "/api/v1/feedback",
#         data=_feedback_form("WF-PROVIDER-RETRY", "Retry provider"),
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )

#     assert second.status_code == 201
#     assert second.json()["item_id"] == "RETRYFB-3"


def test_gitlab_feedback_bundle_uses_project_upload_and_updates_issue(
    test_db: Session,
    test_user: User,
    test_admin_user: User,
    feedback_project: CloudProject,
    feedback_storage: FeedbackStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    feedback_project.created_by_user_id = test_admin_user.id
    feedback_project.metadata_json = {
        "visibility": "public",
        "task_provider": "gitlab",
        "provider_config": {},
    }
    monkeypatch.setattr(
        external_loop_item_provider,
        "_resolve_project",
        lambda _db, _item_id: (feedback_project, 7),
    )
    monkeypatch.setattr(
        "app.services.loop_items.external_provider.delivery_storage",
        feedback_storage,
    )
    monkeypatch.setattr(
        external_loop_item_provider,
        "_get_issue",
        lambda _project, _number: {
            "description": "Feedback report: WF-UPLOAD\nMissing wework-feedback-WF-UPLOAD.zip"
        },
    )
    monkeypatch.setattr(
        external_loop_item_provider, "_repository", lambda _project: "group/project"
    )
    request: dict[str, object] = {}

    def upload(
        _project: CloudProject, method: str, path: str, **kwargs: object
    ) -> dict:
        assert (
            not test_db.in_transaction()
        ), "GitLab uploads must release the database connection"
        files = kwargs["files"]
        assert isinstance(files, dict)
        filename, source, content_type = files["file"]
        request.update(
            method=method,
            path=path,
            filename=filename,
            content=source.read(),
            content_type=content_type,
        )
        return {"markdown": "[wework-feedback-WF-UPLOAD.zip](/uploads/bundle.zip)"}

    monkeypatch.setattr(external_loop_item_provider, "_request", upload)
    updates: list[tuple[int, dict[str, object]]] = []
    monkeypatch.setattr(
        external_loop_item_provider,
        "_update_issue",
        lambda _project, number, payload: updates.append((number, payload)),
    )
    test_db.commit()
    attachment = external_loop_item_provider.attach_gitlab_upload(
        test_db,
        "GLFEEDBACK-7",
        test_user.id,
        "wework-feedback-WF-UPLOAD.zip",
        "application/zip",
        io.BytesIO(b"diagnostics"),
        1024,
        before_publish=lambda: None,
    )

    assert request == {
        "method": "POST",
        "path": "/projects/group%2Fproject/uploads",
        "filename": "wework-feedback-WF-UPLOAD.zip",
        "content": b"diagnostics",
        "content_type": "application/zip",
    }
    assert updates[0][0] == 7
    description = str(updates[0][1]["description"])
    assert description.startswith(
        "Feedback report: WF-UPLOAD\nMissing wework-feedback-WF-UPLOAD.zip\n\n"
    )
    assert "[wework-feedback-WF-UPLOAD.zip](/uploads/bundle.zip)" in description
    assert "<!-- wegent-attachment:gitlab-" in description
    assert list(feedback_storage.objects.values()) == [b"diagnostics"]
    assert attachment is not None
    content, _, filename = external_loop_item_provider.attachment_content(
        test_db, str(attachment["id"]), test_user.id
    )
    assert content == b"diagnostics"
    assert filename == "bundle.zip"


# def test_anonymous_receipt_requires_proof_and_retries_only_the_attachment(
#     test_client: TestClient,
#     test_db: Session,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     project_id = str(feedback_project.id)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", project_id)
#     url = "/api/v1/feedback"
#     lookup = {"expected_project_id": project_id, "report_id": "WF-LOST"}
#     proof = {"receipt_token": "a" * 64}
#     form = {**lookup, **proof, "title": "Attachment retry"}
#     files = {"bundle": ("feedback.zip", b"diagnostics", "application/zip")}

#     with monkeypatch.context() as patch:
#         patch.setattr(
#             feedback_storage,
#             "put_stream",
#             Mock(side_effect=HTTPException(503, "Storage unavailable")),
#         )
#         first = test_client.post(url, data=form, files=files)
#     assert first.status_code == 201
#     assert first.json()["attachment_error"] == "failed"
#     assert first.json()["duplicate"] is False
#     item_id = first.json()["item_id"]
#     assert proof["receipt_token"] not in first.text

#     for credentials in [{}, {"receipt_token": "b" * 64}]:
#         unauthorized = test_client.post(
#             url + "?preview=true", data={**lookup, **credentials}
#         )
#         assert unauthorized.json() == {"state": "configured", "project_id": project_id}
#         rejected = test_client.post(
#             url, data={**lookup, **credentials, "title": "Other"}, files=files
#         )
#         assert rejected.status_code == 409
#     assert not feedback_storage.objects
#     receipt = test_client.post(url + "?preview=true", data={**lookup, **proof}).json()
#     assert receipt["item_id"] == item_id
#     assert receipt["attached"] is False

#     retry = test_client.post(url, data=form, files=files)
#     assert retry.json() == {
#         "project_id": project_id,
#         "report_id": "WF-LOST",
#         "item_id": item_id,
#         "duplicate": True,
#     }
#     assert (
#         test_client.post(url + "?preview=true", data={**lookup, **proof}).json()[
#             "attached"
#         ]
#         is True
#     )
#     assert (
#         test_db.query(LoopItem).filter_by(cloud_project_id=feedback_project.id).count()
#         == 1
#     )
#     assert list(feedback_storage.objects.values()) == [b"diagnostics"]


# def test_feedback_receipt_retains_size_error_after_lost_response(
#     test_client: TestClient,
#     feedback_project: CloudProject,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     project_id = str(feedback_project.id)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", project_id)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_MAX_BUNDLE_SIZE_MB", 0)
#     form = {
#         "expected_project_id": project_id,
#         "report_id": "WF-SIZE",
#         "receipt_token": "a" * 64,
#     }
#     result = test_client.post(
#         "/api/v1/feedback",
#         data={**form, "title": "Too large"},
#         files={"bundle": ("feedback.zip", b"diagnostics", "application/zip")},
#     )
#     assert result.status_code == 201
#     assert result.json()["attachment_error"] == "too_large"
#     receipt = test_client.post("/api/v1/feedback?preview=true", data=form).json()
#     assert receipt["item_id"] == result.json()["item_id"]
#     assert receipt["attached"] is False
#     assert receipt["attachment_error"] == "too_large"


def test_feedback_upload_claim_expires_and_fences_late_results(
    test_db: Session, feedback_project: CloudProject
) -> None:
    service = feedback_endpoint.feedback_service
    index = FeedbackReceiptIndex(
        id=uuid.uuid4().hex,
        cloud_project_id=feedback_project.id,
        name="FEEDBACK-1",
        status="pending",
        metadata_json={},
    )
    test_db.add(index)
    test_db.commit()
    first = service._claim_upload(test_db, index)
    assert first is not None and not test_db.in_transaction()
    with pytest.raises(HTTPException) as busy:
        service._claim_upload(test_db, index)
    assert busy.value.status_code == 503
    index.metadata_json = {"upload_until": 0}
    test_db.commit()
    retry = service._claim_upload(test_db, index)
    assert retry is not None and retry != first
    with pytest.raises(HTTPException) as publish:
        service._renew_upload(test_db, first)
    assert publish.value.status_code == 503
    service._finish_upload(test_db, retry, "attached")
    with pytest.raises(HTTPException) as stale:
        service._finish_upload(test_db, first, "failed")
    assert stale.value.status_code == 503
    test_db.refresh(index)
    assert index.status == "attached"


# def test_expired_upload_cannot_publish_a_second_attachment(
#     test_client: TestClient,
#     test_db: Session,
#     feedback_project: CloudProject,
#     feedback_storage: FeedbackStorage,
#     monkeypatch: pytest.MonkeyPatch,
# ) -> None:
#     project_id = str(feedback_project.id)
#     monkeypatch.setattr(settings, "WEWORK_FEEDBACK_PROJECT_ID", project_id)
#     form = {"report_id": "WF-SLOW", "title": "Slow upload", "receipt_token": "c" * 64}
#     original_put = feedback_storage.put_stream

#     def take_over(key: str, stream: BinaryIO, length: int, content_type: str) -> None:
#         assert not test_db.in_transaction()
#         original_put(key, stream, length, content_type)
#         # A different worker acquires the expired lease before this PUT returns.
#         index = (
#             test_db.query(FeedbackReceiptIndex)
#             .filter_by(cloud_project_id=project_id)
#             .one()
#         )
#         index.metadata_json = {**index.metadata_json, "upload_until": 0}
#         test_db.commit()
#         assert feedback_endpoint.feedback_service._claim_upload(test_db, index)

#     monkeypatch.setattr(feedback_storage, "put_stream", take_over)
#     response = test_client.post(
#         "/api/v1/feedback",
#         data=form,
#         files={"bundle": ("feedback.zip", b"stale", "application/zip")},
#     )
#     assert response.status_code == 503
#     assert not feedback_storage.objects
#     assert (
#         test_db.query(LoopItemAttachment).filter_by(loop_item_id="FEEDBACK-1").count()
#         == 0
#     )
#     assert (
#         test_db.query(FeedbackReceiptIndex)
#         .filter_by(cloud_project_id=project_id)
#         .one()
#         .status
#         == "uploading"
#     )
