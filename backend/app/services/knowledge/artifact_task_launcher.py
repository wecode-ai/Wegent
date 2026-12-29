# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Launch knowledge Artifact generation through the existing agent runtime."""

from dataclasses import dataclass

from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.constants import CLIENT_ORIGIN_FRONTEND
from app.ipc import launch as task_ipc
from app.models.user import User
from app.schemas.knowledge_artifact import KnowledgeArtifactType
from app.services.knowledge.selected_documents import enrich_artifact_request


@dataclass(frozen=True)
class ArtifactSessionParams:
    message: str
    title: str
    knowledge_base_id: int
    task_name: str
    document_ids: list[int]
    artifact_id: str
    attempt: int
    source: str = "knowledge_artifact"
    client_origin: str = CLIENT_ORIGIN_FRONTEND


class ArtifactTaskConfigurationError(RuntimeError):
    """Raised when the configured Artifact agent cannot be used."""


@dataclass(frozen=True)
class ArtifactTaskLaunchResult:
    """Identifiers needed to reconcile a generated Artifact."""

    task_id: int
    assistant_subtask_id: int


class ArtifactTaskLauncher:
    """Create and dispatch a Task for one Artifact."""

    def __init__(
        self,
        db: Session,
        user: User,
    ) -> None:
        self.db = db
        self.user = user

    async def launch(
        self,
        *,
        artifact_id: str,
        attempt: int,
        artifact_type: KnowledgeArtifactType,
        title: str,
        knowledge_base_id: int,
        document_ids: list[int],
        instruction: str | None,
        prepared_team: task_ipc.Agent | None = None,
    ) -> ArtifactTaskLaunchResult:
        """Create the agent session, bind sources, and schedule execution."""
        team = prepared_team or await self.preflight()
        message = self._build_prompt(artifact_type, instruction)
        params = ArtifactSessionParams(
            message=message,
            title=title
            or (
                "思维导图"
                if artifact_type == KnowledgeArtifactType.MIND_MAP
                else "简报"
            ),
            knowledge_base_id=knowledge_base_id,
            task_name=f"knowledge-artifact-{artifact_id}-{attempt}",
            artifact_id=artifact_id,
            attempt=attempt,
            document_ids=document_ids,
        )
        session = await task_ipc.knowledge_session(self.db, self.user, team, params)
        request = await task_ipc.execution_request(
            session, team.id, self.user.id, message
        )
        enrich_artifact_request(self.db, request, knowledge_base_id, document_ids)
        await task_ipc.dispatch(request)
        return ArtifactTaskLaunchResult(
            task_id=session.task_id,
            assistant_subtask_id=session.assistant_subtask_id,
        )

    async def preflight(self) -> task_ipc.Agent:
        """Validate the execution configuration without creating records."""
        config = (settings.DEFAULT_TEAM_KNOWLEDGE or "").strip()
        if not config:
            raise ArtifactTaskConfigurationError(
                "DEFAULT_TEAM_KNOWLEDGE is not configured"
            )
        name, separator, namespace = config.partition("#")
        name = name.strip()
        namespace = namespace.strip() if separator else "default"
        if not name:
            raise ArtifactTaskConfigurationError("DEFAULT_TEAM_KNOWLEDGE is invalid")

        try:
            return await task_ipc.knowledge_preflight(
                self.user.id, name, namespace or "default"
            )
        except ValueError as exc:
            raise ArtifactTaskConfigurationError(str(exc)) from exc

    @staticmethod
    def _build_prompt(
        artifact_type: KnowledgeArtifactType,
        instruction: str | None,
    ) -> str:
        extra = instruction.strip() if instruction else "无额外要求"
        if artifact_type == KnowledgeArtifactType.BRIEFING:
            return (
                "请严格基于已选择的知识库文档生成一份结构清晰的中文简报。"
                "使用 Markdown 输出，包含核心结论、关键依据和下一步行动。"
                "不要输出 Markdown 代码围栏，也不要引入材料之外的事实。\n\n"
                f"补充要求：{extra}"
            )
        return (
            "请严格基于已选择的知识库文档生成一张结构化思维导图。"
            "最终答案只能包含一个 JSON 对象，不要使用 Markdown 代码围栏，"
            "不要添加解释文字。JSON 格式必须为："
            '{"schema_version":1,"root_id":"node-1","nodes":['
            '{"id":"node-1","parent_id":null,"title":"根主题","summary":"简要说明"},'
            '{"id":"node-2","parent_id":"node-1","title":"子主题","summary":"简要说明"}'
            "]}。节点 ID 必须唯一；只能有一个根节点；所有其他节点必须引用已存在的"
            "父节点；最多 200 个节点，层级不超过 6 层。"
            "节点标题应简洁、具体，summary 用于补充该节点的含义。\n\n"
            f"补充要求：{extra}"
        )
