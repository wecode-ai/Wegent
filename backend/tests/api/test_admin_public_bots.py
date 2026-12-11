# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import pytest
from fastapi import HTTPException

from app.api.endpoints.admin.public_bots import (
    _bot_to_response,
    _build_bot_json_from_form_data,
    _get_model_category_type,
    _validate_bot_resource_references,
    create_public_bot,
    delete_public_bot,
    update_public_bot,
)
from app.api.endpoints.admin.public_ghosts import (
    create_public_ghost,
    delete_public_ghost,
    update_public_ghost,
)
from app.models.kind import Kind
from app.models.namespace import Namespace
from app.schemas.admin import (
    PublicBotCreate,
    PublicBotUpdate,
    PublicGhostCreate,
    PublicGhostUpdate,
)
from app.services.knowledge.public_bindings import validate_public_knowledge_bindings


@pytest.fixture
def binding_refs(test_db, test_user):
    company = Namespace(
        name="public-bot-company",
        owner_user_id=test_user.id,
        level="organization",
        is_active=True,
    )
    personal_base, company_base = (
        Kind(
            kind="KnowledgeBase",
            name=f"public-bot-kb-{namespace}",
            namespace=namespace,
            user_id=test_user.id,
            json={"spec": {"name": "Example library"}},
            is_active=True,
        )
        for namespace in ("default", company.name)
    )
    test_db.add_all([company, personal_base, company_base])
    test_db.flush()

    return (
        [{"id": company_base.id, "name": "Company"}],
        [{"id": personal_base.id, "name": "Personal"}],
    )


def test_public_bot_default_bindings_require_company_knowledge(test_db, binding_refs):
    company, personal = binding_refs
    validate_public_knowledge_bindings(test_db, company)
    with pytest.raises(HTTPException, match="can only bind organization") as error:
        validate_public_knowledge_bindings(test_db, personal)
    assert error.value.status_code == 400


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("namespace", "reference"), [("default", {}), ("", {"namespace": ""})]
)
async def test_public_ghost_delete_preserves_references_in_their_actual_namespace(
    test_db, test_user, namespace, reference
):
    ghost = Kind(
        user_id=0, kind="Ghost", name="referenced", namespace=namespace, json={}
    )
    bot = Kind(
        user_id=0,
        kind="Bot",
        name="public-bot",
        namespace="default",
        json={"spec": {"ghostRef": {"name": ghost.name, **reference}}},
    )
    test_db.add_all([ghost, bot])
    test_db.flush()
    with pytest.raises(HTTPException, match="referenced by public bots: public-bot"):
        await delete_public_ghost(ghost.id, test_db, test_user)


@pytest.mark.asyncio
async def test_public_ghost_inheritance_is_system_owned_and_one_level(
    test_db, test_user
):
    def payload(name, base=None, owner=0):
        spec = {"systemPrompt": ""}
        if base:
            spec["baseGhostRef"] = {"name": base, "user_id": owner}
        return PublicGhostCreate(
            name=name, namespace="default", ghost_json={"spec": spec}
        )

    private = Kind(
        user_id=test_user.id, kind="Ghost", name="private", namespace="default", json={}
    )
    test_db.add(private)
    test_db.flush()
    with pytest.raises(HTTPException, match="A system base Ghost"):
        await create_public_ghost(
            payload("rejected", private.name, test_user.id), test_db, test_user
        )

    base = await create_public_ghost(payload("system-base"), test_db, test_user)
    await create_public_ghost(payload("child", "system-base"), test_db, test_user)
    with pytest.raises(HTTPException, match="Nested base Ghost inheritance"):
        await create_public_ghost(payload("grandchild", "child"), test_db, test_user)

    await create_public_ghost(payload("other-base"), test_db, test_user)
    with pytest.raises(HTTPException, match="cannot inherit while it is referenced"):
        await update_public_ghost(
            PublicGhostUpdate(
                ghost_json=payload("system-base", "other-base").ghost_json
            ),
            base.id,
            test_db,
            test_user,
        )


@pytest.mark.asyncio
async def test_public_bot_saves_raw_bindings_without_editing_shared_ghost(
    test_db, test_user, binding_refs
):
    company, _ = binding_refs
    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name="shared-public-ghost",
        namespace="default",
        json={
            "metadata": {"name": "shared-public-ghost"},
            "spec": {"systemPrompt": "Keep the shared prompt."},
        },
        is_active=True,
    )
    test_db.add(ghost)
    test_db.flush()
    bot_json = {"spec": {"ghostRef": {"name": ghost.name}}}
    original = await create_public_bot(
        PublicBotCreate(name="using-shared-ghost", json=bot_json), test_db, test_user
    )
    bound = await create_public_bot(
        PublicBotCreate(
            name="with-default-library",
            json=bot_json,
            default_knowledge_base_refs=company,
        ),
        test_db,
        test_user,
    )
    assert bound.default_knowledge_base_refs == company
    assert bound.system_prompt == "Keep the shared prompt."
    assert bound.ghost_name != ghost.name

    kept = await update_public_bot(
        PublicBotUpdate(json=bound.bot_json), bound.id, test_db, test_user
    )
    assert kept.default_knowledge_base_refs == company
    assert kept.ghost_name == bound.ghost_name

    cleared = await update_public_bot(
        PublicBotUpdate(json=kept.bot_json, default_knowledge_base_refs=[]),
        kept.id,
        test_db,
        test_user,
    )
    assert cleared.default_knowledge_base_refs == []
    assert cleared.system_prompt == "Keep the shared prompt."
    assert cleared.ghost_name == bound.ghost_name
    assert (
        _bot_to_response(
            test_db.get(Kind, original.id), test_db
        ).default_knowledge_base_refs
        == []
    )
    assert (
        _bot_to_response(
            test_db.get(Kind, cleared.id), test_db
        ).default_knowledge_base_refs
        == []
    )
    await delete_public_bot(cleared.id, test_db, test_user)
    assert (
        test_db.query(Kind).filter_by(kind="Ghost", name=cleared.ghost_name).first()
        is None
    )
    assert test_db.get(Kind, ghost.id) is not None


@pytest.mark.asyncio
async def test_edit_prompt_rejects_an_inactive_ghost_without_changing_the_bot(
    test_db, test_user, binding_refs
):
    company, _ = binding_refs
    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name="inactive-configured-ghost",
        namespace="default",
        json={"spec": {"skills": ["example"], "defaultKnowledgeBaseRefs": company}},
        is_active=True,
    )
    test_db.add(ghost)
    test_db.flush()
    bot_json = {"spec": {"ghostRef": {"name": ghost.name}}}
    bot = await create_public_bot(
        PublicBotCreate(name="inactive-ghost-bot", json=bot_json), test_db, test_user
    )
    await update_public_ghost(
        PublicGhostUpdate(is_active=False), ghost.id, test_db, test_user
    )

    with pytest.raises(HTTPException, match="inactive") as error:
        await update_public_bot(
            PublicBotUpdate(system_prompt="Update prompt"), bot.id, test_db, test_user
        )

    assert error.value.status_code == 409
    test_db.expire_all()
    saved = _bot_to_response(test_db.get(Kind, bot.id), test_db)
    assert saved.ghost_name == ghost.name
    assert saved.default_knowledge_base_refs == company
    assert saved.skills == ["example"]


@pytest.mark.asyncio
async def test_public_bot_checks_effective_raw_bindings_on_create_and_update(
    test_db, test_user, binding_refs
):
    _, personal = binding_refs
    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name="existing-public-ghost",
        namespace="default",
        json={"spec": {"systemPrompt": "", "defaultKnowledgeBaseRefs": personal}},
        is_active=True,
    )
    test_db.add(ghost)
    test_db.flush()
    bot_json = {"spec": {"ghostRef": {"name": ghost.name}}}
    with pytest.raises(HTTPException, match="can only bind organization"):
        await create_public_bot(
            PublicBotCreate(name="new-public-bot", json=bot_json), test_db, test_user
        )

    bot = await create_public_bot(
        PublicBotCreate(
            name="public-bot", json=bot_json, default_knowledge_base_refs=[]
        ),
        test_db,
        test_user,
    )
    with pytest.raises(HTTPException, match="can only bind organization"):
        await update_public_bot(
            PublicBotUpdate(json=bot_json), bot.id, test_db, test_user
        )
    assert (
        _bot_to_response(test_db.get(Kind, bot.id), test_db).default_knowledge_base_refs
        == []
    )


@pytest.mark.asyncio
async def test_public_ghost_update_enforces_company_bindings(
    test_db, test_user, binding_refs
):
    company, personal = binding_refs
    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name="public-ghost-update",
        namespace="default",
        json={"spec": {"systemPrompt": "", "defaultKnowledgeBaseRefs": company}},
        is_active=True,
    )
    test_db.add(ghost)
    test_db.flush()
    with pytest.raises(HTTPException, match="can only bind organization"):
        await update_public_ghost(
            PublicGhostUpdate(json={"spec": {"defaultKnowledgeBaseRefs": personal}}),
            ghost.id,
            test_db,
            test_user,
        )
    assert ghost.json["spec"]["defaultKnowledgeBaseRefs"] == company


def _preload_skill_refs() -> dict:
    return {
        "repo-reader": {
            "skill_id": 101,
            "namespace": "default",
            "is_public": True,
            "content_hash": None,
        }
    }


def _dump_refs(refs: dict) -> dict:
    return {name: ref.model_dump() for name, ref in refs.items()}


def test_legacy_nested_model_category_is_not_read_as_an_llm() -> None:
    """A Model that nests its category in modelConfig must not read as LLM."""
    model = Kind(
        user_id=0,
        kind="Model",
        name="legacy-embedding-model",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Model",
            "metadata": {"name": "legacy-embedding-model", "namespace": "default"},
            "spec": {"modelConfig": {"modelType": "embedding", "env": {}}},
        },
        is_active=True,
    )

    assert _get_model_category_type(model) == "embedding"


def test_public_bot_create_accepts_preload_skill_fields():
    payload = PublicBotCreate.model_validate(
        {
            "name": "code-agent-bot",
            "namespace": "default",
            "shell_name": "ClaudeCode",
            "system_prompt": "Use the repo reader.",
            "skills": ["repo-reader"],
            "preload_skills": ["repo-reader"],
            "preload_skill_refs": _preload_skill_refs(),
        }
    )

    assert payload.preload_skills == ["repo-reader"]
    assert _dump_refs(payload.preload_skill_refs) == _preload_skill_refs()


def test_public_bot_update_accepts_preload_skill_fields():
    payload = PublicBotUpdate.model_validate(
        {
            "skills": ["repo-reader"],
            "preload_skills": ["repo-reader"],
            "preload_skill_refs": _preload_skill_refs(),
        }
    )

    assert payload.preload_skills == ["repo-reader"]
    assert _dump_refs(payload.preload_skill_refs) == _preload_skill_refs()


def test_public_bot_form_data_accepts_planning_llm() -> None:
    payload = PublicBotCreate.model_validate(
        {
            "name": "test-video-bot",
            "shell_name": "Chat",
            "secondary_model_name": "planning-llm",
            "secondary_model_namespace": "default",
        }
    )

    assert payload.secondary_model_name == "planning-llm"
    assert payload.secondary_model_namespace == "default"


def test_public_bot_json_persists_planning_llm() -> None:
    bot_json = _build_bot_json_from_form_data(
        bot_name="test-video-bot",
        namespace="default",
        shell_name="Chat",
        shell_namespace="default",
        ghost_name="test-video-ghost",
        ghost_namespace="",
        model_ref_name="video-model",
        model_ref_namespace="default",
        secondary_model_name="planning-llm",
        secondary_model_namespace="default",
    )

    assert bot_json["spec"]["modelRef"]["name"] == "video-model"
    assert bot_json["spec"]["ghostRef"] == {"name": "test-video-ghost", "namespace": ""}
    assert bot_json["spec"]["secondaryModelRef"] == {
        "name": "planning-llm",
        "namespace": "default",
    }


def test_public_bot_response_includes_preload_skill_fields(test_db):
    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name="code-agent-bot-ghost",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Ghost",
            "metadata": {"name": "code-agent-bot-ghost", "namespace": "default"},
            "spec": {
                "systemPrompt": "Use the repo reader.",
                "mcpServers": {},
                "skills": ["repo-reader"],
                "skill_refs": _preload_skill_refs(),
                "preload_skills": ["repo-reader"],
                "preload_skill_refs": _preload_skill_refs(),
            },
        },
        is_active=True,
    )
    bot = Kind(
        user_id=0,
        kind="Bot",
        name="code-agent-bot",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Bot",
            "metadata": {"name": "code-agent-bot", "namespace": "default"},
            "spec": {
                "ghostRef": {
                    "name": "code-agent-bot-ghost",
                    "namespace": "default",
                },
                "shellRef": {"name": "ClaudeCode", "namespace": "default"},
                "secondaryModelRef": {
                    "name": "planning-llm",
                    "namespace": "default",
                },
            },
        },
        is_active=True,
    )
    test_db.add_all([ghost, bot])
    test_db.commit()
    test_db.refresh(bot)

    response = _bot_to_response(bot, test_db)

    assert response.preload_skills == ["repo-reader"]
    assert _dump_refs(response.preload_skill_refs) == _preload_skill_refs()
    assert response.secondary_model_name == "planning-llm"
    assert response.secondary_model_namespace == "default"


def test_public_bot_rejects_video_model_as_planning_model(test_db) -> None:
    model = Kind(
        user_id=0,
        kind="Model",
        name="invalid-planning-video-model",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Model",
            "metadata": {
                "name": "invalid-planning-video-model",
                "namespace": "default",
            },
            "spec": {
                "modelType": "video",
                "modelConfig": {"model": "video-model"},
            },
        },
        is_active=True,
    )
    test_db.add(model)
    test_db.commit()

    is_valid, error = _validate_bot_resource_references(
        test_db,
        {
            "spec": {
                "secondaryModelRef": {
                    "name": model.name,
                    "namespace": model.namespace,
                }
            }
        },
    )

    assert is_valid is False
    assert error == (
        "Invalid bot JSON: 'spec.secondaryModelRef' must reference an LLM model"
    )


def test_public_video_bot_requires_planning_llm(test_db) -> None:
    model = Kind(
        user_id=0,
        kind="Model",
        name="video-model",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Model",
            "metadata": {"name": "video-model", "namespace": "default"},
            "spec": {
                "modelType": "video",
                "modelConfig": {"model": "video-model"},
            },
        },
        is_active=True,
    )
    test_db.add(model)
    test_db.commit()

    is_valid, error = _validate_bot_resource_references(
        test_db,
        {
            "spec": {
                "modelRef": {
                    "name": model.name,
                    "namespace": model.namespace,
                }
            }
        },
    )

    assert is_valid is False
    assert error == (
        "Invalid bot JSON: video Bots require 'spec.secondaryModelRef' "
        "to reference an LLM model"
    )
