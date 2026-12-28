// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Multimodal (video/image) file-type constants.
 *
 * Kept in wecode so the open-source apis/attachments.ts stays unmodified.
 * Mirrors the backend `_MULTIMODAL_EXTENSIONS` (shared.utils.multimodal_ext)
 * so UI selection, size limits, and prompt routing match the backend pipeline.
 */

import { VIDEO_EXTENSIONS, isImageExtension } from '@/apis/attachments'

/**
 * Image extensions accepted by the multimodal pipeline.
 * Mirrors backend `_MULTIMODAL_IMAGE_EXTENSIONS`.
 */
export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp']

/**
 * All extensions accepted by the multimodal pipeline (video + image).
 * Used to build the file input `accept` attribute when a KB has multimodal
 * analysis enabled.
 *
 * VIDEO_EXTENSIONS (attachments.ts) is the single source of truth for video
 * extensions and already includes `.webm`/`.m4v`, aligned with the backend
 * ``_MULTIMODAL_VIDEO_EXTENSIONS``.
 */
export const MULTIMODAL_EXTENSIONS = [...VIDEO_EXTENSIONS, ...IMAGE_EXTENSIONS]

export { isImageExtension }
