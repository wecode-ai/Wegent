# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Context service for managing subtask contexts.

Unified service for handling attachments, knowledge bases, and other
context types that can be associated with subtasks.
"""

import logging
import os
from typing import Any, Dict, List, Optional, Tuple, Union

from sqlalchemy.orm import Session, defer

from app.core.config import settings
from app.models.subtask_context import (
    ContextStatus,
    ContextType,
    SubtaskContext,
)
from app.schemas.subtask_context import (
    KnowledgeBaseContextCreate,
    SubtaskContextBrief,
    TruncationInfo,
)
from app.services.attachment.external_storage import (
    find_external_attachment_storage_adapter,
)
from app.services.attachment.parser import (
    DocumentParseError,
    DocumentParser,
    ParseResult,
)
from app.services.attachment.storage_backend import StorageError, generate_storage_key
from app.services.attachment.storage_factory import get_storage_backend
from app.services.knowledge import subtask_contexts
from app.stores.tasks import subtask_store
from shared.telemetry.decorators import trace_sync
from shared.utils.attachment_block import (
    build_attachment_download_url,
    build_attachment_header,
    build_sandbox_path,
    build_truncation_note,
    format_file_size,
    truncate_for_injection,
)
from shared.utils.crypto import decrypt_attachment, encrypt_attachment
from shared.utils.multimodal_ext import multimodal_media_type

logger = logging.getLogger(__name__)


def _should_encrypt() -> bool:
    """Check if attachment encryption is enabled."""
    return os.environ.get("ATTACHMENT_ENCRYPTION_ENABLED", "false").lower() == "true"


class NotFoundException(Exception):
    """Exception raised when a context is not found."""

    pass


class ContextService:
    """
    Unified context service for attachments and knowledge bases.

    Replaces the original AttachmentService with a more flexible design
    that supports multiple context types.
    """

    def __init__(self):
        self.parser = DocumentParser()

    # Placeholder subtask_id for contexts not yet linked to a subtask
    UNLINKED_SUBTASK_ID = 0

    # Image file extensions supported for vision models
    IMAGE_EXTENSIONS = frozenset([".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp"])

    # ==================== Helper Methods ====================

    # File-size / URL / sandbox-path formatting is shared with chat_shell's
    # history loader (single source of truth in shared.utils.attachment_block)
    # so the attachment block format stays consistent across first-send and
    # history replay. These thin wrappers preserve the existing public API.
    @staticmethod
    def format_file_size(size_bytes: int) -> str:
        """Format file size in bytes to human-readable format."""
        return format_file_size(size_bytes)

    @staticmethod
    def build_attachment_url(attachment_id: int) -> str:
        """Build the download URL for an attachment."""
        return build_attachment_download_url(attachment_id)

    @staticmethod
    def build_sandbox_path(
        task_id: Optional[int],
        subtask_id: Optional[int],
        filename: str,
    ) -> Optional[str]:
        """Build the sandbox file path where the Executor downloads an attachment."""
        return build_sandbox_path(task_id, subtask_id, filename)

    # ==================== Attachment Operations ====================

    def _validate_attachment_input(
        self,
        filename: str,
        binary_data: bytes,
    ) -> Tuple[str, int, str]:
        """
        Validate attachment input and return basic metadata.

        Returns:
            Tuple of (extension, file_size, mime_type)
        """
        _, extension = os.path.splitext(filename)
        extension = extension.lower()

        if not self.parser.is_supported_extension(extension):
            raise ValueError(
                f"Unsupported file type: {extension}. "
                f"Supported types: {', '.join(self.parser.SUPPORTED_EXTENSIONS.keys())}"
            )

        file_size = len(binary_data)
        if not self.parser.validate_file_size(file_size):
            max_size_mb = DocumentParser.get_max_file_size() / (1024 * 1024)
            raise ValueError(f"File size exceeds maximum limit ({max_size_mb} MB)")

        mime_type = self.parser.get_mime_type(extension)
        return extension, file_size, mime_type

    @staticmethod
    def _build_attachment_type_data(
        filename: str,
        extension: str,
        file_size: int,
        mime_type: str,
        storage_backend: str,
        storage_key: str,
    ) -> Dict[str, Any]:
        """Build type_data payload for attachment contexts."""
        return {
            "original_filename": filename,
            "file_extension": extension,
            "file_size": file_size,
            "mime_type": mime_type,
            "storage_backend": storage_backend,
            "storage_key": storage_key,
        }

    def _create_attachment_context(
        self,
        user_id: int,
        filename: str,
        extension: str,
        file_size: int,
        mime_type: str,
        subtask_id: int,
        storage_backend: str,
    ) -> SubtaskContext:
        """Create a new attachment context with uploading status."""
        effective_subtask_id = (
            subtask_id if subtask_id > 0 else self.UNLINKED_SUBTASK_ID
        )

        return SubtaskContext(
            subtask_id=effective_subtask_id,
            user_id=user_id,
            context_type=ContextType.ATTACHMENT.value,
            name=filename,
            status=ContextStatus.UPLOADING.value,
            binary_data=b"",
            image_base64="",
            extracted_text="",
            text_length=0,
            error_message="",
            type_data=self._build_attachment_type_data(
                filename=filename,
                extension=extension,
                file_size=file_size,
                mime_type=mime_type,
                storage_backend=storage_backend,
                storage_key="",
            ),
        )

    def _reset_attachment_context(
        self,
        context: SubtaskContext,
        filename: str,
        extension: str,
        file_size: int,
        mime_type: str,
        storage_backend: str,
        storage_key: str,
    ) -> None:
        """Reset an existing attachment context for overwrite."""
        context.name = filename
        context.status = ContextStatus.UPLOADING.value
        context.error_message = ""
        context.binary_data = b""
        context.image_base64 = ""
        context.extracted_text = ""
        context.text_length = 0

        base_type_data = context.type_data or {}
        updated_type_data = self._build_attachment_type_data(
            filename=filename,
            extension=extension,
            file_size=file_size,
            mime_type=mime_type,
            storage_backend=storage_backend,
            storage_key=storage_key,
        )
        context.type_data = {**base_type_data, **updated_type_data}

    def _store_attachment_binary(
        self,
        storage_backend,
        context: SubtaskContext,
        filename: str,
        mime_type: str,
        file_size: int,
        binary_data: bytes,
    ) -> None:
        """Save attachment binary data with encryption metadata."""
        is_encrypted = _should_encrypt()
        data_to_store = encrypt_attachment(binary_data) if is_encrypted else binary_data

        if is_encrypted:
            logger.info(f"Encrypted attachment data for context {context.id}")

        metadata = {
            "filename": filename,
            "mime_type": mime_type,
            "file_size": file_size,
            "user_id": context.user_id,
            "is_encrypted": is_encrypted,
        }
        storage_backend.save(context.storage_key, data_to_store, metadata)

        base_type_data = context.type_data or {}
        context.type_data = {
            **base_type_data,
            "is_encrypted": is_encrypted,
            "encryption_version": 1 if is_encrypted else 0,
        }

    def _parse_and_update_context(
        self,
        context: SubtaskContext,
        binary_data: bytes,
        extension: str,
    ) -> Optional[TruncationInfo]:
        """Parse attachment data and update context fields."""
        # Video attachments are not text-parseable and cannot be inlined as
        # base64 for the model — skip text extraction and leave the binary
        # stored as-is. Images are NOT skipped: they go through the parser
        # below so their base64 is extracted and sent to vision models (chat
        # image upload). KB multimodal files use a separate context path
        # (create_knowledge_base_context), so this only governs chat attachments.
        if multimodal_media_type(extension) == "video":
            context.extracted_text = ""
            context.text_length = 0
            context.image_base64 = ""
            context.status = ContextStatus.READY.value
            context.type_data = {
                **(context.type_data or {}),
                "is_truncated": False,
            }
            logger.info(
                "Skipping text parse for multimodal file: context=%s ext=%s",
                context.id,
                extension,
            )
            return None

        truncation_info = None
        try:
            parse_result: ParseResult = self.parser.parse(binary_data, extension)

            context.extracted_text = parse_result.text if parse_result.text else ""
            context.text_length = (
                parse_result.text_length if parse_result.text_length else 0
            )
            context.image_base64 = (
                parse_result.image_base64 if parse_result.image_base64 else ""
            )
            # Sync mime_type when image was converted to a different format during parsing
            if (
                parse_result.image_mime_type
                and parse_result.image_mime_type != context.mime_type
            ):
                context.type_data = {
                    **context.type_data,
                    "mime_type": parse_result.image_mime_type,
                }
            context.status = ContextStatus.READY.value

            # Persist the parse-time truncation flag so the injected attachment
            # block can render a partial-content notice for modes without the
            # chat_shell preview (executor / device). Always write it (even when
            # False) so overwriting a previously-truncated attachment with a
            # smaller, non-truncated file clears the stale True.
            context.type_data = {
                **context.type_data,
                "is_truncated": bool(
                    parse_result.truncation_info
                    and parse_result.truncation_info.is_truncated
                ),
            }
            if parse_result.truncation_info:
                truncation_info = TruncationInfo(
                    is_truncated=parse_result.truncation_info.is_truncated,
                    original_length=parse_result.truncation_info.original_length,
                    truncated_length=parse_result.truncation_info.truncated_length,
                )
        except DocumentParseError as e:
            logger.exception(f"Document parsing failed for context {context.id}: {e}")
            context.status = ContextStatus.FAILED.value
            context.error_message = str(e)
            raise

        return truncation_info

    def upload_attachment(
        self,
        db: Session,
        user_id: int,
        filename: str,
        binary_data: bytes,
        subtask_id: int = 0,
        storage_purpose: str = "default",
        *,
        lifecycle_owner: str | None = None,
        commit: bool = True,
    ) -> Tuple[SubtaskContext, Optional[TruncationInfo]]:
        """
        Upload and process a file attachment.

        Args:
            db: Database session
            user_id: User ID
            filename: Original filename
            binary_data: File binary data
            subtask_id: Subtask ID to link to (0 means unlinked)
            storage_purpose: Explicit purpose used to select external storage
            lifecycle_owner: Optional owner used by a scoped orphan reaper
            commit: Commit locally; False leaves the transaction to the caller

        Returns:
            Tuple of (Created SubtaskContext record, TruncationInfo if truncated)

        Raises:
            ValueError: If file validation fails
            DocumentParseError: If document parsing fails
            StorageError: If storage operation fails
        """
        extension, file_size, mime_type = self._validate_attachment_input(
            filename, binary_data
        )

        external_storage = find_external_attachment_storage_adapter(
            mime_type,
            storage_purpose,
        )
        storage_backend = get_storage_backend(db) if external_storage is None else None
        storage_backend_type = (
            external_storage.backend_type
            if external_storage is not None
            else storage_backend.backend_type  # type: ignore[union-attr]
        )

        context = self._create_attachment_context(
            user_id=user_id,
            filename=filename,
            extension=extension,
            file_size=file_size,
            mime_type=mime_type,
            subtask_id=subtask_id,
            storage_backend=storage_backend_type,
        )
        if lifecycle_owner:
            context.type_data = {
                **(context.type_data or {}),
                "lifecycle_owner": lifecycle_owner,
            }
        db.add(context)
        db.flush()  # Get the ID

        # Generate storage key and save to storage backend
        storage_key = generate_storage_key(context.id, user_id)
        context.type_data = {
            **context.type_data,
            "storage_key": storage_key,
        }

        try:
            if external_storage is not None:
                stored = external_storage.store(
                    db=db,
                    user_id=user_id,
                    filename=filename,
                    mime_type=mime_type,
                    data=binary_data,
                )
                context.type_data = {
                    **(context.type_data or {}),
                    "storage_backend": stored.backend_type,
                    "storage_key": stored.storage_key,
                    "is_encrypted": False,
                    "encryption_version": 0,
                    **stored.type_data,
                }
                context.binary_data = b""
            else:
                self._store_attachment_binary(
                    storage_backend=storage_backend,
                    context=context,
                    filename=filename,
                    mime_type=mime_type,
                    file_size=file_size,
                    binary_data=binary_data,
                )
        except Exception as exc:
            logger.exception(f"Failed to save context {context.id} to storage: {exc}")
            if commit:
                db.rollback()
            raise

        if external_storage is not None and stored.skip_parsing:
            context.status = ContextStatus.READY.value
            truncation_info = None
        else:
            context.status = ContextStatus.PARSING.value
            db.flush()
            try:
                truncation_info = self._parse_and_update_context(
                    context=context,
                    binary_data=binary_data,
                    extension=extension,
                )
            except DocumentParseError:
                if commit:
                    db.commit()
                raise

        if commit:
            db.commit()
            db.refresh(context)
        else:
            db.flush()

        logger.info(
            f"Attachment uploaded successfully: id={context.id}, "
            f"filename={filename}, text_length={context.text_length}, "
            f"storage_backend={context.storage_backend}, "
            f"truncated={truncation_info.is_truncated if truncation_info else False}"
        )

        return context, truncation_info

    def overwrite_attachment(
        self,
        db: Session,
        context_id: int,
        user_id: int,
        filename: str,
        binary_data: bytes,
    ) -> Tuple[SubtaskContext, Optional[TruncationInfo]]:
        """
        Overwrite an existing attachment with owner validation.

        Args:
            db: Database session
            context_id: Attachment context ID to overwrite
            user_id: User ID for ownership validation (required)
            filename: New filename
            binary_data: New file binary data

        Returns:
            Tuple of (Updated SubtaskContext record, TruncationInfo if truncated)

        Raises:
            NotFoundException: If context not found or user is not the owner
        """
        context = self.get_context(db, context_id, user_id)
        if context.context_type != ContextType.ATTACHMENT.value:
            raise NotFoundException(f"Context {context_id} not found")

        return self._overwrite_attachment_impl(db, context, filename, binary_data)

    def overwrite_attachment_internal(
        self,
        db: Session,
        context_id: int,
        filename: str,
        reason: str,
        binary_data: bytes,
    ) -> Tuple[SubtaskContext, Optional[TruncationInfo]]:
        """
        Overwrite an existing attachment without owner validation.

        Trusted internal path — caller must enforce business-level authorization
        before calling. Used by knowledge management and conversion callbacks
        where the caller has already verified permissions at a higher level.

        Args:
            db: Database session
            context_id: Attachment context ID to overwrite
            filename: New filename
            reason: Audit reason (e.g. "knowledge_manage", "conversion_callback")
            binary_data: New file binary data

        Returns:
            Tuple of (Updated SubtaskContext record, TruncationInfo if truncated)

        Raises:
            NotFoundException: If context not found
        """
        context = self.get_context(db, context_id)
        if context.context_type != ContextType.ATTACHMENT.value:
            raise NotFoundException(f"Context {context_id} not found")

        logger.info(
            f"Internal attachment overwrite: context_id={context_id}, "
            f"reason={reason}, owner_user_id={context.user_id}"
        )

        return self._overwrite_attachment_impl(db, context, filename, binary_data)

    def _overwrite_attachment_impl(
        self,
        db: Session,
        context: SubtaskContext,
        filename: str,
        binary_data: bytes,
    ) -> Tuple[SubtaskContext, Optional[TruncationInfo]]:
        """Shared implementation for attachment overwrite."""
        extension, file_size, mime_type = self._validate_attachment_input(
            filename, binary_data
        )

        storage_backend = get_storage_backend(db)
        storage_key = context.storage_key or generate_storage_key(
            context.id, context.user_id
        )

        self._reset_attachment_context(
            context=context,
            filename=filename,
            extension=extension,
            file_size=file_size,
            mime_type=mime_type,
            storage_backend=storage_backend.backend_type,
            storage_key=storage_key,
        )
        db.flush()

        try:
            self._store_attachment_binary(
                storage_backend=storage_backend,
                context=context,
                filename=filename,
                mime_type=mime_type,
                file_size=file_size,
                binary_data=binary_data,
            )
        except StorageError as e:
            logger.exception(
                f"Failed to overwrite context {context.id} in storage: {e}"
            )
            db.rollback()
            raise

        context.status = ContextStatus.PARSING.value
        db.flush()

        try:
            truncation_info = self._parse_and_update_context(
                context=context,
                binary_data=binary_data,
                extension=extension,
            )
        except DocumentParseError:
            db.commit()
            raise

        db.commit()
        db.refresh(context)

        logger.info(
            f"Attachment overwritten successfully: id={context.id}, "
            f"filename={filename}, text_length={context.text_length}, "
            f"storage_backend={storage_backend.backend_type}, "
            f"truncated={truncation_info.is_truncated if truncation_info else False}"
        )

        return context, truncation_info

    def get_attachment_binary_data(
        self,
        db: Session,
        context: SubtaskContext,
    ) -> Optional[bytes]:
        """
        Get binary data for an attachment from the appropriate storage backend.

        Decryption is handled at this service layer, so storage backends
        don't need to implement encryption/decryption logic.

        Args:
            db: Database session
            context: SubtaskContext record

        Returns:
            Binary data (decrypted if necessary) or None if not found
        """
        if context.context_type != ContextType.ATTACHMENT.value:
            return None

        storage_key = context.storage_key
        if not storage_key:
            logger.warning(
                f"Context {context.id} has no storage_key for storage backend"
            )
            return None

        # Retrieve raw data from storage backend
        storage_backend = get_storage_backend(db)
        binary_data = storage_backend.get(storage_key)

        if binary_data is None:
            return None

        # Decrypt at service layer if data is encrypted
        is_encrypted = False
        if context.type_data and isinstance(context.type_data, dict):
            is_encrypted = context.type_data.get("is_encrypted", False)

        if is_encrypted:
            logger.debug(f"Decrypting attachment data for context {context.id}")
            binary_data = decrypt_attachment(binary_data)

        return binary_data

    def copy_attachment_for_user(
        self,
        db: Session,
        source_context: SubtaskContext,
        target_user_id: int,
        source_metadata: Optional[Dict[str, Any]] = None,
    ) -> SubtaskContext:
        """Copy a trusted source attachment into a target user's unlinked context.

        This is used for system-owned templates such as quick launch preset
        attachments. Callers must verify the source context is allowed by their
        business rules before invoking this method.
        """
        if source_context.context_type != ContextType.ATTACHMENT.value:
            raise ValueError("source_context must be an attachment")
        if source_context.status != ContextStatus.READY.value:
            raise ValueError("source attachment must be ready")
        if target_user_id <= 0:
            raise ValueError("target_user_id must be positive")

        binary_data = self.get_attachment_binary_data(db, source_context)
        if binary_data is None:
            raise StorageError(
                f"Failed to read source attachment {source_context.id} binary data"
            )

        storage_backend = get_storage_backend(db)
        copied_context = self._create_attachment_context(
            user_id=target_user_id,
            filename=source_context.original_filename,
            extension=source_context.file_extension,
            file_size=source_context.file_size,
            mime_type=source_context.mime_type,
            subtask_id=self.UNLINKED_SUBTASK_ID,
            storage_backend=storage_backend.backend_type,
        )
        db.add(copied_context)
        db.flush()

        storage_key = generate_storage_key(copied_context.id, target_user_id)
        copied_context.type_data = {
            **copied_context.type_data,
            "storage_key": storage_key,
            "source_attachment_id": source_context.id,
            **(source_metadata or {}),
        }

        try:
            self._store_attachment_binary(
                storage_backend=storage_backend,
                context=copied_context,
                filename=copied_context.original_filename,
                mime_type=copied_context.mime_type,
                file_size=copied_context.file_size,
                binary_data=binary_data,
            )
        except StorageError as e:
            logger.exception(
                f"Failed to copy source attachment {source_context.id}: {e}"
            )
            db.rollback()
            raise

        copied_context.extracted_text = source_context.extracted_text or ""
        copied_context.text_length = source_context.text_length or 0
        copied_context.image_base64 = source_context.image_base64 or ""
        copied_context.status = ContextStatus.READY.value
        copied_context.error_message = ""

        db.commit()
        db.refresh(copied_context)

        logger.info(
            f"Copied attachment {source_context.id} for user {target_user_id}: "
            f"new_context_id={copied_context.id}"
        )
        return copied_context

    def get_attachment_url(
        self,
        db: Session,
        context: SubtaskContext,
        expires: int = 3600,
    ) -> Optional[str]:
        """
        Get a URL for accessing the attachment file.

        Only supported for storage backends that provide URL access (S3, MinIO).
        Returns None for MySQL backend.

        Args:
            db: Database session
            context: SubtaskContext record
            expires: URL expiration time in seconds (default: 3600)

        Returns:
            URL string if supported, None otherwise
        """
        if context.context_type != ContextType.ATTACHMENT.value:
            return None

        storage_key = context.storage_key
        if not storage_key or context.storage_backend == "mysql":
            return None

        storage_backend = get_storage_backend(db)
        return storage_backend.get_url(storage_key, expires)

    def is_image_context(self, context: SubtaskContext) -> bool:
        """
        Check if context is an image attachment.

        Args:
            context: SubtaskContext record

        Returns:
            True if the context is an image attachment
        """
        if context.context_type != ContextType.ATTACHMENT.value:
            return False
        return context.file_extension.lower() in self.IMAGE_EXTENSIONS

    def build_vision_content_block(
        self,
        context: SubtaskContext,
    ) -> Optional[Dict[str, Any]]:
        """
        Build an OpenAI-compatible vision content block for an image attachment.

        Args:
            context: SubtaskContext record with image_base64 data

        Returns:
            Vision content block dict, or None if not an image or no image data
        """
        if not self.is_image_context(context) or not context.image_base64:
            return None

        return {
            "type": "image_url",
            "image_url": {
                "url": f"data:{context.mime_type};base64,{context.image_base64}"
            },
        }

    def build_document_text_prefix(
        self,
        context: SubtaskContext,
        task_id: Optional[int] = None,
        subtask_id: Optional[int] = None,
    ) -> Optional[str]:
        """
        Build a text prefix containing document content for prepending to messages.

        Includes attachment metadata (id, filename, mime_type, file_size, url, sandbox_path).

        Args:
            context: SubtaskContext record with extracted_text
            task_id: Optional task ID for building sandbox path
            subtask_id: Optional subtask ID for building sandbox path
        Returns:
            Formatted text prefix without XML tags, or None if no extracted text
        """
        if not context.extracted_text:
            return None

        # Build attachment metadata header (shared with chat_shell loader).
        # When the parser truncated the file, prepend a length-free partial-content
        # notice so modes without the chat_shell preview (executor / device) still
        # know the text is incomplete and the full file should be read.
        filename = context.original_filename
        sandbox_path = build_sandbox_path(task_id, subtask_id, filename)
        header = build_attachment_header(
            attachment_id=context.id,
            filename=filename,
            mime_type=context.mime_type or "unknown",
            file_size=context.file_size or 0,
            sandbox_path=sandbox_path,
        )
        # Bound the inline copy: the injected text is only a preview (the full
        # file stays reachable via the downloaded file / sandbox, or read_attachment
        # in chat_shell), so cap it well below the stored length. This is the only
        # length guard for modes without the chat_shell token preview (executor /
        # device).
        inject_text, inj_truncated = truncate_for_injection(
            context.extracted_text, settings.ATTACHMENT_INJECT_MAX_CHARS
        )
        # Single partial-content signal: when the injection was capped, its inline
        # marker already flags partiality and points to the file. Fall back to a
        # prefix note only when parsing truncated the stored text but the inject
        # cap did not re-truncate (rare; e.g. an unusually small cap).
        note = build_truncation_note(context.is_truncated and not inj_truncated)
        return f"{header}\n{note}{inject_text}\n\n"

    # ==================== Knowledge Base Operations ====================

    def create_knowledge_base_context(
        self,
        db: Session,
        user_id: int,
        data: KnowledgeBaseContextCreate,
        subtask_id: int = 0,
    ) -> SubtaskContext:
        return subtask_contexts.create_knowledge_base_context(
            db=db, user_id=user_id, data=data, subtask_id=subtask_id
        )

    def update_knowledge_base_retrieval_result(
        self,
        db: Session,
        context_id: int,
        extracted_text: str,
        sources: List[Dict[str, Any]],
        injection_mode: str,
        query: str,
        chunks_count: int,
        restricted_mode: bool = False,
    ) -> Optional[SubtaskContext]:
        return subtask_contexts.update_knowledge_base_retrieval_result(
            db=db,
            context_id=context_id,
            extracted_text=extracted_text,
            sources=sources,
            injection_mode=injection_mode,
            query=query,
            chunks_count=chunks_count,
            restricted_mode=restricted_mode,
        )

    def mark_knowledge_base_context_failed(
        self,
        db: Session,
        context_id: int,
        error_message: str,
    ) -> Optional[SubtaskContext]:
        return subtask_contexts.mark_knowledge_base_context_failed(
            db=db, context_id=context_id, error_message=error_message
        )

    def update_knowledge_base_kb_head_result(
        self,
        db: Session,
        context_id: int,
        document_ids: List[int],
        offset: int = 0,
        limit: int = 50000,
    ) -> Optional[SubtaskContext]:
        return subtask_contexts.update_knowledge_base_kb_head_result(
            db=db,
            context_id=context_id,
            document_ids=document_ids,
            offset=offset,
            limit=limit,
        )

    def create_knowledge_base_context_with_result(
        self,
        db: Session,
        subtask_id: int,
        knowledge_id: int,
        user_id: int,
        tool_type: str,
        result_data: Dict[str, Any],
        kb_name: Optional[str] = None,
    ) -> SubtaskContext:
        return subtask_contexts.create_knowledge_base_context_with_result(
            db=db,
            subtask_id=subtask_id,
            knowledge_id=knowledge_id,
            user_id=user_id,
            tool_type=tool_type,
            result_data=result_data,
            kb_name=kb_name,
        )

    def build_knowledge_base_text_prefix(
        self,
        context: SubtaskContext,
    ) -> Optional[str]:
        return subtask_contexts.build_knowledge_base_text_prefix(context=context)

    def get_knowledge_base_contexts_by_subtask(
        self,
        db: Session,
        subtask_id: int,
    ) -> List[SubtaskContext]:
        return subtask_contexts.get_knowledge_base_contexts_by_subtask(
            db=db, subtask_id=subtask_id
        )

    def get_knowledge_base_context_by_subtask_and_kb_id(
        self,
        db: Session,
        subtask_id: int,
        knowledge_id: int,
    ) -> Optional[SubtaskContext]:
        return subtask_contexts.get_knowledge_base_context_by_subtask_and_kb_id(
            db=db, subtask_id=subtask_id, knowledge_id=knowledge_id
        )

    def get_knowledge_base_context_map_by_subtask(
        self,
        db: Session,
        subtask_id: int,
        knowledge_ids: Optional[List[int]] = None,
    ) -> Dict[int, SubtaskContext]:
        return subtask_contexts.get_knowledge_base_context_map_by_subtask(
            db=db, subtask_id=subtask_id, knowledge_ids=knowledge_ids
        )

    def get_knowledge_base_meta_for_task(
        self,
        db: Session,
        task_id: int,
    ) -> List[Dict[str, Any]]:
        # Get all subtask IDs for the task
        subtask_ids = [
            subtask.id
            for subtask in subtask_store.list_by_task_unfiltered(db, task_id=task_id)
        ]

        return subtask_contexts.metadata_for_subtasks(db, subtask_ids)

    # ==================== Common Operations ====================

    def get_context(
        self,
        db: Session,
        context_id: int,
        user_id: Optional[int] = None,
    ) -> SubtaskContext:
        """
        Get context by ID with optional user ownership check.

        Args:
            db: Database session
            context_id: Context ID
            user_id: Optional user ID for ownership check

        Returns:
            SubtaskContext record

        Raises:
            NotFoundException: If context not found
        """
        query = db.query(SubtaskContext).filter(SubtaskContext.id == context_id)

        if user_id is not None:
            query = query.filter(SubtaskContext.user_id == user_id)

        context = query.first()
        if not context:
            raise NotFoundException(f"Context {context_id} not found")

        return context

    def get_context_optional(
        self,
        db: Session,
        context_id: int,
        user_id: Optional[int] = None,
    ) -> Optional[SubtaskContext]:
        """
        Get context by ID, returning None if not found.

        Args:
            db: Database session
            context_id: Context ID
            user_id: Optional user ID for ownership check

        Returns:
            SubtaskContext record or None
        """
        try:
            return self.get_context(db, context_id, user_id)
        except NotFoundException:
            return None

    def link_to_subtask(
        self,
        db: Session,
        context_id: int,
        subtask_id: int,
        user_id: Optional[int] = None,
    ) -> Optional[SubtaskContext]:
        """
        Link a context to a subtask.

        Args:
            db: Database session
            context_id: Context ID
            subtask_id: Subtask ID to link to
            user_id: Optional user ID for ownership check

        Returns:
            Updated SubtaskContext or None if not found
        """
        context = self.get_context_optional(db, context_id, user_id)

        if context is None:
            return None

        context.subtask_id = subtask_id
        db.commit()
        db.refresh(context)

        logger.info(f"Context {context_id} linked to subtask {subtask_id}")

        return context

    def link_many_to_subtask(
        self,
        db: Session,
        context_ids: List[int],
        subtask_id: int,
    ) -> None:
        """
        Link multiple contexts to a subtask.

        Args:
            db: Database session
            context_ids: List of context IDs
            subtask_id: Subtask ID to link to
        """
        if not context_ids:
            return

        db.query(SubtaskContext).filter(SubtaskContext.id.in_(context_ids)).update(
            {"subtask_id": subtask_id},
            synchronize_session=False,
        )
        db.commit()

        logger.info(f"Linked {len(context_ids)} contexts to subtask {subtask_id}")

    def get_by_subtask(
        self,
        db: Session,
        subtask_id: int,
    ) -> List[SubtaskContext]:
        """
        Get all contexts for a subtask.

        Args:
            db: Database session
            subtask_id: Subtask ID

        Returns:
            List of SubtaskContext records
        """
        return (
            db.query(SubtaskContext)
            .filter(SubtaskContext.subtask_id == subtask_id)
            .order_by(SubtaskContext.created_at)
            .all()
        )

    def get_briefs_by_subtask(
        self,
        db: Session,
        subtask_id: int,
    ) -> List[SubtaskContextBrief]:
        """
        Get brief context info for message display.

        Args:
            db: Database session
            subtask_id: Subtask ID

        Returns:
            List of SubtaskContextBrief objects
        """
        contexts = (
            db.query(SubtaskContext)
            .options(defer(SubtaskContext.binary_data))
            .filter(SubtaskContext.subtask_id == subtask_id)
            .order_by(SubtaskContext.created_at)
            .all()
        )
        return [SubtaskContextBrief.from_model(c) for c in contexts]

    def get_attachments_by_subtask(
        self,
        db: Session,
        subtask_id: int,
    ) -> List[SubtaskContext]:
        """
        Get only attachment contexts for a subtask.

        Args:
            db: Database session
            subtask_id: Subtask ID

        Returns:
            List of attachment SubtaskContext records
        """
        return (
            db.query(SubtaskContext)
            .filter(
                SubtaskContext.subtask_id == subtask_id,
                SubtaskContext.context_type == ContextType.ATTACHMENT.value,
            )
            .order_by(SubtaskContext.created_at)
            .all()
        )

    def get_attachment_by_subtask(
        self,
        db: Session,
        subtask_id: int,
    ) -> Optional[SubtaskContext]:
        """
        Get the first attachment for a subtask (for backward compatibility).

        Args:
            db: Database session
            subtask_id: Subtask ID

        Returns:
            First attachment SubtaskContext or None
        """
        return (
            db.query(SubtaskContext)
            .filter(
                SubtaskContext.subtask_id == subtask_id,
                SubtaskContext.context_type == ContextType.ATTACHMENT.value,
            )
            .order_by(SubtaskContext.created_at)
            .first()
        )

    def get_attachments_by_task(
        self,
        db: Session,
        task_id: int,
    ) -> List[SubtaskContext]:
        """
        Get all attachment contexts for a task (across all subtasks).

        This method is used by the executor to pre-download all attachments
        for a task at sandbox startup.

        Args:
            db: Database session
            task_id: Task ID

        Returns:
            List of attachment SubtaskContext records for all subtasks of the task
        """
        subtask_ids = subtask_store.ids_query_by_task(db, task_id=task_id)

        # Resolve membership in SQL without loading the task's messages.
        return (
            db.query(SubtaskContext)
            .filter(
                SubtaskContext.subtask_id.in_(subtask_ids),
                SubtaskContext.context_type == ContextType.ATTACHMENT.value,
                SubtaskContext.status == ContextStatus.READY.value,
            )
            .order_by(SubtaskContext.created_at)
            .all()
        )

    def delete_context(
        self,
        db: Session,
        context_id: int,
        user_id: int,
        *,
        keep_row_on_storage_failure: bool = False,
    ) -> bool:
        """
        Delete a context.

        Only allows deletion of contexts that are not linked to a subtask.
        Also deletes the binary data from the storage backend for attachments.

        Args:
            db: Database session
            context_id: Context ID
            user_id: User ID for ownership check
            keep_row_on_storage_failure: Keep the database row so a scoped
                cleanup task can retry a failed storage deletion

        Returns:
            True if deleted, False if not found or cannot be deleted
        """
        context = self.get_context_optional(db, context_id, user_id)

        if context is None:
            return False

        return self._delete_unlinked_context(
            db,
            context,
            keep_row_on_storage_failure=keep_row_on_storage_failure,
        )

    def delete_unlinked_context_by_id(self, db: Session, context_id: int) -> bool:
        """Delete an unlinked context for trusted ownership-cleanup callers."""
        context = db.get(SubtaskContext, context_id)
        if context is None:
            return False
        return self._delete_unlinked_context(db, context)

    @staticmethod
    def _delete_unlinked_context(
        db: Session,
        context: SubtaskContext,
        *,
        keep_row_on_storage_failure: bool = False,
    ) -> bool:
        context_id = context.id

        # Only allow deletion of unlinked contexts (subtask_id == 0)
        if context.subtask_id > 0:
            logger.warning(
                f"Cannot delete context {context_id}: linked to subtask {context.subtask_id}"
            )
            return False

        # Delete from storage backend if attachment with storage_key
        if context.context_type == ContextType.ATTACHMENT.value and context.storage_key:
            try:
                storage_backend = get_storage_backend(db)
                if not storage_backend.delete(context.storage_key):
                    logger.warning(
                        "Storage did not delete context %s",
                        context_id,
                    )
                    if keep_row_on_storage_failure:
                        return False
            except StorageError as e:
                logger.warning(
                    f"Failed to delete context {context_id} from storage: {e}"
                )
                if keep_row_on_storage_failure:
                    return False
                # Preserve the existing contract for ordinary contexts: a
                # storage failure does not block deletion of the database row.

        db.delete(context)
        db.commit()

        logger.info(f"Context {context_id} deleted")

        return True

    def get_unlinked_contexts(
        self,
        db: Session,
        user_id: int,
    ) -> List[SubtaskContext]:
        """
        Get unlinked contexts for a user.

        Args:
            db: Database session
            user_id: User ID

        Returns:
            List of unlinked SubtaskContext records
        """
        return (
            db.query(SubtaskContext)
            .filter(
                SubtaskContext.user_id == user_id,
                SubtaskContext.subtask_id == self.UNLINKED_SUBTASK_ID,
            )
            .order_by(SubtaskContext.created_at.desc())
            .all()
        )


# Global service instance
context_service = ContextService()
