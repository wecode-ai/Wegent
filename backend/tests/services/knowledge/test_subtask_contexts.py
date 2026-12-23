"""Knowledge contexts are shared by tool calls and the legacy context API."""

from app.models.subtask_context import ContextStatus
from app.schemas.subtask_context import KnowledgeBaseContextCreate
from app.services.context import context_service
from app.services.knowledge import subtask_contexts


def test_tool_results_survive_cross_service_updates(test_db, test_user):
    context = context_service.create_knowledge_base_context(
        test_db,
        test_user.id,
        KnowledgeBaseContextCreate(knowledge_id=17, name="Handbook", document_count=2),
        subtask_id=3,
    )
    subtask_contexts.update_knowledge_base_retrieval_result(
        test_db,
        context.id,
        "Opening hours",
        [{"document_name": "Library"}],
        "rag_retrieval",
        "When?",
        1,
    )
    context_service.update_knowledge_base_kb_head_result(
        test_db, context.id, [9, 10], offset=5, limit=20
    )
    result = subtask_contexts.get_knowledge_base_context_by_subtask_and_kb_id(
        test_db, 3, 17
    )
    assert result.id == context.id
    assert result.type_data["document_count"] == 2
    assert result.type_data["rag_result"]["retrieval_count"] == 1
    assert result.type_data["kb_head_result"]["usage_count"] == 1
    assert context_service.build_knowledge_base_text_prefix(result) == (
        "[Knowledge Base - Handbook]:\n(Sources: Library)\nOpening hours"
    )
    assert subtask_contexts.metadata_for_subtasks(test_db, [3]) == [
        {"kb_id": 17, "kb_name": "Handbook"}
    ]


def test_empty_context_becomes_ready_after_document_read(test_db, test_user):
    context = subtask_contexts.create_knowledge_base_context_with_result(
        test_db, 4, 18, test_user.id, "rag", {"chunks_count": 0}, "Guide"
    )
    assert context.status == ContextStatus.EMPTY.value
    assert context_service.get_knowledge_base_contexts_by_subtask(test_db, 4) == []
    assert context_service.get_knowledge_base_context_map_by_subtask(test_db, 4) == {
        18: context
    }
    subtask_contexts.update_knowledge_base_kb_head_result(test_db, context.id, [2])
    assert context_service.get_knowledge_base_contexts_by_subtask(test_db, 4) == [
        context
    ]
    context_service.mark_knowledge_base_context_failed(test_db, context.id, "failed")
    assert context.status == ContextStatus.FAILED.value
    assert context.error_message == "failed"
