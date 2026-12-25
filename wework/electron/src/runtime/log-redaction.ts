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
const HOME_DIR_DOUBLE_ESCAPED = HOME_DIR.includes('\\') ? HOME_DIR.replaceAll('\\', '\\\\\\\\') : ''

function compileExactHomePattern(homePath: string): RegExp | null {
  if (!homePath) return null
  const escaped = homePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}(?=$|[\\s/\\\\"'<>])`, 'g')
}

const HOME_DIR_DOUBLE_ESCAPED_PATTERN = compileExactHomePattern(HOME_DIR_DOUBLE_ESCAPED)
const HOME_DIR_ESCAPED_PATTERN = compileExactHomePattern(HOME_DIR_ESCAPED)
const HOME_DIR_PATTERN = compileExactHomePattern(HOME_DIR)

const UNIX_HOME_DELIMITED_PATTERN =
  /\/(?:Users|home)\/[^\s/\\"':;,=()[\]{}|?*<>]+(?:'[^\s/\\"':;,=()[\]{}|?*<>]+)*(?: [^\s/\\"':;,=()[\]{}|?*<>]+(?:'[^\s/\\"':;,=()[\]{}|?*<>]+)*)*(\/|\\"|["'<>]|\r|\n|$)/g
const UNIX_HOME_TOKEN_PATTERN =
  /\/(?:Users|home)\/[^\s/\\"':;,=()[\]{}|?*<>]+(?:'[^\s/\\"':;,=()[\]{}|?*<>]+)*/g
const WINDOWS_HOME_DELIMITED_PATTERN =
  /[A-Z]:\\{1,8}Users\\{1,8}[^\s/\\"':;,=()[\]{}|?*<>]+(?:'[^\s/\\"':;,=()[\]{}|?*<>]+)*(?: [^\s/\\"':;,=()[\]{}|?*<>]+(?:'[^\s/\\"':;,=()[\]{}|?*<>]+)*)*(\\"|\\{1,8}|["'<>]|\r|\n|$)/gi
const WINDOWS_HOME_TOKEN_PATTERN =
  /[A-Z]:\\{1,8}Users\\{1,8}[^\s/\\"':;,=()[\]{}|?*<>]+(?:'[^\s/\\"':;,=()[\]{}|?*<>]+)*/gi

const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g

export const SENSITIVE_JSON_KEY_PATTERN =
  /^(authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|x-api-key|x-auth-token|x-acs-dingtalk-access-token)$/i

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
  let redacted = value
    .replace(
      /((?:\\?["'])?\bauthorization(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\"|(?=\r|\n|$))|"(?:\\.|[^"\\\r\n])*(?:"|(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r|\n|$))|(?:basic|bearer)\s+[A-Za-z0-9._~+/-]+=*(?=$|[\s,;"'{}])|\[REDACTED\]|[^\r\n]+)/gi,
      (_match, field: string, credential: string) => {
        const quote = credential.startsWith('\\"')
          ? '\\"'
          : credential.startsWith('"')
            ? '"'
            : credential.startsWith("'")
              ? "'"
              : ''
        return `${field}${quote}[REDACTED]${quote}`
      }
    )
    .replace(
      /((?:\\?["'])?\b(?:x-acs-dingtalk-access-token|x-api-key|x-auth-token)(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\"|(?=\r|\n|$))|"(?:\\.|[^"\\\r\n])*(?:"|(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r|\n|$))|[^\s,"';}\r\n]+)/gi,
      (_match, field: string, credential: string) => {
        const quote = credential.startsWith('\\"')
          ? '\\"'
          : credential.startsWith('"')
            ? '"'
            : credential.startsWith("'")
              ? "'"
              : ''
        return `${field}${quote}[REDACTED]${quote}`
      }
    )
    .replace(
      /((?:\\?["'])?(?:access[_-]?token|auth[_-]?token|api[_-]?key|set-cookie|cookie|password|refresh[_-]?token|secret|token)(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\"|(?=\r|\n|$))|"(?:\\.|[^"\\\r\n])*(?:"|(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r|\n|$)))/gi,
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
  if (redacted.includes('://')) {
    redacted = redacted
      .replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:?#"<>]*:)[^\s/?#"<>]+@/gi, '$1[REDACTED]@')
      .replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/:?#"<>@]+@/gi, '$1[REDACTED]@')
  }
  return redacted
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
  // Exact current-user home replacements run before generic rules so non-standard
  // home locations or usernames with spaces/special characters are fully matched first.
  if (HOME_DIR_DOUBLE_ESCAPED_PATTERN && redacted.includes(HOME_DIR_DOUBLE_ESCAPED)) {
    redacted = redacted.replace(HOME_DIR_DOUBLE_ESCAPED_PATTERN, '~')
  }
  if (HOME_DIR_ESCAPED_PATTERN && redacted.includes(HOME_DIR_ESCAPED)) {
    redacted = redacted.replace(HOME_DIR_ESCAPED_PATTERN, '~')
  }
  if (HOME_DIR_PATTERN && redacted.includes(HOME_DIR)) {
    redacted = redacted.replace(HOME_DIR_PATTERN, '~')
  }
  if (/\\users\\/i.test(redacted)) {
    redacted = redacted
      .replace(WINDOWS_HOME_DELIMITED_PATTERN, '~$1')
      .replace(WINDOWS_HOME_TOKEN_PATTERN, '~')
  }
  if (redacted.includes('/Users/') || redacted.includes('/home/')) {
    redacted = redacted
      .replace(UNIX_HOME_DELIMITED_PATTERN, '~$1')
      .replace(UNIX_HOME_TOKEN_PATTERN, '~')
  }
  return redacted
}
