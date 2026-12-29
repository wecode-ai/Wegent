import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { formatOperationError } from '@/lib/operation-error'
import { createAttachmentApi, deleteAttachment, uploadAttachment } from './attachments'

const originalCreateObjectUrl = URL.createObjectURL

const httpMocks = vi.hoisted(() => ({
  createHttpClient: vi.fn(),
}))

vi.mock('@/config/runtime', () => ({
  getRuntimeConfig: () => ({
    appBasePath: '',
    apiBaseUrl: '/api',
    socketBaseUrl: '',
    socketPath: '/socket.io',
    loginMode: 'all',
    oidcLoginText: '',
    cloudDeviceScalingWikiUrl: '',
  }),
}))

vi.mock('./http', () => ({
  createHttpClient: httpMocks.createHttpClient,
}))

function mockClient(overrides = {}) {
  return {
    get: vi.fn(),
    getBlob: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    ...overrides,
  }
}

describe('attachment API', () => {
  test('rejects oversized cloud uploads before creating a network request', async () => {
    const xhr = vi.fn()
    vi.stubGlobal('XMLHttpRequest', xhr)
    const file = new File(['test data'], 'large.log')
    Object.defineProperty(file, 'size', { value: 378989795 })

    await expect(createAttachmentApi().uploadAttachment(file)).rejects.toThrow(
      'File size exceeds 100 MB'
    )
    expect(xhr).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    httpMocks.createHttpClient.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    URL.createObjectURL = originalCreateObjectUrl
  })

  test('uploads through XMLHttpRequest and preserves progress in Electron', async () => {
    const response = {
      id: 7,
      filename: 'image.png',
      file_size: 5,
      mime_type: 'image/png',
      status: 'ready',
      text_length: null,
      error_message: null,
      error_code: null,
    }
    const open = vi.fn()
    const send = vi.fn(function (this: XMLHttpRequest) {
      this.upload.dispatchEvent(
        new ProgressEvent('progress', { lengthComputable: true, loaded: 5, total: 5 })
      )
      Object.defineProperty(this, 'status', { configurable: true, value: 200 })
      Object.defineProperty(this, 'responseText', {
        configurable: true,
        value: JSON.stringify(response),
      })
      this.dispatchEvent(new Event('load'))
    })
    class XMLHttpRequestMock extends EventTarget {
      upload = new EventTarget()
      status = 0
      responseText = ''
      open = open
      send = send
      setRequestHeader = vi.fn()
    }
    vi.stubGlobal('XMLHttpRequest', XMLHttpRequestMock)
    URL.createObjectURL = vi.fn(() => 'blob:uploaded-image-preview')
    const progress = vi.fn()
    const file = new File(['image'], 'image.png', { type: 'image/png' })

    const attachment = await uploadAttachment(file, progress)

    expect(open).toHaveBeenCalledWith('POST', '/api/attachments/upload')
    expect(send).toHaveBeenCalledWith(expect.any(FormData))
    expect((send.mock.calls[0][0] as FormData).get('file')).toBe(file)
    expect(progress).toHaveBeenCalledOnce()
    expect(progress).toHaveBeenCalledWith(100)
    expect(attachment).toMatchObject({
      id: 7,
      filename: 'image.png',
      file_extension: '.png',
      local_preview_url: 'blob:uploaded-image-preview',
      subtask_id: null,
    })
    expect(URL.createObjectURL).toHaveBeenCalledWith(file)
  })

  test.each([
    [
      '报表.xls',
      400,
      { detail: { message: 'Legacy .xls format', error_code: 'legacy_xls' } },
      ['报表.xls', '.xlsx'],
      'legacy_format',
    ],
    ['照片.webp', 400, { detail: 'Unsupported file type: .webp' }, ['照片.webp'], 'unsupported'],
    ['录像.mp4', 413, '<html>Request Entity Too Large</html>', ['录像.mp4'], 'too_large'],
    [
      '录像.mov',
      400,
      { detail: 'File size exceeds maximum limit (50.0 MB)' },
      ['录像.mov', '50 MB'],
      'over_limit',
    ],
    [
      '合同.docx',
      400,
      { detail: { message: 'Failed to parse Word document', error_code: 'parse_failed' } },
      ['合同.docx'],
      'unreadable',
    ],
    [
      '合同.pdf',
      400,
      { detail: { message: 'Encrypted', error_code: 'encrypted_pdf' } },
      ['合同.pdf'],
      'encrypted',
    ],
    ['空白.txt', 400, { detail: 'File is empty' }, ['空白.txt'], 'empty'],
    ['图.png', 500, { detail: 'Failed to upload attachment' }, ['图.png'], 'server'],
    [
      '图纸.pdf',
      413,
      { detail: { message: 'Too large', error_code: 'constructor' } },
      ['图纸.pdf'],
      'too_large',
    ],
    ['断网.txt', 0, '', ['断网.txt'], 'connection'],
  ])('explains why the server rejected %s', async (name, status, body, expected, reason) => {
    class XMLHttpRequestMock extends EventTarget {
      upload = new EventTarget()
      status = status
      responseText = typeof body === 'string' ? body : JSON.stringify(body)
      open = vi.fn()
      setRequestHeader = vi.fn()
      send() {
        this.dispatchEvent(new Event(status ? 'load' : 'error'))
      }
    }
    vi.stubGlobal('XMLHttpRequest', XMLHttpRequestMock)

    const error = await uploadAttachment(new File(['data'], name)).catch(cause => cause)

    expect(error.errorCode).toBe(`attachment_${reason}`)
    const message = formatOperationError(error, 'fallback')
    expect(message).not.toBe('fallback')
    expect(message).not.toContain('{{')
    for (const text of expected) expect(message).toContain(text)
  })

  test('deletes through the shared HTTP client', async () => {
    const deleteRequest = vi.fn().mockResolvedValue(undefined)
    httpMocks.createHttpClient.mockReturnValue(mockClient({ delete: deleteRequest }))

    await deleteAttachment(12)

    expect(httpMocks.createHttpClient).toHaveBeenCalledWith({
      baseUrl: '/api',
      getToken: expect.any(Function),
    })
    expect(deleteRequest).toHaveBeenCalledWith('/attachments/12')
  })

  test('downloads through the configured backend client', async () => {
    const blob = new Blob(['image'], { type: 'image/png' })
    const getBlob = vi.fn().mockResolvedValue(blob)
    httpMocks.createHttpClient.mockReturnValue(mockClient({ getBlob }))
    const getToken = vi.fn(() => 'cloud-token')

    const result = await createAttachmentApi({
      apiBaseUrl: 'https://cloud.example.com/api',
      getToken,
    }).fetchAttachmentBlob(42)

    expect(httpMocks.createHttpClient).toHaveBeenCalledWith({
      baseUrl: 'https://cloud.example.com/api',
      getToken,
    })
    expect(getBlob).toHaveBeenCalledWith('/attachments/42/download')
    expect(result).toBe(blob)
  })
})
