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

interface HomeDirMatcher {
  isWindows: boolean
  segments: string[]
  searchSegments: string[]
}

const UNICODE_IDENT_CHAR = /[\p{L}\p{N}_-]/u

function isIdentChar(text: string, index: number): boolean {
  const codePoint = text.codePointAt(index)
  if (codePoint === undefined) return false
  return UNICODE_IDENT_CHAR.test(String.fromCodePoint(codePoint))
}

function isHomePathRightBoundary(text: string, index: number): boolean {
  if (index >= text.length) return true
  const ch = text[index]
  if (ch === '.') {
    if (index + 1 >= text.length) return true
    const afterDot = text[index + 1]
    if (afterDot === '.') return false
    return !isIdentChar(text, index + 1)
  }
  return !isIdentChar(text, index)
}

function toAsciiLowerCase(value: string): string {
  return value.replace(/[A-Z]+/g, chunk => chunk.toLowerCase())
}

function buildHomeDirMatcher(homePath: string): HomeDirMatcher | null {
  const normalized = homePath.replace(/[/\\]+$/, '')
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) return null
  const isWindows = normalized.includes('\\') || /^[A-Za-z]:/.test(normalized)
  const segments = normalized.split(/[/\\]+/).filter(Boolean)
  if (segments.length === 0) return null
  return {
    isWindows,
    segments,
    searchSegments: isWindows ? segments.map(toAsciiLowerCase) : segments,
  }
}

function replaceHomeDirLinear(text: string, matcher: HomeDirMatcher): string {
  const { isWindows, searchSegments } = matcher
  const firstSegment = searchSegments[0]
  if (!firstSegment) return text
  const haystack = isWindows ? toAsciiLowerCase(text) : text
  let out = ''
  let outCursor = 0
  let searchPos = 0
  let lastMatchEnd = -1

  while (searchPos < text.length) {
    const idx = haystack.indexOf(firstSegment, searchPos)
    if (idx === -1) break

    let matchStart = idx
    let validPrefix = true
    if (!isWindows) {
      if (idx === 0 || text[idx - 1] !== '/') {
        validPrefix = false
      } else {
        matchStart = idx >= 2 && text[idx - 2] === '\\' ? idx - 2 : idx - 1
      }
    }

    if (!validPrefix || matchStart < outCursor || matchStart === lastMatchEnd) {
      searchPos = idx + 1
      continue
    }

    let pos = idx + firstSegment.length
    let matched = true
    for (let segIndex = 1; segIndex < searchSegments.length; segIndex += 1) {
      if (isWindows) {
        if (pos < text.length && text[pos] === '/') {
          pos += 1
        } else if (pos < text.length && text[pos] === '\\') {
          while (pos < text.length && text[pos] === '\\') pos += 1
        } else {
          matched = false
          break
        }
      } else if (pos < text.length && text[pos] === '/') {
        pos += 1
      } else if (pos + 1 < text.length && text[pos] === '\\' && text[pos + 1] === '/') {
        pos += 2
      } else {
        matched = false
        break
      }

      const segment = searchSegments[segIndex]
      if (!haystack.startsWith(segment, pos)) {
        matched = false
        break
      }
      pos += segment.length
    }

    if (matched && isHomePathRightBoundary(text, pos)) {
      out += `${text.slice(outCursor, matchStart)}~`
      outCursor = pos
      lastMatchEnd = pos
      searchPos = pos
    } else {
      searchPos = idx + 1
    }
  }

  if (outCursor === 0) return text
  return `${out}${text.slice(outCursor)}`
}

const HOME_DIR_MATCHER = buildHomeDirMatcher(HOME_DIR)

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
  // Redact only the exact OS home directory via a linear-time scanner (zero regex
  // backtracking), covering slash/JSON backslash escaping without swallowing prose.
  const homeMatcher =
    homeDirOverride !== undefined ? buildHomeDirMatcher(homeDirOverride) : HOME_DIR_MATCHER
  if (homeMatcher) {
    redacted = replaceHomeDirLinear(redacted, homeMatcher)
  }
  return redacted
}
