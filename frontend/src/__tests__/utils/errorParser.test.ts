// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { parseError, getErrorDisplayMessage } from '@/utils/errorParser'

describe('errorParser', () => {
  describe('parseError', () => {
    describe('database driver errors', () => {
      it('should detect MySQL error 1038 with SQL text as generic_error', () => {
        // chat:send returns {"error": str(e)}, so the driver error arrives as text
        const error =
          "(pymysql.err.OperationalError) (1038, 'Out of sort memory, consider increasing server sort buffer size')\n" +
          '[SQL: SELECT subtasks.id AS subtasks_id, subtasks.task_id AS subtasks_task_id, ' +
          'subtasks.executor_namespace AS subtasks_executor_namespace, ' +
          'subtasks.executor_name AS subtasks_executor_name FROM subtasks ' +
          'WHERE subtasks.task_id = %(task_id_1)s ORDER BY subtasks.message_id DESC, subtasks.id DESC]'
        const result = parseError(error)
        expect(result.type).toBe('generic_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect SQL text mentioning container and timeout as generic_error', () => {
        const error = '[SQL: SELECT executor_container, timeout_seconds FROM subtasks WHERE id = 1]'
        const result = parseError(error)
        expect(result.type).toBe('generic_error')
      })

      it('should still detect container errors that are not database errors', () => {
        expect(parseError('Container has stopped running').type).toBe('container_error')
        expect(parseError('executor disconnected').type).toBe('container_error')
      })

      it('should keep user-code OperationalError tracebacks as container_error', () => {
        const error =
          'Traceback (most recent call last):\n' +
          '  sqlite3.OperationalError: no such table: foo\n' +
          'executor exited with exit code 1'
        expect(parseError(error).type).toBe('container_error')
      })

      it('should keep user-code pymysql tracebacks as container_error', () => {
        const error =
          'Container exited with code 1. Logs:\n' +
          'Traceback (most recent call last):\n' +
          '  pymysql.err.OperationalError: (2003, "Can not connect to MySQL server")'
        expect(parseError(error).type).toBe('container_error')
      })

      it('should keep user-code SQLAlchemy tracebacks with SQL text as container_error', () => {
        const error =
          'Container exited immediately with code 1: executor failed. Logs:\n' +
          'Traceback (most recent call last):\n' +
          '  sqlalchemy.exc.OperationalError: (pymysql.err.OperationalError) connection lost\n' +
          '[SQL: SELECT executor_name FROM subtasks]'
        expect(parseError(error).type).toBe('container_error')
      })

      it.each(['', 'Container exited immediately: '])(
        'uses the container retry policy for Docker exit logs without a traceback (%s)',
        prefix => {
          const error =
            prefix +
            'Container exited with code 1. Logs: sqlalchemy.exc.OperationalError: connection lost'
          expect(parseError(error, 'generic_error')).toMatchObject({
            type: 'container_error',
            category: 'runtime',
            retryPolicy: 'after_change',
            retryable: false,
            originalError: error,
          })
          expect(parseError(error, 'storage_error').type).toBe('storage_error')
        }
      )

      it('should keep database service errors as generic_error', () => {
        const error = '(pymysql.err.OperationalError) (2003, "Can not connect to MySQL server")'
        expect(parseError(error).type).toBe('generic_error')
      })

      it('should not treat failure marker text inside SQL as user-code failure', () => {
        const error =
          "(pymysql.err.OperationalError) (1064, 'syntax error')\n" +
          '[SQL: INSERT INTO logs (executor_name, message) VALUES ' +
          "('worker', '\nContainer exited with code 1. Logs: Traceback (most recent call last): exit code 1')]"
        expect(parseError(error).type).toBe('generic_error')
      })
    })

    describe('forbidden/unauthorized errors', () => {
      it('should detect forbidden errors', () => {
        const error = new Error('forbidden')
        const result = parseError(error)
        expect(result.type).toBe('forbidden')
        expect(result.retryable).toBe(false)
      })

      it('should detect not allowed errors', () => {
        const result = parseError('Request not allowed')
        expect(result.type).toBe('forbidden')
        expect(result.retryable).toBe(false)
      })

      it('should detect unauthorized errors', () => {
        const result = parseError('unauthorized access')
        expect(result.type).toBe('forbidden')
        expect(result.retryable).toBe(false)
      })

      it('should detect 403 errors', () => {
        const result = parseError('403 Forbidden')
        expect(result.type).toBe('forbidden')
        expect(result.retryable).toBe(false)
      })
    })

    describe('model unsupported errors', () => {
      it('should detect multi-modal errors', () => {
        const result = parseError('multi-modal not supported')
        expect(result.type).toBe('llm_unsupported')
        expect(result.retryable).toBe(false)
      })

      it('should detect multimodal errors (no hyphen)', () => {
        const result = parseError('multimodal content not supported')
        expect(result.type).toBe('llm_unsupported')
        expect(result.retryable).toBe(false)
      })

      it('should detect llm model mismatch errors', () => {
        const result = parseError('llm model expected but received')
        expect(result.type).toBe('llm_unsupported')
        expect(result.retryable).toBe(false)
      })

      it('should detect "do not support" errors', () => {
        const result = parseError('Model do not support image input')
        expect(result.type).toBe('llm_unsupported')
        expect(result.retryable).toBe(false)
      })

      it('should detect "does not support" errors', () => {
        const result = parseError('This model does not support image processing')
        expect(result.type).toBe('llm_unsupported')
        expect(result.retryable).toBe(false)
      })

      it('should detect image not supported errors', () => {
        const result = parseError('Model not support image input')
        expect(result.type).toBe('llm_unsupported')
        expect(result.retryable).toBe(false)
      })
    })

    describe('general LLM errors', () => {
      it('should detect model not found errors', () => {
        const result = parseError('model not found')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should detect model unavailable errors', () => {
        const result = parseError('model unavailable')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should detect llm service error', () => {
        const result = parseError('llm service error')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should detect llm request failed errors', () => {
        const result = parseError('llm request failed')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should detect llm api error', () => {
        const result = parseError('llm api error occurred')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should detect llm call failed errors', () => {
        const result = parseError('llm call failed')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should detect model error', () => {
        const result = parseError('model error: invalid response')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should detect api rate limit errors', () => {
        const result = parseError('api rate limit exceeded')
        expect(result.type).toBe('rate_limit')
        expect(result.retryable).toBe(true)
      })

      it('should detect quota exceeded errors', () => {
        const result = parseError('quota exceeded for this model')
        expect(result.type).toBe('quota_exceeded')
        expect(result.retryable).toBe(false)
      })

      it('should detect token limit errors', () => {
        const result = parseError('token limit reached')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('should NOT detect "llm" substring in unrelated errors as llm_error', () => {
        // This tests the fix: model_category_type="llm" should not trigger llm_error
        const result = parseError('Task failed: {"model_category_type": "llm"}')
        expect(result.type).toBe('generic_error')
        expect(result.retryable).toBe(true)
      })

      it('should NOT detect backend response with llm field as llm_error', () => {
        const result = parseError('Error processing request with llm configuration')
        expect(result.type).toBe('generic_error')
      })
    })

    describe('invalid parameter errors', () => {
      it('should detect invalid parameter errors', () => {
        const result = parseError('invalid parameter provided')
        expect(result.type).toBe('invalid_parameter')
        expect(result.retryable).toBe(false)
      })
    })

    describe('payload too large errors', () => {
      it('should detect 413 errors', () => {
        const result = parseError('413 Payload Too Large')
        expect(result.type).toBe('payload_too_large')
        expect(result.retryable).toBe(false)
      })

      it('should detect payload too large text', () => {
        const result = parseError('payload too large')
        expect(result.type).toBe('payload_too_large')
        expect(result.retryable).toBe(false)
      })

      it('should map an oversized device callback to payload_too_large', () => {
        const result = parseError(
          'Task output exceeded the device callback limit',
          'device_callback_too_large'
        )
        expect(result).toMatchObject({
          type: 'payload_too_large',
          category: 'input',
          retryPolicy: 'after_change',
        })
      })
    })

    describe('network errors', () => {
      it('should detect network errors', () => {
        const result = parseError('network error occurred')
        expect(result.type).toBe('network_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect fetch errors', () => {
        const result = parseError('fetch failed')
        expect(result.type).toBe('network_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect connection errors', () => {
        const result = parseError('connection refused')
        expect(result.type).toBe('network_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect WebSocket not connected errors', () => {
        const result = parseError('WebSocket not connected')
        expect(result.type).toBe('network_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect websocket errors', () => {
        const result = parseError('websocket closed unexpectedly')
        expect(result.type).toBe('network_error')
        expect(result.retryable).toBe(true)
      })
    })

    describe('timeout errors', () => {
      it('should detect timeout errors', () => {
        const result = parseError('timeout error')
        expect(result.type).toBe('timeout_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect timed out errors', () => {
        const result = parseError('request timed out')
        expect(result.type).toBe('timeout_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect Chinese timeout errors as timeout_error', () => {
        const result = parseError('请求超时，请稍后重试')
        expect(result.type).toBe('timeout_error')
        expect(result.retryable).toBe(true)
      })
    })

    describe('backend-provided error types', () => {
      it('uses the canonical model-unavailable cause for legacy llm_error', () => {
        const result = parseError('provider overloaded', 'llm_error')
        expect(result.type).toBe('model_unavailable')
        expect(result.retryable).toBe(true)
      })

      it('retains a native overload code despite a misleading network message', () => {
        expect(parseError('Disconnected', 'server_overloaded')).toMatchObject({
          type: 'server_overloaded',
          category: 'model',
          retryPolicy: 'after_backoff',
          retryable: true,
        })
      })

      it.each([
        ['authentication_expired', 'access', 'after_change'],
        ['skill_deploy_failed', 'runtime', 'after_change'],
        ['executor_start_failed', 'runtime', 'unknown'],
        ['workspace_unavailable', 'runtime', 'after_change'],
        ['tool_execution_failed', 'tool', 'unknown'],
        ['connector_unavailable', 'tool', 'after_backoff'],
        ['plugin_load_failed', 'tool', 'after_change'],
        ['stream_protocol_error', 'transport', 'after_backoff'],
        ['internal_error', 'platform', 'after_backoff'],
        ['storage_error', 'platform', 'after_backoff'],
        ['dispatch_error', 'platform', 'after_backoff'],
      ])('recognizes %s without guessing from its message', (type, category, retryPolicy) => {
        expect(parseError('Something went wrong', type)).toMatchObject({
          type,
          category,
          retryPolicy,
        })
      })

      it('uses the canonical structured cause ahead of a weak LLM wrapper', () => {
        expect(
          parseError('Opaque error', 'llm_error', {
            code: 'skills_unmanaged_entries',
            retry_policy: 'after_change',
          })
        ).toMatchObject({
          type: 'skills_unmanaged_entries',
          category: 'runtime',
          retryPolicy: 'after_change',
        })
      })

      it('keeps canonical model unavailability ahead of message heuristics', () => {
        expect(parseError('executor request failed', 'model_unavailable')).toMatchObject({
          type: 'model_unavailable',
          category: 'model',
          retryPolicy: 'after_backoff',
        })
        expect(parseError('connection reset', 'model_unavailable').type).toBe('model_unavailable')
      })

      it('lets a specific backend type outrank generic metadata', () => {
        expect(
          parseError('opaque failure', 'model_service_connection_error', {
            code: 'generic_error',
          })
        ).toMatchObject({
          type: 'model_service_connection_error',
          category: 'transport',
        })
      })

      it('uses the selected cause retry policy instead of generic metadata', () => {
        expect(
          parseError('quota exceeded', 'generic_error', {
            code: 'generic_error',
            retry_policy: 'unknown',
          })
        ).toMatchObject({
          type: 'quota_exceeded',
          retryPolicy: 'after_change',
          retryable: false,
        })
      })

      it.each([
        ['Executor out of memory while handling a network request', 'container_oom'],
        ['connector not connected', 'connector_unavailable'],
        ['executor request timed out', 'timeout_error'],
        ['connection reset', 'network_error'],
      ])('keeps specific causes ahead of broad wrappers: %s', (message, type) => {
        expect(parseError(message).type).toBe(type)
      })

      it('uses a validated backend retry policy for a policy-only payload', () => {
        expect(parseError('Tool failed', undefined, { retry_policy: 'none' })).toMatchObject({
          retryPolicy: 'none',
          retryable: false,
        })
      })

      it('ignores an unrecognized retry policy', () => {
        expect(
          parseError('Disconnected', 'network_error', {
            retry_policy: 'unexpected' as never,
          })
        ).toMatchObject({ retryPolicy: 'after_backoff', retryable: true })
      })

      it('does not accept inherited object properties as backend error types', () => {
        expect(parseError('Unknown cause', 'toString')).toMatchObject({
          type: 'generic_error',
          category: 'unknown',
          retryPolicy: 'unknown',
        })
      })
    })

    describe('generic errors', () => {
      it('should classify unknown errors as generic', () => {
        const result = parseError('some random error')
        expect(result.type).toBe('generic_error')
        expect(result.retryable).toBe(true)
      })

      it('should handle Error objects', () => {
        const error = new Error('unknown error')
        const result = parseError(error)
        expect(result.type).toBe('generic_error')
        expect(result.message).toBe('unknown error')
      })

      it('should handle string errors', () => {
        const result = parseError('string error message')
        expect(result.type).toBe('generic_error')
        expect(result.message).toBe('string error message')
      })
    })

    describe('edge cases', () => {
      it('should handle empty string errors', () => {
        const result = parseError('')
        expect(result.type).toBe('generic_error')
        expect(result.message).toBe('')
      })

      it('should handle errors with special characters', () => {
        const result = parseError('Error: <script>alert("xss")</script>')
        expect(result.type).toBe('generic_error')
        expect(result.originalError).toBe('Error: <script>alert("xss")</script>')
      })

      it('should handle very long error messages', () => {
        const longMessage = 'a'.repeat(10000)
        const result = parseError(longMessage)
        expect(result.type).toBe('generic_error')
        expect(result.message).toBe(longMessage)
      })

      it('should handle errors with newlines and tabs', () => {
        const result = parseError('Error:\n\tSome details\n\tMore info')
        expect(result.type).toBe('generic_error')
      })

      it('should handle JSON-formatted error messages', () => {
        const jsonError = '{"error": "something went wrong", "code": 500}'
        const result = parseError(jsonError)
        expect(result.type).toBe('generic_error')
      })
    })

    describe('real-world scenarios', () => {
      it('recognizes the Skills directory conflict in a stored generic error', () => {
        const error = 'Agent Skills directory contains unmanaged entries'
        expect(parseError(error, 'generic_error')).toMatchObject({
          type: 'skills_unmanaged_entries',
          category: 'runtime',
          retryPolicy: 'after_change',
          retryable: false,
          originalError: error,
        })
      })

      it('keeps specific causes inside executor wrappers', () => {
        expect(parseError('Executor failed: insufficient_quota (429)').type).toBe('quota_exceeded')
        expect(parseError('Container request timed out').type).toBe('timeout_error')
        expect(parseError('Executor request failed: connection reset').type).toBe('network_error')
        expect(parseError('Executor not logged in').type).toBe('authentication_expired')
      })

      it('does not assume a bad gateway response proves a timeout', () => {
        expect(parseError('502 Bad Gateway').type).toBe('provider_error')
      })

      it('should detect model not support image from DeepSeek API response', () => {
        // Real error from DeepSeek API
        const error =
          'data: {"error":{"code":null,"message":"{\\"error\\":{\\"code\\":\\"InvalidParameter\\",\\"message\\":\\"Model do not support image input. Request id: 021768537375878a77eec5e653ab4759e46069478d0f365166e60\\",\\"param\\":\\"image_url\\",\\"type\\":\\"BadRequest\\"}}, model_id: DeepSeek-V3.2-251201","param":null,"type":"api_error"}}"'
        const result = parseError(error)
        expect(result.type).toBe('llm_unsupported')
        expect(result.retryable).toBe(false)
      })

      it('should detect peer closed connection as network error', () => {
        const error = 'peer closed connection without sending complete message body'
        const result = parseError(error)
        expect(result.type).toBe('network_error')
        expect(result.retryable).toBe(true)
      })

      it('should detect Team not found as generic error', () => {
        const error = 'Team not found'
        const result = parseError(error)
        expect(result.type).toBe('generic_error')
        expect(result.originalError).toBe('Team not found')
      })

      it('should detect WebSocket not connected error', () => {
        const error = 'WebSocket not connected'
        const result = parseError(error)
        expect(result.type).toBe('network_error')
        expect(result.retryable).toBe(true)
      })

      it('should NOT detect model_category_type="llm" as LLM error', () => {
        // This is a field value, not an actual LLM error
        const error =
          'Task failed: {"model_category_type": "llm", "status": "error", "detail": "processing failed"}'
        const result = parseError(error)
        expect(result.type).toBe('generic_error')
      })
    })

    describe('case insensitivity', () => {
      it('should handle uppercase errors', () => {
        const result = parseError('FORBIDDEN')
        expect(result.type).toBe('forbidden')
      })

      it('should handle mixed case errors', () => {
        const result = parseError('Network Error')
        expect(result.type).toBe('network_error')
      })
    })

    describe('priority of error detection', () => {
      it('should detect forbidden before other types', () => {
        // forbidden check comes first, so even if message contains "llm",
        // forbidden should take precedence
        const result = parseError('forbidden llm service error')
        expect(result.type).toBe('forbidden')
      })

      it('should detect llm_unsupported before llm_error', () => {
        // multi-modal check comes before general llm check
        const result = parseError('multimodal llm service error')
        expect(result.type).toBe('llm_unsupported')
      })
    })
  })

  describe('getErrorDisplayMessage', () => {
    const mockT = (key: string) => {
      const translations: Record<string, string> = {
        'errors.forbidden': 'Access forbidden',
        'errors.llm_unsupported': 'LLM unsupported',
        'errors.llm_error': 'LLM error',
        'errors.model_unavailable': 'Model unavailable',
        'errors.invalid_parameter': 'Invalid parameter',
        'errors.payload_too_large': 'Payload too large',
        'errors.network_error': 'Network error',
        'errors.timeout_error': 'Timeout error',
        'errors.generic_error': 'Generic error',
        'errors.skills_unmanaged_entries': 'Skills directory does not match its managed records',
        'errors.server_overloaded': 'Model service is busy',
      }
      return translations[key] || key
    }

    describe('specific error types should return friendly messages', () => {
      it('displays a known Skills error instead of the unknown-error summary', () => {
        expect(
          getErrorDisplayMessage(
            'Agent Skills directory contains unmanaged entries',
            mockT,
            'generic_error'
          )
        ).toBe('Skills directory does not match its managed records')
      })

      it('displays native model overload independently of the raw message', () => {
        expect(getErrorDisplayMessage('Disconnected', mockT, 'server_overloaded')).toBe(
          'Model service is busy'
        )
      })

      it('should return friendly message for network errors', () => {
        const message = getErrorDisplayMessage('WebSocket not connected', mockT)
        expect(message).toBe('Network error')
      })

      it('should return friendly message for timeout errors', () => {
        const message = getErrorDisplayMessage('request timed out', mockT)
        expect(message).toBe('Timeout error')
      })

      it('should return friendly message for llm_unsupported errors', () => {
        const message = getErrorDisplayMessage('Model do not support image input', mockT)
        expect(message).toBe('LLM unsupported')
      })

      it('should return friendly message for model_unavailable', () => {
        const message = getErrorDisplayMessage('model unavailable', mockT)
        expect(message).toBe('Model unavailable')
      })

      it('should return friendly message for forbidden errors', () => {
        const message = getErrorDisplayMessage('forbidden', mockT)
        expect(message).toBe('Access forbidden')
      })
    })

    describe('generic errors should return friendly i18n message', () => {
      it('should return friendly message for "Team not found"', () => {
        const message = getErrorDisplayMessage('Team not found', mockT)
        expect(message).toBe('Generic error')
      })

      it('should return friendly message for business errors', () => {
        const message = getErrorDisplayMessage('User does not have permission', mockT)
        expect(message).toBe('Generic error')
      })

      it('should return friendly message for unknown errors', () => {
        const message = getErrorDisplayMessage('Something went wrong', mockT)
        expect(message).toBe('Generic error')
      })

      it('should return friendly message for raw SDK error strings', () => {
        const message = getErrorDisplayMessage(
          'Error code: 200 - {"type": "error", "error": {"type": "not_found_error", "message": "resource not found"}}',
          mockT
        )
        expect(message).toBe('Generic error')
      })

      it('should return friendly message when error is empty', () => {
        const message = getErrorDisplayMessage('', mockT)
        expect(message).toBe('Generic error')
      })
    })

    describe('real-world scenarios from useChatStreamHandlers', () => {
      it('should handle WebSocket disconnect error', () => {
        const message = getErrorDisplayMessage('WebSocket not connected', mockT)
        expect(message).toBe('Network error')
      })

      it('should handle peer closed connection error', () => {
        const message = getErrorDisplayMessage(
          'peer closed connection without sending complete message body',
          mockT
        )
        expect(message).toBe('Network error')
      })

      it('should handle DeepSeek API model unsupported error', () => {
        const error = 'data: {"error":{"message":"Model do not support image input"}}'
        const message = getErrorDisplayMessage(error, mockT)
        expect(message).toBe('LLM unsupported')
      })

      it('should handle Team not found with friendly message', () => {
        const message = getErrorDisplayMessage('Team not found', mockT)
        expect(message).toBe('Generic error')
      })

      it('should handle Error objects', () => {
        const error = new Error('connection refused')
        const message = getErrorDisplayMessage(error, mockT)
        expect(message).toBe('Network error')
      })
    })
  })
})
