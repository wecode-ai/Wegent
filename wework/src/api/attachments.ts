import { normalizeClipboardImageFiles } from '@/lib/clipboard-images'
import {
  MAX_FILE_SIZE,
  isValidFileSize,
  toAttachmentResponse,
} from '@wegent/chat-core/attachment-response'
export { MAX_FILE_SIZE, isValidFileSize } from '@wegent/chat-core/attachment-response'
import type { Attachment } from '@/types/api'
import { getRuntimeConfig } from '@/config/runtime'
import { createHttpClient } from './http'

export interface AttachmentApi {
  uploadAttachment: (file: File, onProgress?: (progress: number) => void) => Promise<Attachment>
  deleteAttachment: (attachmentId: number) => Promise<void>
  fetchAttachmentBlob: (attachmentId: number) => Promise<Blob>
}

interface CreateAttachmentApiOptions {
  apiBaseUrl?: string
  getToken?: () => string | null
}

const uploadErrorCodes = new Map([
  ['legacy_doc', 'attachment_legacy_format'],
  ['legacy_xls', 'attachment_legacy_format'],
  ['legacy_ppt', 'attachment_legacy_format'],
  ['unsupported_type', 'attachment_unsupported'],
  ['unrecognized_type', 'attachment_unsupported'],
  ['encrypted_pdf', 'attachment_encrypted'],
  ['parse_failed', 'attachment_unreadable'],
])

export function attachmentUploadError(
  filename: string,
  message: string,
  errorCode?: string,
  status?: number
) {
  const extension = /\.[^.]+$/.exec(filename)?.[0].toLowerCase() ?? ''
  const limit = /([\d.]+) MB/.exec(message)?.[1]
  return Object.assign(new Error(message), {
    errorCode: errorCode === 'attachment_too_large' && limit ? 'attachment_over_limit' : errorCode,
    status,
    messageValues: { filename, format: `${extension}x`, limit: String(Number(limit)) },
  })
}

function uploadErrorCode(message: string, status: number): string | undefined {
  // The server sends these rejections as plain text without an error code.
  if (message.startsWith('Unsupported file type')) return 'attachment_unsupported'
  if (message === 'File is empty') return 'attachment_empty'
  if (status === 413 || message.startsWith('File size exceeds')) return 'attachment_too_large'
  return status === 500 ? 'attachment_server' : undefined
}

function rejectedUploadError(file: File, status: number, responseText: string) {
  let detail: unknown
  try {
    detail = JSON.parse(responseText)?.detail
  } catch {
    // A proxy can answer without JSON. The status still explains the failure.
  }
  if (detail && typeof detail === 'object') {
    const { message, error_code: code } = detail as { message?: unknown; error_code?: unknown }
    const text = typeof message === 'string' ? message : 'Upload failed'
    const knownCode = typeof code === 'string' ? uploadErrorCodes.get(code) : undefined
    return attachmentUploadError(
      file.name,
      text,
      knownCode ?? uploadErrorCode(text, status),
      status
    )
  }
  const message = typeof detail === 'string' && detail ? detail : `Upload failed: ${status}`
  return attachmentUploadError(file.name, message, uploadErrorCode(message, status), status)
}

export function createAttachmentApi(options: CreateAttachmentApiOptions = {}): AttachmentApi {
  const apiBaseUrl = options.apiBaseUrl ?? getRuntimeConfig().apiBaseUrl
  const getToken = options.getToken ?? (() => localStorage.getItem('auth_token'))

  return {
    async uploadAttachment(sourceFile, onProgress) {
      const [file] = await normalizeClipboardImageFiles([sourceFile])
      if (!isValidFileSize(file.size)) {
        return Promise.reject(
          attachmentUploadError(
            file.name,
            `File size exceeds ${MAX_FILE_SIZE / (1024 * 1024)} MB`,
            'attachment_too_large'
          )
        )
      }

      const formData = new FormData()
      formData.append('file', file)

      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()

        xhr.upload.addEventListener('progress', event => {
          if (event.lengthComputable && onProgress) {
            onProgress(Math.round((event.loaded / event.total) * 100))
          }
        })

        xhr.addEventListener('load', () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              const response = JSON.parse(xhr.responseText)
              resolve(toAttachmentResponse(response, file))
            } catch {
              reject(new Error('Failed to parse upload response'))
            }
            return
          }

          reject(rejectedUploadError(file, xhr.status, xhr.responseText))
        })

        xhr.addEventListener('error', () =>
          reject(
            attachmentUploadError(file.name, 'Network error during upload', 'attachment_connection')
          )
        )
        xhr.addEventListener('abort', () => reject(new Error('Upload cancelled')))

        xhr.open('POST', `${apiBaseUrl}/attachments/upload`)
        const token = getToken()
        if (token) {
          xhr.setRequestHeader('Authorization', `Bearer ${token}`)
        }
        xhr.send(formData)
      })
    },
    async deleteAttachment(attachmentId) {
      const client = createHttpClient({ baseUrl: apiBaseUrl, getToken })
      await client.delete(`/attachments/${attachmentId}`)
    },
    fetchAttachmentBlob(attachmentId) {
      const client = createHttpClient({ baseUrl: apiBaseUrl, getToken })
      return client.getBlob(`/attachments/${attachmentId}/download`)
    },
  }
}

export function uploadAttachment(
  file: File,
  onProgress?: (progress: number) => void
): Promise<Attachment> {
  return createAttachmentApi().uploadAttachment(file, onProgress)
}

export function deleteAttachment(attachmentId: number): Promise<void> {
  return createAttachmentApi().deleteAttachment(attachmentId)
}

export function fetchAttachmentBlob(attachmentId: number): Promise<Blob> {
  return createAttachmentApi().fetchAttachmentBlob(attachmentId)
}
