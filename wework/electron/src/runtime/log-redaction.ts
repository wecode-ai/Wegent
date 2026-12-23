import { homedir } from 'node:os'

export const REDACTION_RULES = [
  'authorization',
  'credentials',
  'urlUserInfo',
  'querySecrets',
  'jwt',
  'prefixedKeys',
  'emails',
  'homePaths',
] as const

const HOME_DIR = homedir()
const HOME_DIR_ESCAPED = HOME_DIR.includes('\\') ? HOME_DIR.replaceAll('\\', '\\\\') : ''

const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g

// Keep redactSecrets self-contained (no outer closures) because startup-watchdog.ts
// serializes redactLog.toString() directly into an eval Worker thread.
export function redactSecrets(value: string): string {
  if (
    !value ||
    !/auth|token|key|cookie|pass|secret|bearer|:\/\/|eyJ|\b(?:sk-|gh[po]_|glpat-|wg-)|[?&](?:code|ticket|sig|signature)=/i.test(
      value
    )
  ) {
    return value
  }
  return value
    .replace(
      /\b(authorization["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:basic|bearer)\s+[A-Za-z0-9._~+/-]+=*(?=$|[\s,;"'{}])|\[REDACTED\]|[^\r\n]+)/gi,
      (_match, field: string, credential: string) => {
        const quote = credential.startsWith('"') ? '"' : credential.startsWith("'") ? "'" : ''
        return `${field}${quote}[REDACTED]${quote}`
      }
    )
    .replace(
      /\b((?:x-acs-dingtalk-access-token|x-api-key|x-auth-token)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,"';}\r\n]+)/gi,
      (_match, field: string, credential: string) => {
        const quote = credential.startsWith('"') ? '"' : credential.startsWith("'") ? "'" : ''
        return `${field}${quote}[REDACTED]${quote}`
      }
    )
    .replace(
      /((?:\\?["'])?(?:access[_-]?token|auth[_-]?token|api[_-]?key|set-cookie|cookie|password|refresh[_-]?token|secret|token)(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\.|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,
      (_match, field: string, credential: string) => {
        const quote = credential.startsWith('\\"') ? '\\"' : credential.startsWith('"') ? '"' : "'"
        return `${field}${quote}[REDACTED]${quote}`
      }
    )
    .replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(
      /(["']?(?:access[_-]?token|auth[_-]?token|api[_-]?key|cookie|password|refresh[_-]?token|secret|token)["']?\s*[:=]\s*)[^"',\s&;}\r\n]+/gi,
      '$1[REDACTED]'
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/[^\s/:@"<>]+:)[^\s/?#"<>]+@/gi, '$1[REDACTED]@')
    .replace(
      /([?&](?:token|access_token|refresh_token|auth|auth_token|code|ticket|key|api_key|secret|sig|signature|password)=)[^&\s#"']+/gi,
      '$1[REDACTED]'
    )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|wg-[A-Za-z0-9_-]{16,})\b/g,
      '[REDACTED_KEY]'
    )
}

export function redactFeedbackText(content: string): string {
  if (!content) return content
  let redacted = redactSecrets(content)
  if (redacted.includes('@')) {
    redacted = redacted.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
  }
  if (redacted.includes('/Users/') || redacted.includes('/home/')) {
    redacted = redacted.replace(/\/(?:Users|home)\/[^/\s"']+/g, '~')
  }
  if (redacted.includes('\\Users\\') || redacted.includes('\\users\\')) {
    redacted = redacted.replace(/[A-Z]:\\Users\\[^\\\s"']+/gi, '~')
  }
  if (HOME_DIR && redacted.includes(HOME_DIR)) {
    redacted = redacted.replaceAll(HOME_DIR, '~')
  }
  if (HOME_DIR_ESCAPED && redacted.includes(HOME_DIR_ESCAPED)) {
    redacted = redacted.replaceAll(HOME_DIR_ESCAPED, '~')
  }
  return redacted
}
