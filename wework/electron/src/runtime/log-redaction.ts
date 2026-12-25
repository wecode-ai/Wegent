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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function compileHomeDirRedactionPattern(homePath: string): RegExp | null {
  const normalized = homePath.replace(/[/\\]+$/, '')
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) return null
  const isWindows = normalized.includes('\\') || /^[A-Za-z]:/.test(normalized)
  const segments = normalized.split(/[/\\]+/).filter(Boolean)
  if (segments.length === 0) return null
  const sep = isWindows ? '(?:\\\\+|\\/)' : '(?:\\\\?\\/|\\\\+)'
  const prefix = isWindows ? '' : sep
  const body = `${prefix}${segments.map(escapeRegExp).join(sep)}`
  return new RegExp(`${body}(?=$|[^A-Za-z0-9._-])`, isWindows ? 'gi' : 'g')
}

const HOME_DIR_PATTERN = compileHomeDirRedactionPattern(HOME_DIR)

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

export function redactFeedbackText(content: string, homeDirOverride?: string): string {
  if (!content) return content
  let redacted = redactSecrets(content)
  if (redacted.includes('@')) {
    redacted = redacted.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
  }
  // Redact only the exact OS home directory (with any slash/JSON backslash escaping)
  // rather than guessing arbitrary usernames, so usernames with spaces/punctuation are
  // fully removed without ever swallowing trailing log text.
  const homePattern =
    homeDirOverride !== undefined
      ? compileHomeDirRedactionPattern(homeDirOverride)
      : HOME_DIR_PATTERN
  if (homePattern) {
    redacted = redacted.replace(homePattern, '~')
  }
  return redacted
}
