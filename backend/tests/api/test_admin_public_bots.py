# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.api.endpoints.admin.public_bots import (
    _bot_to_response,
    _build_bot_json_from_form_data,
    _get_model_category_type,
    _validate_bot_resource_references,
    create_public_bot,
    update_public_bot,
)
from app.api.endpoints.admin.public_ghosts import (
    create_public_ghost,
    update_public_ghost,
)
from app.models.kind import Kind
from app.models.namespace import Namespace
from app.models.user import User
from app.schemas.admin import (
    PublicBotCreate,
    PublicBotUpdate,
    PublicGhostCreate,
    PublicGhostUpdate,
)

PublicBindingRefs = tuple[list[dict[str, int | str]], list[dict[str, int | str]]]


@pytest.fixture
def public_binding_refs(test_db: Session, test_user: User) -> PublicBindingRefs:
    organization = Namespace(
        name="public-binding-org",
        owner_user_id=test_user.id,
        level="organization",
        is_active=True,
    )
    test_db.add(organization)
    libraries = {}
    for namespace in (organization.name, "default"):
        library = Kind(
            user_id=test_user.id,
            kind="KnowledgeBase",
            name="library",
            namespace=namespace,
            json={"spec": {"name": namespace}},
            is_active=True,
        )
        test_db.add(library)
        libraries[namespace] = library
    test_db.flush()
    return (
        [{"id": libraries[organization.name].id, "name": organization.name}],
        [{"id": libraries["default"].id, "name": "default"}],
    )


@pytest.mark.asyncio
async def test_public_raw_bot_validates_bindings_without_writing_the_referenced_ghost(
    test_db: Session, test_user: User, public_binding_refs: PublicBindingRefs
) -> None:
    organization, personal = public_binding_refs
    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name="shared-public",
        namespace="default",
        json={"spec": {"defaultKnowledgeBaseRefs": organization}},
    )
    test_db.add(ghost)
    test_db.flush()
    config = {"spec": {"ghostRef": {"name": ghost.name}}}
    bot = await create_public_bot(
        PublicBotCreate(name="public", json=config),
        test_db,
        test_user,
    )
    assert bot.default_knowledge_base_refs == organization
    for refs in (organization, []):
        with pytest.raises(
            HTTPException, match="only supported in form mode"
        ) as create:
            await create_public_bot(
                PublicBotCreate(
                    name="declined", json=config, default_knowledge_base_refs=refs
                ),
                test_db,
                test_user,
            )
        assert create.value.status_code == 400
        with pytest.raises(
            HTTPException, match="only supported in form mode"
        ) as update:
            await update_public_bot(
                PublicBotUpdate(json=config, default_knowledge_base_refs=refs),
                bot.id,
                test_db,
                test_user,
            )
        assert update.value.status_code == 400
    assert ghost.json["spec"]["defaultKnowledgeBaseRefs"] == organization
    ghost.json = {"spec": {"defaultKnowledgeBaseRefs": personal}}
    test_db.commit()
    with pytest.raises(HTTPException, match="only bind organization"):
        await create_public_bot(
            PublicBotCreate(name="declined", json=config), test_db, test_user
        )
    with pytest.raises(HTTPException, match="only bind organization"):
        await update_public_bot(
            PublicBotUpdate(json=config), bot.id, test_db, test_user
        )


@pytest.mark.asyncio
async def test_public_bot_form_and_reactivation_validate_organization_binding(
    test_db: Session, test_user: User, public_binding_refs: PublicBindingRefs
) -> None:
    organization, personal = public_binding_refs
    shell = Kind(
        user_id=0,
        kind="Shell",
        name="test-shell",
        namespace="default",
        json={"spec": {"shellType": "Chat"}},
    )
    test_db.add(shell)
    test_db.flush()
    with pytest.raises(HTTPException, match="only bind organization"):
        await create_public_bot(
            PublicBotCreate(
                name="invalid-form",
                shell_name=shell.name,
                default_knowledge_base_refs=personal,
            ),
            test_db,
            test_user,
        )
    bot = await create_public_bot(
        PublicBotCreate(
            name="public-form",
            shell_name=shell.name,
            system_prompt="Keep the public prompt",
            default_knowledge_base_refs=organization,
        ),
        test_db,
        test_user,
    )
    assert bot.default_knowledge_base_refs == organization
    ghost = (
        test_db.query(Kind)
        .filter_by(
            kind="Ghost",
            user_id=0,
            name=bot.ghost_name,
            namespace="default",
        )
        .one()
    )
    ghost.namespace = ""
    stored_bot = test_db.query(Kind).filter_by(id=bot.id).one()
    stored_bot.json = {
        **stored_bot.json,
        "spec": {
            **stored_bot.json["spec"],
            "ghostRef": {"name": ghost.name, "namespace": ""},
        },
    }
    test_db.commit()
    with pytest.raises(HTTPException, match="only bind organization"):
        await update_public_bot(
            PublicBotUpdate(default_knowledge_base_refs=personal),
            bot.id,
            test_db,
            test_user,
        )
    cleared = await update_public_bot(
        PublicBotUpdate(default_knowledge_base_refs=[], is_active=False),
        bot.id,
        test_db,
        test_user,
    )
    assert cleared.ghost_name == bot.ghost_name
    assert cleared.bot_json["spec"]["ghostRef"]["namespace"] == ""
    assert cleared.system_prompt == "Keep the public prompt"
    assert not cleared.default_knowledge_base_refs
    ghost.json = {"spec": {"defaultKnowledgeBaseRefs": personal}}
    test_db.commit()
    with pytest.raises(HTTPException, match="only bind organization"):
        await update_public_bot(
            PublicBotUpdate(is_active=True), bot.id, test_db, test_user
        )
    assert not test_db.get(Kind, bot.id).is_active


@pytest.mark.asyncio
async def test_public_ghost_validates_bindings_on_create_update_and_reactivation(
    test_db: Session, test_user: User, public_binding_refs: PublicBindingRefs
) -> None:
    organization, personal = public_binding_refs
    with pytest.raises(HTTPException, match="only bind organization"):
        await create_public_ghost(
            PublicGhostCreate(
                name="invalid-ghost",
                json={"spec": {"defaultKnowledgeBaseRefs": personal}},
            ),
            test_db,
            test_user,
        )
    ghost = await create_public_ghost(
        PublicGhostCreate(
            name="public-ghost",
            json={"spec": {"defaultKnowledgeBaseRefs": organization}},
        ),
        test_db,
        test_user,
    )
    assert ghost.ghost_json["spec"]["defaultKnowledgeBaseRefs"] == organization
    with pytest.raises(HTTPException, match="only bind organization"):
        await update_public_ghost(
            PublicGhostUpdate(json={"spec": {"defaultKnowledgeBaseRefs": personal}}),
            ghost.id,
            test_db,
            test_user,
        )
    stored = test_db.get(Kind, ghost.id)
    stored.json = {"spec": {"defaultKnowledgeBaseRefs": personal}}
    stored.is_active = False
    test_db.commit()
    with pytest.raises(HTTPException, match="only bind organization"):
        await update_public_ghost(
            PublicGhostUpdate(is_active=True), ghost.id, test_db, test_user
        )
    assert not stored.is_active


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
        model_ref_name="video-model",
        model_ref_namespace="default",
        secondary_model_name="planning-llm",
        secondary_model_namespace="default",
    )

    assert bot_json["spec"]["modelRef"]["name"] == "video-model"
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
