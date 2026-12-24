# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Unified candidate planning and one-shot rerank across authorized groups."""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.services.rag import rerank
from app.services.rag.rerank_access import (
    validate_candidate_documents,
    verify_rerank_read_access,
)
from app.services.rag.rerank_policy import EffectiveRerankTarget
from app.services.rag.runtime_specs import QueryRuntimeSpec
from shared.knowledge_module.ranking import (
    dedupe_blocks,
    document_coverage_order,
    has_visible_content,
    interleave_by_library,
    mark_rerank_order,
    select_final_records,
    validate_candidate_provenance,
)
from shared.models.knowledge_runtime_protocol import (
    MAX_CANDIDATE_GROUPS,
    MAX_CANDIDATE_RECORDS,
    RemoteCandidateResponse,
)

logger = logging.getLogger(__name__)


async def _run_bounded_thread(
    func: Callable[..., Any], timeout: float, *args: Any
) -> Any:
    """Run blocking authorization/planning work without exceeding the rank budget."""
    if timeout <= 0:
        raise asyncio.TimeoutError()
    loop = asyncio.get_running_loop()
    future = loop.run_in_executor(None, func, *args)
    try:
        return await asyncio.wait_for(asyncio.shield(future), timeout)
    except asyncio.TimeoutError:
        future.add_done_callback(_consume_exception)
        raise


def _consume_exception(done: Any) -> None:
    if not done.cancelled():
        done.exception()


@dataclass(frozen=True)
class RankPlan:
    windows: dict[int, int]
    send: int
    limit: int
    distinct: bool
    scopes_by_kb: dict[int, set[int] | None]
    kb_order: list[int]


class ByteBudget:
    """Shared response-size budget across all candidate groups."""

    def __init__(self, limit: int | None = None) -> None:
        self.remaining = (
            settings.KNOWLEDGE_RERANK_MAX_RUNTIME_RESPONSE_BYTES
            if limit is None
            else limit
        )

    def consume(self, size: int) -> bool:
        self.remaining -= size
        return self.remaining >= 0


def _spec_floors(
    specs: Sequence[QueryRuntimeSpec],
    kb_configs: Mapping[int, Mapping[str, Any]],
) -> dict[int, int] | None:
    floors: dict[int, int] = {}
    for spec in specs:
        overrides = {
            item.knowledge_base_id: item.retrieval_config.model_dump(exclude_unset=True)
            for item in spec.knowledge_base_retrieval_overrides
        }
        for kb_id in spec.knowledge_base_ids:
            if kb_id in floors:
                return None
            config = kb_configs.get(kb_id, {}).get("retrievalConfig") or {}
            if not isinstance(config, Mapping):
                return None
            target = overrides.get(kb_id, {})
            top_k = target.get("top_k", config.get("top_k"))
            if top_k is None:
                top_k = 20
            if type(top_k) is not int or top_k < 1:
                return None
            floors[kb_id] = top_k
    return floors


def _scopes_by_kb(
    specs: Sequence[QueryRuntimeSpec],
) -> dict[int, set[int] | None]:
    scopes: dict[int, set[int] | None] = {}
    for spec in specs:
        allowed = (
            set(spec.scope.document_ids)
            if spec.scope is not None and spec.scope.document_ids is not None
            else None
        )
        for kb_id in spec.knowledge_base_ids:
            scopes[kb_id] = allowed
    return scopes


def build_plan(
    specs: Sequence[QueryRuntimeSpec],
    kb_configs: Mapping[int, Mapping[str, Any]],
    *,
    capacity: int,
) -> RankPlan | None:
    """Allocate one global candidate window budget across every library."""
    if not specs or len(specs) > MAX_CANDIDATE_GROUPS:
        return None
    first = specs[0]
    if any(
        spec.query != first.query
        or spec.max_results != first.max_results
        or spec.deduplicate_by_document != first.deduplicate_by_document
        for spec in specs
    ):
        return None
    floors = _spec_floors(specs, kb_configs)
    if floors is None or not floors or len(floors) > MAX_CANDIDATE_GROUPS:
        return None
    limit = first.max_results
    if type(limit) is not int or limit < 1 or limit > MAX_CANDIDATE_RECORDS:
        return None
    count = len(floors)
    if sum(floors.values()) > MAX_CANDIDATE_RECORDS:
        return None
    send = min(capacity, 100, max(4 * limit, count))
    if send < max(count, limit, 2):
        return None
    distinct = first.deduplicate_by_document
    kb_order = list(floors)
    windows = dict(floors)
    remaining = MAX_CANDIDATE_RECORDS - sum(windows.values())
    caps = {
        kb_id: max(
            floors[kb_id],
            send,
            min(limit * 4, MAX_CANDIDATE_RECORDS) if distinct else 1,
        )
        for kb_id in kb_order
    }
    while remaining > 0:
        progressed = False
        for kb_id in kb_order:
            if remaining <= 0:
                break
            if windows[kb_id] < caps[kb_id]:
                windows[kb_id] += 1
                remaining -= 1
                progressed = True
        if not progressed:
            break
    return RankPlan(
        windows=windows,
        send=send,
        limit=limit,
        distinct=distinct,
        scopes_by_kb=_scopes_by_kb(specs),
        kb_order=kb_order,
    )


def _load_kb_configs(
    db: Session, knowledge_base_ids: list[int]
) -> dict[int, Mapping[str, Any]] | None:
    rows = (
        db.query(Kind.id, Kind.json)
        .filter(
            Kind.id.in_(knowledge_base_ids),
            Kind.kind == "KnowledgeBase",
            Kind.is_active.is_(True),
        )
        .all()
    )
    configs = {kb_id: ((data or {}).get("spec") or {}) for kb_id, data in rows}
    if set(configs) != set(knowledge_base_ids):
        return None
    return configs


def _prepare(
    session_factory: Callable[[], Session],
    specs: Sequence[QueryRuntimeSpec],
    actor: int,
    task_id: int | None,
    subtask_id: int | None,
    execution_subtask_id: int | None,
) -> tuple[EffectiveRerankTarget, RankPlan] | None:
    from app.services.rag.rerank_policy import (
        effective_rerank_target,
        system_rerank_enabled,
    )

    with session_factory() as db:
        if not system_rerank_enabled(db):
            return None
        verify_rerank_read_access(
            db,
            user_id=actor,
            specs=specs,
            task_id=task_id,
            refresh_specs=True,
        )
        target = effective_rerank_target(
            db,
            user_id=actor,
            task_id=task_id,
            subtask_id=subtask_id,
            execution_subtask_id=execution_subtask_id,
        )
        if target is None:
            return None
        kb_order = list(
            dict.fromkeys(kb_id for spec in specs for kb_id in spec.knowledge_base_ids)
        )
        configs = _load_kb_configs(db, kb_order)
        if configs is None:
            return None
        plan = build_plan(specs, configs, capacity=target.endpoint.capacity)
        if plan is None:
            return None
        return target, plan


def _specs_eligible(specs: Sequence[QueryRuntimeSpec], actor: int) -> bool:
    if not specs:
        return False
    for spec in specs:
        if (
            spec.route_mode != "rag_retrieval"
            or spec.restricted_mode
            or spec.user_id != actor
        ):
            return False
        if spec.authorized_resources:
            covered = {
                entry.knowledge_base_id
                for entry in spec.authorized_resources
                if entry.operation == "query"
            }
            if covered != set(spec.knowledge_base_ids):
                return False
    return True


def _validate_group_response(
    spec: QueryRuntimeSpec,
    response: RemoteCandidateResponse,
    windows: Mapping[str, int],
) -> list[dict[str, Any]] | None:
    expected_ids = list(spec.knowledge_base_ids)
    groups = {group.knowledge_base_id: group for group in response.groups}
    if len(groups) != len(expected_ids) or set(groups) != set(expected_ids):
        return None
    counts: dict[int, int] = {}
    records: list[dict[str, Any]] = []
    allowed_by_kb = {
        kb_id: (
            set(spec.scope.document_ids)
            if spec.scope is not None and spec.scope.document_ids is not None
            else None
        )
        for kb_id in expected_ids
    }
    total_windows = sum(windows.values())
    for item in response.records:
        kb_id = item.knowledge_base_id
        doc_id = item.document_id
        allowed = allowed_by_kb.get(kb_id)
        if kb_id not in allowed_by_kb or not validate_candidate_provenance(
            item.model_dump(), str(kb_id), doc_id, allowed
        ):
            raise ValueError("Invalid candidate provenance")
        counts[kb_id] = counts.get(kb_id, 0) + 1
        if not spec.deduplicate_by_document and counts[kb_id] > windows.get(
            str(kb_id), 0
        ):
            raise ValueError("Candidate count exceeds library window")
        if counts[kb_id] > total_windows:
            raise ValueError("Candidate count exceeds global window")
        records.append(item.model_dump())
    if len(records) > total_windows:
        raise ValueError("Candidate count exceeds global window")
    for kb_id in expected_ids:
        group = groups[kb_id]
        if group.count != counts.get(kb_id, 0):
            return None
        if group.total < group.count:
            return None
    return records


def _interleaved_pool(
    plan: RankPlan, records: Sequence[dict[str, Any]]
) -> list[dict[str, Any]]:
    records_by_kb: dict[int, list[dict[str, Any]]] = {
        kb_id: [] for kb_id in plan.kb_order
    }
    for record in records:
        if not has_visible_content(record):
            continue
        records_by_kb.setdefault(int(record["knowledge_base_id"]), []).append(record)
    prepared: dict[int, list[dict[str, Any]]] = {}
    for kb_id in plan.kb_order:
        local = records_by_kb.get(kb_id, [])
        if plan.distinct:
            local = list(document_coverage_order(local))
        else:
            local = list(dedupe_blocks(local))
        prepared[kb_id] = local
    return list(interleave_by_library(prepared, plan.kb_order))


async def _collect_candidates(
    gateway: Any,
    specs: Sequence[QueryRuntimeSpec],
    plan: RankPlan,
    deadline: float,
    session_factory: Callable[[], Session],
) -> list[dict[str, Any]] | None:
    budget = ByteBudget()
    records: list[dict[str, Any]] = []
    for spec in specs:
        windows = {str(kb_id): plan.windows[kb_id] for kb_id in spec.knowledge_base_ids}
        try:
            response = await gateway.query_candidates(
                spec,
                windows=windows,
                deadline=deadline,
                byte_budget=budget,
            )
        except Exception as exc:
            from app.services.rag.remote_gateway import (
                CandidateOverflow,
                CandidateUnsupported,
            )

            if isinstance(exc, (CandidateUnsupported, CandidateOverflow)):
                return None
            raise
        group_records = _validate_group_response(spec, response, windows)
        if group_records is None:
            return None
        records.extend(group_records)
    return records


async def _verify_in_session(
    session_factory: Callable[[], Session],
    *,
    actor: int,
    specs: Sequence[QueryRuntimeSpec],
    task_id: int | None,
    subtask_id: int | None,
    execution_subtask_id: int | None,
    expected_target: EffectiveRerankTarget,
    records: Sequence[Mapping[str, Any]] | None,
    document_scopes: Mapping[int, set[int] | None],
    deadline: float,
) -> bool:
    """Recheck read access (raises denial) and model eligibility (returns False)."""

    def verify() -> bool:
        from app.services.rag.rerank_policy import effective_rerank_target

        with session_factory() as db:
            verify_rerank_read_access(
                db,
                user_id=actor,
                specs=specs,
                task_id=task_id,
                refresh_specs=True,
            )
            if records is not None and not validate_candidate_documents(
                db, records, document_scopes
            ):
                raise rerank.RerankAccessDenied(
                    "Access denied to knowledge base documents"
                )
            target = effective_rerank_target(
                db,
                user_id=actor,
                task_id=task_id,
                subtask_id=subtask_id,
                execution_subtask_id=execution_subtask_id,
            )
            if target is None:
                return False
            if (
                target.fingerprint != expected_target.fingerprint
                or target.model_id != expected_target.model_id
                or target.endpoint.url != expected_target.endpoint.url
                or target.team_id != expected_target.team_id
            ):
                return False
            return True

    remaining = deadline - time.monotonic()
    try:
        return await _run_bounded_thread(verify, max(0.05, remaining))
    except asyncio.TimeoutError:
        raise rerank.RerankAccessDenied(
            "Retrieval authorization deadline exceeded"
        ) from None


async def _refresh_fallback_access(
    session_factory: Callable[[], Session],
    specs: Sequence[QueryRuntimeSpec],
    *,
    actor: int,
    task_id: int | None,
    deadline: float,
) -> None:
    """Revalidate and refresh authorization before reusing specs on fallback."""
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return

    def refresh() -> None:
        with session_factory() as db:
            verify_rerank_read_access(
                db,
                user_id=actor,
                specs=specs,
                task_id=task_id,
                refresh_specs=True,
            )

    try:
        await _run_bounded_thread(refresh, max(0.001, remaining))
    except asyncio.TimeoutError:
        raise rerank.RerankAccessDenied(
            "Retrieval authorization deadline exceeded"
        ) from None


async def try_rank(
    gateway: Any,
    specs: Sequence[QueryRuntimeSpec],
    *,
    actor: int,
    task_id: int | None = None,
    subtask_id: int | None = None,
    execution_subtask_id: int | None = None,
    session_factory: Callable[[], Session] | None = None,
) -> dict[str, Any] | None:
    """Return one unified rerank result, or None to run the ordinary path."""
    session_factory = session_factory or SessionLocal
    if not _specs_eligible(specs, actor):
        return None
    query = specs[0].query
    if not rerank.validate_rank_input(query):
        return None
    started = time.monotonic()
    deadline = started + settings.KNOWLEDGE_RERANK_TOTAL_TIMEOUT_SECONDS
    try:
        prepared = await _run_bounded_thread(
            _prepare,
            max(0.001, deadline - time.monotonic()),
            session_factory,
            specs,
            actor,
            task_id,
            subtask_id,
            execution_subtask_id,
        )
    except asyncio.TimeoutError:
        raise rerank.RerankAccessDenied(
            "Retrieval authorization deadline exceeded"
        ) from None
    except rerank.RerankAccessDenied:
        raise
    except Exception as exc:
        logger.info("knowledge rerank skipped: preflight %s", type(exc).__name__)
        return None
    if prepared is None:
        return None
    target, plan = prepared
    for spec in specs:
        spec.query_deadline = deadline
    try:
        candidates = await _collect_candidates(
            gateway, specs, plan, deadline, session_factory
        )
    except (ValueError, HTTPException) as exc:
        if isinstance(exc, rerank.RerankAccessDenied):
            raise
        from app.services.rag.remote_gateway import RemoteRagGatewayError

        raise RemoteRagGatewayError(
            "Invalid candidate response", status_code=502
        ) from None
    if candidates is None:
        await _refresh_fallback_access(
            session_factory,
            specs,
            actor=actor,
            task_id=task_id,
            deadline=deadline,
        )
        return None
    pool = _interleaved_pool(plan, candidates)

    async def pre_send_verify() -> None:
        if not await _verify_in_session(
            session_factory,
            actor=actor,
            specs=specs,
            task_id=task_id,
            subtask_id=subtask_id,
            execution_subtask_id=execution_subtask_id,
            expected_target=target,
            records=pool,
            document_scopes=plan.scopes_by_kb,
            deadline=deadline,
        ):
            raise rerank.RerankModelUnavailable("Rerank model eligibility changed")

    try:
        ordered = await rerank.order_with_model(
            target.endpoint,
            query,
            pool,
            plan.send,
            deadline,
            verify=pre_send_verify,
        )
    except rerank.RerankModelUnavailable:
        return None
    final_order = ordered if ordered is not None else pool
    selected = select_final_records(
        final_order,
        limit=plan.limit,
        deduplicate_by_document=plan.distinct,
    )
    if not await _verify_in_session(
        session_factory,
        actor=actor,
        specs=specs,
        task_id=task_id,
        subtask_id=subtask_id,
        execution_subtask_id=execution_subtask_id,
        expected_target=target,
        records=selected,
        document_scopes=plan.scopes_by_kb,
        deadline=deadline,
    ):
        return None
    marked = mark_rerank_order(selected) if selected else []
    logger.info(
        "knowledge ranking libraries=%d candidates=%d returned=%d elapsed_ms=%.1f",
        len(plan.kb_order),
        len(candidates),
        len(marked),
        (time.monotonic() - started) * 1000,
    )
    return {
        "mode": "rag_retrieval",
        "records": marked,
        "total": len(marked),
        "total_estimated_tokens": sum(
            len(str(record.get("content") or "")) // 4 for record in marked
        ),
        "rerank_target": {
            "model_id": target.model_id,
            "fingerprint": target.fingerprint,
            "url": target.endpoint.url,
            "team_id": target.team_id,
        },
    }


def make_storage_guard(
    records: Sequence[Mapping[str, Any]],
    *,
    actor: int,
    knowledge_base_ids: Sequence[int],
    document_scopes: Mapping[int, set[int] | None],
    task_id: int | None,
    subtask_id: int | None = None,
    expected_target: Mapping[str, Any] | None = None,
    session_factory: Callable[[], Session] | None = None,
):
    """Build a fresh-session guard invoked immediately before history writes."""
    from app.services.rag.rerank_access import verify_rerank_storage_access

    factory = session_factory or SessionLocal

    def guard() -> None:
        with factory() as db:
            verify_rerank_storage_access(
                db,
                user_id=actor,
                knowledge_base_ids=knowledge_base_ids,
                task_id=task_id,
                subtask_id=subtask_id,
                expected_target=expected_target,
                records=records,
                document_scopes=document_scopes,
            )

    return guard
